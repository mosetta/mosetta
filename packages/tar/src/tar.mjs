/**
 * Tar with no dependencies and no node (build-action): exactly the slice of the format the
 * build body needs — read GitHub/registry archives and assemble the outer container.
 *
 * Reader: ustar (including the prefix field), pax `path=` headers (how GitHub and modern tar
 * write long names) and GNU longname 'L'. Directories and special files are skipped — the tree
 * is derived from file names. Writer: ustar with long-name splitting into prefix and a ZERO
 * mtime — the archive is deterministic by content.
 *
 * Compression — standard Web streams (`CompressionStream`/`DecompressionStream`, present in
 * both workerd and node): no runtime compilation and no native modules by construction.
 */

const BLOCK = 512;
const td = new TextDecoder();
const te = new TextEncoder();

function str(bytes, off, len) {
  let end = off;
  const max = off + len;
  while (end < max && bytes[end] !== 0) end++;
  return td.decode(bytes.subarray(off, end));
}

function octal(bytes, off, len, required = false) {
  const s = str(bytes, off, len).trim();
  if (!s) {
    if (required) throw new Error('invalid tar header: missing octal field');
    return 0;
  }
  if (!/^[0-7]+$/.test(s)) throw new Error(`invalid tar header: malformed octal value "${s}"`);
  const value = parseInt(s, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid tar header: octal overflow');
  return value;
}

function verifyChecksum(block) {
  const expected = octal(block, 148, 8, true);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < BLOCK; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : block[i];
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    throw new Error('invalid tar header: checksum mismatch');
  }
}

function validatePositiveLimit(value, name) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error(`invalid ${name} limit`);
  }
}

/** File entries of the archive: [{ name, data: Uint8Array }]. */
export function parseTar(bytes, options) {
  const maxEntries = options?.maxEntries;
  const maxTotalBytes = options?.maxTotalBytes;
  validatePositiveLimit(maxEntries, 'maxEntries');
  validatePositiveLimit(maxTotalBytes, 'maxTotalBytes');
  const maxHeaders = maxEntries === undefined ? undefined : maxEntries * 2 + 16;
  const entries = [];
  let pos = 0;
  let totalBytes = 0;
  let headerCount = 0;
  let longName = null; // name from a pax/'L' entry — applies to the NEXT entry
  while (pos + BLOCK <= bytes.length) {
    const block = bytes.subarray(pos, pos + BLOCK);
    if (block.every((b) => b === 0)) break;
    headerCount += 1;
    if (maxHeaders !== undefined && headerCount > maxHeaders) {
      throw new Error(`tar archive exceeds maximum entry count of ${maxEntries}`);
    }
    verifyChecksum(block);
    const size = octal(bytes, pos + 124, 12);
    if (size > bytes.length - (pos + BLOCK)) {
      throw new Error('invalid tar archive: entry exceeds archive bounds');
    }
    totalBytes += size;
    if (maxTotalBytes !== undefined && totalBytes > maxTotalBytes) {
      throw new Error(`tar archive exceeds maximum size of ${maxTotalBytes} bytes`);
    }
    const type = String.fromCharCode(bytes[pos + 156] || 0x30);
    let name = str(bytes, pos, 100);
    const prefix = str(bytes, pos + 345, 155);
    if (prefix) name = `${prefix}/${name}`;
    const data = bytes.subarray(pos + BLOCK, pos + BLOCK + size);
    pos += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'L') {
      longName = td.decode(data).replace(/\0+$/, '');
      continue;
    }
    if (type === 'x' || type === 'g') {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(td.decode(data));
      if (type === 'x' && m) longName = m[1];
      continue;
    }
    if (longName) {
      name = longName;
      longName = null;
    }
    if (type === '0') {
      if (maxEntries !== undefined && entries.length >= maxEntries) {
        throw new Error(`tar archive exceeds maximum entry count of ${maxEntries}`);
      }
      entries.push({ name, data });
    }
  }
  return entries;
}

function headerFor(name, size) {
  const h = new Uint8Array(BLOCK);
  let base = name;
  let prefix = '';
  if (te.encode(name).length > 100) {
    // ustar split: the last slash where the tail fits into 100 and the head into 155
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) {
      const head = parts.slice(0, i).join('/');
      const tail = parts.slice(i).join('/');
      if (te.encode(tail).length <= 100 && te.encode(head).length <= 155) {
        prefix = head;
        base = tail;
      }
    }
    if (!prefix) throw new Error(`name does not fit into ustar: ${name}`);
  }
  const put = (s, off) => h.set(te.encode(s), off);
  put(base, 0);
  put('0000644\0', 100);
  put('0000000\0', 108);
  put('0000000\0', 116);
  put(`${size.toString(8).padStart(11, '0')}\0`, 124);
  put('00000000000\0', 136); // mtime = 0: archive determinism
  put('        ', 148); // the checksum is computed with spaces in its place
  put('0', 156);
  put('ustar\0' + '00', 257);
  put(prefix, 345);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

/** Assemble an archive from [{ name, data: Uint8Array }]. */
export function writeTar(entries) {
  const parts = [];
  for (const { name, data } of entries) {
    parts.push(headerFor(name, data.length), data);
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(new Uint8Array(pad));
  }
  parts.push(new Uint8Array(BLOCK * 2));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

async function readStreamBounded(stream, maxBytes) {
  validatePositiveLimit(maxBytes, 'maxBytes');
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const chunk = next.value;
      total += chunk.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        await reader.cancel();
        throw new Error(`gunzip output exceeds maximum size of ${maxBytes} bytes`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function pipe(bytes, stream, maxBytes) {
  const piped = new Blob([bytes]).stream().pipeThrough(stream);
  return readStreamBounded(piped, maxBytes);
}

export function gunzip(bytes, options) {
  return pipe(bytes, new DecompressionStream('gzip'), options?.maxBytes);
}

export function gzip(bytes) {
  return pipe(bytes, new CompressionStream('gzip'), undefined);
}
