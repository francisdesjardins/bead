// The files of a zip, a release's archive or a NuGet package, read by Node's own zlib: no `unzip`, which
// Windows lacks.

import { inflateRawSync } from 'node:zlib';

// the zip's signatures and the stored and deflated methods (APPNOTE.TXT, 4.3 and 4.4.5)
const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;

/** Each file of the zip in `bytes`, by its name, as its bytes and its Unix mode. */
export function entriesOf(bytes) {
  let end = bytes.length - 22;

  while (end >= 0 && bytes.readUInt32LE(end) !== END_OF_DIRECTORY) end -= 1;
  if (end < 0) throw new Error('the archive is no zip: no end of its central directory');

  const count = bytes.readUInt16LE(end + 10);
  const entries = [];
  let at = bytes.readUInt32LE(end + 16);

  for (let index = 0; index < count; index += 1) {
    if (bytes.readUInt32LE(at) !== DIRECTORY_ENTRY)
      throw new Error('a central directory entry is off');

    const method = bytes.readUInt16LE(at + 10);
    const compressed = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const mode = bytes.readUInt32LE(at + 38) >>> 16;
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);

    at += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith('/')) continue;
    if (name.split('/').includes('..') || name.startsWith('/'))
      throw new Error(`${name}: outside the archive`);
    if (bytes.readUInt32LE(local) !== LOCAL_ENTRY)
      throw new Error(`${name}: its local header is off`);

    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const data = bytes.subarray(start, start + compressed);

    if (method !== STORED && method !== DEFLATED) throw new Error(`${name}: compression ${method}`);

    entries.push({ name, mode, data: method === STORED ? data : inflateRawSync(data) });
  }

  return entries;
}
