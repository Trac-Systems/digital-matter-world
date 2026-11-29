import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { check, integer } from './check.mjs';

const prefix = '{"data":', suffixLength = ',"hash":""}'.length + 64;
export const takenAsset = value => typeof value === 'string' && /^p2:(0|[1-9][0-9]*)$/.test(value);
export class InvalidTakenCache extends Error {
  constructor() { super('Invalid found-slot cache'); }
}
export function validCache(condition) { if (!condition) throw new InvalidTakenCache(); }

// The v1 writer used JSON.stringify with this field order. Parse its envelope
// and stream the height lists, authenticating the exact original data bytes.
export async function migrateTakenJSON(path, scope, consume) {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  try {
    const stat = await file.stat(), { size } = stat;
    check(stat.isFile() && !(stat.mode & 0o077), 'Found-slot cache must be a private regular file');
    validCache(size > prefix.length + suffixLength);
    const start = Buffer.alloc(prefix.length), end = Buffer.alloc(suffixLength);
    await file.read(start, 0, start.length, 0);
    await file.read(end, 0, end.length, size - end.length);
    const footer = /^,"hash":"([0-9a-f]{64})"}$/.exec(end.toString());
    validCache(start.toString() === prefix && footer);
    const stream = file.createReadStream({ start: start.length, end: size - end.length - 1, encoding: 'utf8', autoClose: false });
    try {
      const chunks = stream[Symbol.asyncIterator](), hash = createHash('sha256');
      let text = '', offset = 0, done = false;
      async function refill() {
        const chunk = await chunks.next();
        text = text.slice(offset); offset = 0; done = chunk.done;
        if (!done) { hash.update(chunk.value); text += chunk.value; }
      }
      async function until(delimiter, limit) {
        let i;
        while ((i = text.indexOf(delimiter, offset)) < 0) {
          validCache(!done && text.length - offset <= limit); await refill();
        }
        validCache(i - offset <= limit);
        const value = text.slice(offset, i); offset = i + delimiter.length;
        return value;
      }
      async function take(length, peek = false) {
        while (text.length - offset < length && !done) await refill();
        validCache(text.length - offset >= length);
        const value = text.slice(offset, offset + length);
        if (!peek) offset += length;
        return value;
      }
      const header = await until(',"slots":[', JSON.stringify(scope).length + 20000);
      let state;
      try { state = JSON.parse(header + '}'); } catch { throw new InvalidTakenCache(); }
      validCache(state?.v === 1 && state.scope === scope && !Object.hasOwn(state, 'slots'));
      const assets = new Set(), height = /(0|[1-9][0-9]*)([,\]])/y;
      if (await take(1, true) !== ']') for (;;) {
        validCache(await take(2) === '["');
        const asset = await until('",[', 8192);
        validCache(takenAsset(asset) && !assets.has(asset) && state.revision !== null);
        assets.add(asset);
        const blocks = [];
        if (await take(1, true) === ']') offset++;
        else for (;;) {
          height.lastIndex = offset;
          const match = height.exec(text);
          if (!match) {
            validCache(!done && text.length - offset <= 16); await refill(); continue;
          }
          const block = Number(match[1]);
          validCache(integer(block)); offset = height.lastIndex;
          blocks.push(block);
          if (blocks.length === 4096 || match[2] === ']') { consume(asset, blocks); blocks.length = 0; }
          if (match[2] === ']') break;
        }
        validCache(await take(1) === ']');
        const delimiter = await take(1, true);
        if (delimiter === ']') break;
        validCache(await take(1) === ',');
      }
      validCache(await take(2) === ']}');
      if (!done) await refill();
      validCache(done && !text.length && footer[1] === hash.digest('hex'));
      return state;
    } finally { stream.destroy(); }
  } finally { await file.close(); }
}
