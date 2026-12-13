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

function octal(bytes, off, len) {
  const s = str(bytes, off, len).trim();
  return s ? parseInt(s, 8) : 0;
}

/** File entries of the archive: [{ name, data: Uint8Array }]. */
export function parseTar(bytes) {
  const entries = [];
  let pos = 0;
  let longName = null; // name from a pax/'L' entry — applies to the NEXT entry
  while (pos + BLOCK <= bytes.length) {
    const block = bytes.subarray(pos, pos + BLOCK);
    if (block.every((b) => b === 0)) break;
    const size = octal(bytes, pos + 124, 12);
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
    if (type === '0') entries.push({ name, data });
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

function* tarParts(entries) {
  for (const { name, data } of entries) {
    yield headerFor(name, data.length);
    if (data.length) yield data;
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad) yield new Uint8Array(pad);
  }
  yield new Uint8Array(BLOCK * 2);
}

/** Assemble an archive from [{ name, data: Uint8Array }]. */
export function writeTar(entries) {
  const parts = [...tarParts(entries)];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

/** Compress the tar in response-sized chunks without allocating a contiguous tar or gzip buffer. */
export function gzipTar(entries) {
  const parts = tarParts(entries);
  const tar = new ReadableStream({
    pull(controller) {
      const part = parts.next();
      if (part.done) controller.close();
      else controller.enqueue(part.value);
    },
    cancel() {
      parts.return();
    },
  });
  return tar.pipeThrough(new CompressionStream('gzip'));
}

async function pipe(bytes, stream) {
  const res = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await res.arrayBuffer());
}

export function gunzip(bytes) {
  return pipe(bytes, new DecompressionStream('gzip'));
}

export function gzip(bytes) {
  return pipe(bytes, new CompressionStream('gzip'));
}
