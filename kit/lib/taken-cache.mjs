import { join } from 'node:path';
import { check, hex32, sha256 } from './check.mjs';
import { nextCursor, patternId, readInteger } from './api-values.mjs';
import { InvalidTakenCache, migrateTakenJSON, takenAsset, validCache } from './taken-legacy.mjs';
import { TakenStorage, bucketChange, retryTakenBusy, sameTakenState } from './taken-storage.mjs';

export const MINING_READ_SETTINGS = Object.freeze({ maxRequests: 256 });
export function miningReadSettings(overrides = {}) {
  check(overrides && typeof overrides === 'object' && !Array.isArray(overrides), 'Invalid mining read settings');
  const value = { ...MINING_READ_SETTINGS, ...overrides };
  check(Object.entries(value).every(([key, number]) => ['maxRequests', 'cacheBytes'].includes(key) &&
    Number.isSafeInteger(number) && number > 0), 'Invalid mining read settings');
  return value;
}

const empty = () => ({ revision: null, cursor: null, complete: false });
function revision(text) {
  check(typeof text === 'string' && text.length <= 8192 && /^[A-Za-z0-9_-]+$/.test(text), 'Invalid taken revision');
  const value = JSON.parse(Buffer.from(text, 'base64url'));
  check(Array.isArray(value) && value.length === 3 && hex32(value[0]) && typeof value[1] === 'string' && /^(0|[1-9][0-9]*)$/.test(value[1]) &&
    hex32(value[2]) && Buffer.from(JSON.stringify(value)).toString('base64url') === text, 'Invalid taken revision');
  return value;
}

function checkedState(state, scope) {
  validCache(state && state.scope === scope && typeof state.complete === 'boolean' &&
    (state.cursor === null || typeof state.cursor === 'string' && state.cursor.length <= 8192 && !state.complete));
  if (state.revision === null) validCache(!state.complete && !state.cursor);
  else try { revision(state.revision); } catch { throw new InvalidTakenCache(); }
  return state;
}

function slot(asset, block) {
  check(takenAsset(asset) && typeof block === 'string', 'Invalid taken slot');
  return readInteger(block);
}

function parsePage(page, state) {
  check(page?.v === 1, 'Invalid taken page');
  const to = revision(page.revision), groups = new Map();
  if (!state.revision || state.cursor) {
    check(page.mode === 'snapshot' && Array.isArray(page.slots) && (!state.cursor || state.revision === page.revision), 'Invalid taken snapshot');
    const cursor = nextCursor(page);
    check(!cursor || cursor.length <= 8192 && cursor !== state.cursor, 'Repeated taken snapshot cursor');
    for (const group of page.slots) {
      check(Array.isArray(group) && group.length === 2 && Array.isArray(group[1]), 'Invalid taken snapshot group');
      const [asset, heights] = group;
      for (const height of heights) bucketChange(groups, asset, slot(asset, height));
    }
    // An archive pinned to an older head still needs the intervening deltas.
    const complete = cursor === null && (page.head === undefined || page.head === page.revision);
    if (page.head !== undefined) revision(page.head);
    return { state: { revision: page.revision, cursor, complete }, groups, snapshot: true };
  }
  check(page.mode === 'delta' && page.from === state.revision && Array.isArray(page.changes) && typeof page.more === 'boolean', 'Invalid taken delta');
  const from = revision(state.revision);
  let sequence = BigInt(from[1]), hash = from[2];
  for (const change of page.changes) {
    check(Array.isArray(change) && change.length === 3 && typeof change[2] === 'boolean', 'Invalid taken change');
    const [asset, height, found] = change;
    bucketChange(groups, asset, slot(asset, height), found);
    hash = sha256(JSON.stringify([hash, String(++sequence), ...change]));
  }
  check(to[0] === from[0] && to[1] === String(sequence) && to[2] === hash && (!page.more || page.changes.length > 0), 'Broken taken revision chain');
  return { state: { revision: page.revision, cursor: null, complete: !page.more }, groups, snapshot: false };
}

export class TakenCache {
  constructor({ directory, scope = '', settings, service }) {
    this.scope = scope; this.settings = miningReadSettings(settings); this.service = service;
    const base = directory && join(directory, 'taken-slots-' + sha256(scope));
    this.path = base && base + '.sqlite';
    this.legacyPath = base && base + '.json';
    this.tail = Promise.resolve();
  }

  sync(patterns, select) {
    const result = this.tail.then(() => this.update(patterns, select));
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  async initialize(store) {
    if (await retryTakenBusy(() => store.state())) return;
    try {
      await store.transaction(true, async () => {
        if (store.state()) return;
        const state = this.legacyPath && await migrateTakenJSON(this.legacyPath, this.scope, (asset, blocks) => {
          const groups = new Map();
          for (const block of blocks) bucketChange(groups, asset, block);
          store.apply(groups, true);
        });
        store.save(state ? checkedState(state, this.scope) : empty());
      });
    } catch (error) {
      if (!(error instanceof InvalidTakenCache) && error.message !== 'Repeated taken snapshot slot') throw error;
      // An incomplete or corrupt v1 file cannot establish a revision chain.
      await store.transaction(true, () => { if (!store.state()) store.clear(empty()); });
    }
  }

  async update(patterns, select) {
    check(typeof this.service.takenSlotsPage === 'function', 'Incremental mining reads require an updated gateway client');
    const store = this.path
      ? await TakenStorage.open(this.path, this.scope, this.settings.cacheBytes)
      : this.memory ??= await TakenStorage.open(undefined, this.scope, this.settings.cacheBytes);
    let current;
    try {
      await this.initialize(store);
      let resets = 0;
      for (let requests = 0; requests < this.settings.maxRequests; requests++) {
        current = await retryTakenBusy(() => store.state());
        checkedState(current, this.scope);
        let page;
        try {
          page = await this.service.takenSlotsPage(current.cursor ? { cursor: current.cursor } : current.revision ? { since: current.revision } : {});
        } catch (error) {
          if (error.status === 409 && ['taken_revision_gone', 'taken_snapshot_stale'].includes(error.code)) {
            await store.transaction(true, () => { if (sameTakenState(store.state(), current)) store.clear(empty()); });
            if (++resets > 1) break;
            continue;
          }
          if (error.status === 404) throw Object.assign(Error('Incremental mining reads require a gateway update; retry after the gateway is updated'), { code: 'taken_reads_unavailable' });
          throw error;
        }
        const update = parsePage(page, current);
        if (!sameTakenState(current, update.state) || update.groups.size) {
          const applied = await store.transaction(true, () => {
            if (!sameTakenState(store.state(), current)) return false;
            store.apply(update.groups, update.snapshot);
            store.save(update.state);
            return true;
          });
          if (!applied) continue; // Another process already moved this checkpoint.
        }
        current = update.state;
        if (update.state.complete) {
          const result = await store.transaction(false, () => {
            if (!sameTakenState(store.state(), update.state)) return null;
            return select ? select(store.views(patterns, patternId)) : store.sets(patterns, patternId);
          });
          if (result !== null) return result;
        }
      }
      return null; // Never choose from a partial revision.
    } catch (error) {
      if (!(error instanceof InvalidTakenCache)) throw error;
      await store.transaction(true, () => {
        if (current && sameTakenState(store.state(), current)) store.clear(empty());
      });
      return null;
    } finally { if (this.path) store.close(); }
  }
}
