import fs from 'node:fs';

const HEADER_DATA_OFFSET = 16;
const HEADER_FRAMING_BYTES = 8;
const MAX_HEADER_BYTES = 16 * 1024 * 1024;
const MAX_TRAVERSED_ENTRIES = 100_000;
const MAX_MATCHES = 4_096;
const MAX_MEMBER_BYTES = 1024 * 1024;
const MAX_TOTAL_MEMBER_BYTES = 16 * 1024 * 1024;

function readExactly(fd, buffer, position, label) {
  let total = 0;
  while (total < buffer.length) {
    const bytesRead = fs.readSync(fd, buffer, total, buffer.length - total, position + total);
    if (bytesRead === 0) throw new Error(`invalid ASAR: truncated ${label}`);
    total += bytesRead;
  }
}

function parseArchiveInteger(value, label) {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.length <= 16 && /^[0-9]+$/.test(value)
      ? Number(value)
      : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`invalid ASAR: ${label} must be a non-negative safe integer`);
  }
  return parsed;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ASAR path comes from the command line or DSH_APP_ASAR; no local path stored here.
const file = process.argv[2] ?? process.env.DSH_APP_ASAR;
if (!file) { console.error('usage: node research/asar-peek.mjs <app.asar> (or set DSH_APP_ASAR)'); process.exit(2); }

const fd = fs.openSync(file, 'r');
try {
  const { size: fileSize } = fs.fstatSync(fd);
  if (!Number.isSafeInteger(fileSize) || fileSize < HEADER_DATA_OFFSET) {
    throw new Error('invalid ASAR: file is too small or its size is not a safe integer');
  }

  const head = Buffer.alloc(HEADER_DATA_OFFSET);
  readExactly(fd, head, 0, 'header prefix');
  const headerSize = head.readUInt32LE(4);
  if (headerSize <= HEADER_FRAMING_BYTES) {
    throw new Error('invalid ASAR: header size is smaller than its framing');
  }

  const jsonLen = headerSize - HEADER_FRAMING_BYTES;
  if (jsonLen > MAX_HEADER_BYTES) {
    throw new Error(`invalid ASAR: header exceeds ${MAX_HEADER_BYTES} bytes`);
  }

  const base = HEADER_DATA_OFFSET + jsonLen;
  if (!Number.isSafeInteger(base) || base > fileSize) {
    throw new Error('invalid ASAR: header extends beyond the archive');
  }

  const hbuf = Buffer.alloc(jsonLen);
  readExactly(fd, hbuf, HEADER_DATA_OFFSET, 'header');
  const header = JSON.parse(hbuf.toString('utf8'));
  if (!isRecord(header) || !isRecord(header.files)) {
    throw new Error('invalid ASAR: header does not contain a files object');
  }

  const hits = [];
  let traversedEntries = 0;
  let totalMemberBytes = 0;

  function addHit(path, entry) {
    if (hits.length >= MAX_MATCHES) {
      throw new Error(`invalid ASAR: more than ${MAX_MATCHES} matching entries`);
    }

    const size = parseArchiveInteger(entry.size, `${path} size`);
    const offset = parseArchiveInteger(entry.offset, `${path} offset`);
    if (size > MAX_MEMBER_BYTES) {
      throw new Error(`invalid ASAR: ${path} exceeds ${MAX_MEMBER_BYTES} bytes`);
    }
    if (size > MAX_TOTAL_MEMBER_BYTES - totalMemberBytes) {
      throw new Error(`invalid ASAR: matching entries exceed ${MAX_TOTAL_MEMBER_BYTES} bytes`);
    }

    const position = base + offset;
    const end = position + size;
    if (!Number.isSafeInteger(position) || !Number.isSafeInteger(end) || position > fileSize || end > fileSize) {
      throw new Error(`invalid ASAR: ${path} extends beyond the archive`);
    }

    totalMemberBytes += size;
    hits.push({ path, size, position });
  }

  function walk(node, path, depth) {
    if (!isRecord(node) || !isRecord(node.files)) {
      throw new Error(`invalid ASAR: ${path || '/'} has an invalid files object`);
    }

    for (const k in node.files) {
      if (!Object.prototype.hasOwnProperty.call(node.files, k)) continue;
      traversedEntries += 1;
      if (traversedEntries > MAX_TRAVERSED_ENTRIES) {
        throw new Error(`invalid ASAR: more than ${MAX_TRAVERSED_ENTRIES} entries traversed`);
      }

      const entry = node.files[k];
      const entryPath = path + '/' + k;
      if (!isRecord(entry)) throw new Error(`invalid ASAR: ${entryPath} has invalid metadata`);

      if (Object.prototype.hasOwnProperty.call(entry, 'files')) {
        if (!isRecord(entry.files)) throw new Error(`invalid ASAR: ${entryPath} has an invalid files object`);
        if (depth < 5) walk(entry, entryPath, depth + 1);
      } else if (k === 'package.json' && (depth <= 2 || /node_modules\/@deepseek-ai\/dsh$/.test(entryPath))) {
        addHit(entryPath, entry);
      }
    }
  }

  walk(header, '', 0);
  for (const hit of hits) {
    const buf = Buffer.alloc(hit.size);
    readExactly(fd, buf, hit.position, hit.path);
    let pkg; try { pkg = JSON.parse(buf.toString('utf8')); } catch { continue; }
    console.log(hit.path + ' => ' + pkg.name + '@' + pkg.version + (pkg.dependencies && pkg.dependencies['@openai/codex'] ? ' codex=' + pkg.dependencies['@openai/codex'] : ''));
  }
  console.log('TOTAL package.json scanned: ' + hits.length);
} finally {
  fs.closeSync(fd);
}
