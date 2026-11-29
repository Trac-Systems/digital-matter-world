import { DatabaseSync } from 'node:sqlite';
import { availableMemory } from 'node:process';
import { open, lstat, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import { check, integer, privateDirectory } from './check.mjs';
import { validCache } from './taken-legacy.mjs';

const SQLITE_BUSY = 5, SQLITE_FULL = 13;
const PAGE_BYTES = 4096, DISK_RESERVE = 32 * 1024 * 1024;
const BUCKET_HEIGHTS = 65536, BITMAP_BYTES = BUCKET_HEIGHTS / 8, BITMAP_THRESHOLD = BITMAP_BYTES / 2;
const ORDER_BYTES = 896, MAX_HEIGHT_BYTES = 8;
const bucketNumber = block => Math.floor(block / BUCKET_HEIGHTS);
const bucketOffset = block => block % BUCKET_HEIGHTS;

export function takenLimit(message) { return Object.assign(Error(message), { code: 'taken_cache_limit' }); }

export async function retryTakenBusy(fn) {
  const until = Date.now() + 30000;
  for (;;) {
    try { return await fn(); }
    catch (error) {
      if ((error.errcode & 255) !== SQLITE_BUSY || Date.now() >= until) throw error;
      await sleep(50);
    }
  }
}

export function bucketChange(groups, asset, block, found = true) {
  let changes = groups.get(asset);
  if (!changes) { changes = []; groups.set(asset, changes); }
  changes.push([block, found]);
}

function readPayload({ payload, checksum }) {
  validCache(payload instanceof Uint8Array && checksum === crc32(payload));
  return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
}

function readBucket(row) {
  if (!row) return;
  const { size } = row, bytes = readPayload(row);
  validCache(integer(size) && size > 0 && size <= BUCKET_HEIGHTS && bytes.length === (size < BITMAP_THRESHOLD ? size * 2 : BITMAP_BYTES));
  return { size, bytes };
}

function hasOffset(row, offset) {
  if (row.size >= BITMAP_THRESHOLD) return !!(row.bytes[offset >>> 3] & (1 << (offset & 7)));
  let low = 0, high = row.size;
  while (low < high) {
    const mid = (low + high) >>> 1, value = row.bytes.readUInt16LE(mid * 2);
    if (value === offset) return true;
    if (value < offset) low = mid + 1; else high = mid;
  }
  return false;
}

function* bitmapOffsets(bytes) {
  for (let i = 0; i < bytes.length; i++) {
    let byte = bytes[i];
    while (byte) {
      const bit = byte & -byte;
      yield i * 8 + 31 - Math.clz32(bit);
      byte ^= bit;
    }
  }
}

function updateBucket(row, changes) {
  if (row?.size >= BITMAP_THRESHOLD) {
    const { bytes } = row; let size = row.size;
    for (const [offset, found] of changes) {
      const old = hasOffset(row, offset);
      if (old !== found) {
        bytes[offset >>> 3] ^= 1 << (offset & 7);
        size += found ? 1 : -1;
      }
    }
    if (size >= BITMAP_THRESHOLD) return { size, bytes };
    const sparse = Buffer.allocUnsafe(size * 2); let i = 0;
    for (const offset of bitmapOffsets(bytes)) { sparse.writeUInt16LE(offset, i); i += 2; }
    return { size, bytes: sparse };
  }
  const added = [...changes].sort(([a], [b]) => a - b);
  const sizeBefore = row?.size ?? 0, sparse = Buffer.allocUnsafe((sizeBefore + changes.size) * 2);
  let i = 0, j = 0, size = 0;
  while (i < sizeBefore || j < added.length) {
    const old = i < sizeBefore ? row.bytes.readUInt16LE(i * 2) : Infinity;
    const change = added[j], offset = change?.[0] ?? Infinity;
    if (old < offset) { sparse.writeUInt16LE(old, size++ * 2); i++; }
    else {
      if (change[1]) sparse.writeUInt16LE(offset, size++ * 2);
      if (old === offset) i++;
      j++;
    }
  }
  if (size < BITMAP_THRESHOLD) return { size, bytes: sparse.subarray(0, size * 2) };
  const bytes = Buffer.alloc(BITMAP_BYTES);
  for (let i = 0; i < size; i++) {
    const offset = sparse.readUInt16LE(i * 2); bytes[offset >>> 3] |= 1 << (offset & 7);
  }
  return { size, bytes };
}

function lastHeight(raw) {
  if (!raw) return -1;
  const { size, bytes } = readBucket(raw), base = raw.bucket * BUCKET_HEIGHTS;
  if (size < BITMAP_THRESHOLD) return base + bytes.readUInt16LE((size - 1) * 2);
  const i = bytes.findLastIndex(byte => byte !== 0);
  validCache(i >= 0);
  return base + i * 8 + 31 - Math.clz32(bytes[i]);
}

function appendHeight(bytes, offset, height) {
  while (height >= 128) { bytes[offset++] = height % 128 + 128; height = Math.floor(height / 128); }
  bytes[offset++] = height;
  return offset;
}
function* appendedHeights(bytes) {
  let height = 0, factor = 1;
  for (const byte of bytes) {
    height += (byte & 127) * factor;
    if (byte < 128) { validCache(integer(height)); yield height; height = 0; factor = 1; }
    else { factor *= 128; validCache(factor <= 2 ** 49); }
  }
  validCache(factor === 1);
}

export function sameTakenState(a, b) {
  return a.revision === b.revision && a.cursor === b.cursor && a.complete === b.complete;
}

const schema = `
  CREATE TABLE IF NOT EXISTS checkpoint (
    id INTEGER PRIMARY KEY CHECK (id=1), scope TEXT NOT NULL, revision TEXT, cursor TEXT, complete INTEGER NOT NULL CHECK (complete IN (0,1))
  );
  CREATE TABLE IF NOT EXISTS buckets (
    asset TEXT NOT NULL, bucket INTEGER NOT NULL, size INTEGER NOT NULL, payload BLOB NOT NULL, checksum INTEGER NOT NULL,
    PRIMARY KEY(asset,bucket)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS insertion_tail (
    asset TEXT NOT NULL, chunk INTEGER NOT NULL, payload BLOB NOT NULL, checksum INTEGER NOT NULL,
    PRIMARY KEY(asset,chunk)
  ) WITHOUT ROWID;
`;

export class TakenStorage {
  static async open(path, scope, override) {
    let size = 0, growth = Math.floor(availableMemory() / 8);
    if (path) {
      await privateDirectory(dirname(path), false);
      try { const file = await open(path, 'wx', 0o600); await file.close(); }
      catch (error) {
        if (['ENOSPC', 'EDQUOT'].includes(error.code)) throw takenLimit('The found-slot cache has insufficient free local storage.');
        if (error.code !== 'EEXIST') throw error;
      }
      const stat = await lstat(path);
      check(stat.isFile() && !(stat.mode & 0o077), 'Found-slot cache must be a private regular file');
      size = stat.size;
      const fs = await statfs(dirname(path));
      // Leave space for SQLite's rollback journal and other activity. Recompute
      // against actual storage each pass, with no fixed mainnet data ceiling.
      growth = Math.floor(Math.max(0, fs.bavail * fs.bsize - DISK_RESERVE) / 2);
    }
    const store = new TakenStorage(path, scope);
    try { await store.configure(size, growth, override); return store; }
    catch (error) { store.close(); throw store.capacityError(error); }
  }

  constructor(path, scope) {
    this.db = new DatabaseSync(path ?? ':memory:');
    this.scope = scope;
  }

  async configure(size, growth, override) {
    const automatic = size + growth;
    const bytes = Math.min(automatic, override ?? Infinity), pages = Math.floor(bytes / PAGE_BYTES);
    this.capacityMessage = override !== undefined && override <= automatic
      ? 'The found-slot cache exceeds the configured miningReads.cacheBytes limit.'
      : 'The found-slot cache has insufficient free local storage.';
    if (size > bytes || pages < 4) throw takenLimit(this.capacityMessage);
    await retryTakenBusy(() => {
      const cacheKiB = Math.max(256, Math.min(4096, Math.floor(availableMemory() / (64 * 1024))));
      this.db.exec(`PRAGMA page_size=${PAGE_BYTES}; PRAGMA cache_size=-${cacheKiB};
        PRAGMA mmap_size=0; PRAGMA temp_store=FILE; PRAGMA synchronous=FULL;
        PRAGMA max_page_count=${Math.min(pages, 4294967294)};`);
      if (this.db.prepare('PRAGMA page_count').get().page_count > pages) throw takenLimit(this.capacityMessage);
      this.db.exec(schema);
      this.readState = this.db.prepare('SELECT scope,revision,cursor,complete FROM checkpoint WHERE id=1');
      this.writeState = this.db.prepare('INSERT OR REPLACE INTO checkpoint VALUES (1,?,?,?,?)');
      this.readBucket = this.db.prepare('SELECT size,payload,checksum FROM buckets WHERE asset=? AND bucket=?');
      this.readAsset = this.db.prepare('SELECT bucket,size,payload,checksum FROM buckets WHERE asset=? ORDER BY bucket');
      this.writeBucket = this.db.prepare('INSERT OR REPLACE INTO buckets VALUES (?,?,?,?,?)');
      this.deleteBucket = this.db.prepare('DELETE FROM buckets WHERE asset=? AND bucket=?');
      this.lastBucket = this.db.prepare('SELECT bucket,size,payload,checksum FROM buckets WHERE asset=? ORDER BY bucket DESC LIMIT 1');
      this.lastTail = this.db.prepare('SELECT chunk,payload,checksum FROM insertion_tail WHERE asset=? ORDER BY chunk DESC LIMIT 1');
      this.readTail = this.db.prepare('SELECT payload,checksum FROM insertion_tail WHERE asset=? ORDER BY chunk');
      this.writeTail = this.db.prepare('INSERT OR REPLACE INTO insertion_tail VALUES (?,?,?,?)');
    });
  }

  close() { this.db.close(); }
  capacityError(error) {
    return (error.errcode & 255) === SQLITE_FULL || ['ENOSPC', 'EDQUOT'].includes(error.code)
      ? takenLimit(this.capacityMessage ?? 'The found-slot cache has insufficient free local storage.') : error;
  }

  async transaction(write, fn) {
    return retryTakenBusy(async () => {
      this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      try {
        const result = await fn();
        await retryTakenBusy(() => this.db.exec('COMMIT'));
        return result;
      } catch (error) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw this.capacityError(error);
      }
    });
  }

  state() {
    const row = this.readState.get();
    return row && { ...row, complete: !!row.complete };
  }
  save({ revision, cursor, complete }) { this.writeState.run(this.scope, revision, cursor, +complete); }
  clear(state) { this.db.exec('DELETE FROM buckets; DELETE FROM insertion_tail'); this.save(state); }

  apply(groups, snapshot) {
    for (const [asset, changes] of groups) {
      const buckets = new Map(), tail = this.lastTail.get(asset);
      let maximum = snapshot && !tail ? lastHeight(this.lastBucket.get(asset)) : -1;
      let chunk = tail?.chunk ?? 0, length = tail?.payload.length ?? 0, bytes;
      const saveTail = () => {
        const payload = bytes.subarray(0, length);
        this.writeTail.run(asset, chunk, payload, crc32(payload));
      };
      for (const [block, found] of changes) {
        const number = bucketNumber(block), offset = bucketOffset(block);
        let bucket = buckets.get(number);
        if (!bucket) {
          bucket = { old: readBucket(this.readBucket.get(asset, number)), offsets: new Map() };
          buckets.set(number, bucket);
        }
        const present = bucket.offsets.get(offset) ??
          ((!snapshot || tail || block <= maximum) && !!bucket.old && hasOffset(bucket.old, offset));
        check(!snapshot || !present, 'Repeated taken snapshot slot');
        // A sorted snapshot needs no order data. Record additions that belong
        // after its sorted prefix so existing custom strategies keep Set order.
        if (found && !present && (!snapshot || tail || bytes || block < maximum)) {
          if (!bytes) {
            bytes = Buffer.allocUnsafe(ORDER_BYTES);
            if (tail) {
              const previous = readPayload(tail);
              validCache(previous.length <= ORDER_BYTES); previous.copy(bytes);
            }
          }
          if (length + MAX_HEIGHT_BYTES > ORDER_BYTES) { saveTail(); chunk++; length = 0; }
          length = appendHeight(bytes, length, block);
        }
        if (found) maximum = Math.max(maximum, block);
        bucket.offsets.set(offset, found);
      }
      for (const [number, { old, offsets }] of buckets) {
        const { size, bytes } = updateBucket(old, offsets);
        if (size) this.writeBucket.run(asset, number, size, bytes, crc32(bytes));
        else if (old) this.deleteBucket.run(asset, number);
      }
      if (bytes) saveTail();
    }
  }

  views(patterns, patternId) {
    // The default selector scans ascending heights. Retain one decoded bucket
    // across adjacent lookups and use SQLite's bounded page cache for the rest.
    let lastAsset, lastBucket, row;
    const has = (asset, block) => {
      if (!integer(block)) return false;
      const bucket = bucketNumber(block);
      if (asset !== lastAsset || bucket !== lastBucket) {
        row = readBucket(this.readBucket.get(asset, bucket)); lastAsset = asset; lastBucket = bucket;
      }
      return !!row && hasOffset(row, bucketOffset(block));
    };
    return Object.fromEntries(patterns.map(pattern => {
      const asset = patternId(pattern);
      return [pattern.number, { has: block => has(asset, block) }];
    }));
  }

  sets(patterns, patternId) {
    return Object.fromEntries(patterns.map(pattern => {
      const blocks = new Set(), asset = patternId(pattern);
      for (const raw of this.readAsset.iterate(asset)) {
        const { size, bytes } = readBucket(raw), base = raw.bucket * BUCKET_HEIGHTS;
        if (size < BITMAP_THRESHOLD) {
          for (let i = 0; i < size; i++) blocks.add(base + bytes.readUInt16LE(i * 2));
        } else for (const offset of bitmapOffsets(bytes)) blocks.add(base + offset);
      }
      for (const tail of this.readTail.iterate(asset))
        for (const block of appendedHeights(readPayload(tail))) if (blocks.delete(block)) blocks.add(block);
      return [pattern.number, blocks];
    }));
  }
}
