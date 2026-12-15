import { Uint8ArrayReader, Uint8ArrayWriter, Writer, ZipReader, ZipWriter } from '@zip.js/zip.js/lib/zip-core-native.js';
import { getExportFormatSpec, resolveExportFormat, validatePassphrase } from './formats.js';

const CSV_PACK_FORMAT = 'pocket-ledger-csv';
export const HEADER_BYTES = 40;
export const MIN_PACK_BYTES = 56;
export const MAX_PACK_BYTES = 50 * 1024 * 1024;
export const MAX_PLAINTEXT_BYTES = 250 * 1024 * 1024;
export const DEFAULT_ITERATIONS = 600_000;
export const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 5_000_000;
const MAX_ZIP_ENTRIES = 100;

const MAGIC = [0x50, 0x4c, 0x44, 0x47]; // "PLDG"
const [VERSION_1, KDF_PBKDF2_SHA256, COMPRESSION_GZIP, CIPHER_AES_256_GCM] = [1, 1, 1, 1];
const encoder = new TextEncoder();

function assertGzipSupport() {
  if (typeof globalThis.CompressionStream !== 'function' || typeof globalThis.DecompressionStream !== 'function') {
    throw new Error('Compressed exports require a current browser with Compression Streams support.');
  }
}

function assertCryptoSupport() {
  const s = globalThis.crypto?.subtle;
  if (!s?.importKey || !s?.deriveKey || !s?.encrypt || !s?.decrypt || !globalThis.crypto?.getRandomValues) {
    throw new Error('Encrypted backup packs require HTTPS (or localhost) in a current browser.');
  }
  assertGzipSupport();
}

export function toUint8Array(input, errorMessage = 'Invalid binary backup pack input.') {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new Error(errorMessage);
}

const hasMagic = (input, magic) => {
  try {
    const b = toUint8Array(input);
    return b.byteLength >= magic.length && magic.every((v, i) => b[i] === v);
  } catch {
    return false;
  }
};

export const isGzipBytes = (input) => Boolean(input) && hasMagic(input, [0x1f, 0x8b]);
export const isZipBytes = (input) => Boolean(input) && hasMagic(input, [0x50, 0x4b, 0x03, 0x04]);
export const isBackupPack = (input) => Boolean(input) && hasMagic(input, MAGIC);

function decodeUtf8(bytes, label = 'Backup file') {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${label} is not valid UTF-8.`);
  }
}

function parseJsonText(text, label = 'Backup file payload') {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
}

function decodeJson(bytes, label = 'Backup file payload') {
  return parseJsonText(decodeUtf8(bytes, label), label);
}

async function runTransformStream(stream, input, { maxOutputBytes, onTooLarge, onStreamError }) {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const chunks = [];
  let total = 0;
  // Write and drain concurrently so large payloads cannot deadlock stream backpressure.
  const writePromise = (async () => { await writer.write(input); await writer.close(); })();
  writePromise.catch(() => {});

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxOutputBytes) {
        await reader.cancel().catch(() => {});
        await writer.abort().catch(() => {});
        throw new Error(onTooLarge);
      }
      chunks.push(value);
      total += value.byteLength;
    }
    await writePromise;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
    return out;
  } catch (error) {
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
    if (error?.message === onTooLarge) throw error;
    throw new Error(onStreamError);
  }
}

const gzipCompress = (bytes, kind = 'backup pack') => runTransformStream(new CompressionStream('gzip'), bytes, {
  maxOutputBytes: MAX_PACK_BYTES,
  onTooLarge: `Compressed ${kind} exceeds the 50 MB limit.`,
  onStreamError: `Could not compress the ${kind}.`,
});

const gzipDecompress = (bytes, maxBytes = MAX_PLAINTEXT_BYTES, label = 'Backup file') =>
  runTransformStream(new DecompressionStream('gzip'), bytes, {
    maxOutputBytes: maxBytes,
    onTooLarge: `${label} exceeds the maximum supported uncompressed size (250 MB).`,
    onStreamError: `${label} payload is damaged or could not be decompressed.`,
  });

async function compressBytesGzip(inputBytes) {
  assertGzipSupport();
  const raw = toUint8Array(inputBytes);
  if (raw.byteLength > MAX_PLAINTEXT_BYTES) {
    throw new Error('Export exceeds the maximum supported uncompressed size (250 MB).');
  }
  const bytes = await gzipCompress(raw, 'export');
  return { bytes, rawBytes: raw.byteLength, compressedBytes: bytes.byteLength };
}

async function decompressBytesGzip(inputBytes, { maxPlaintextBytes = MAX_PLAINTEXT_BYTES } = {}) {
  assertGzipSupport();
  const bytes = toUint8Array(inputBytes);
  if (bytes.byteLength > MAX_PACK_BYTES) throw new Error('Choose a compressed file smaller than 50 MB.');
  if (!isGzipBytes(bytes)) throw new Error('This file is not a valid gzip archive.');
  return gzipDecompress(bytes, maxPlaintextBytes, 'Backup file');
}

export const compressJsonGzip = (payload) => compressBytesGzip(encoder.encode(JSON.stringify(payload)));
export const decompressJsonGzip = async (inputBytes, opts = {}) =>
  decodeJson(await decompressBytesGzip(inputBytes, opts), 'Backup file payload');

export const compressTextGzip = (text) => compressBytesGzip(encoder.encode(String(text)));
export const decompressTextGzip = async (inputBytes, opts = {}) =>
  decodeUtf8(await decompressBytesGzip(inputBytes, opts), 'Compressed text file');

async function deriveKey(passphrase, salt, iterations, usage) {
  const keyMaterial = encoder.encode(passphrase.normalize('NFC'));
  try {
    const baseKey = await crypto.subtle.importKey('raw', keyMaterial, 'PBKDF2', false, ['deriveKey']);
    return await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      [usage],
    );
  } finally {
    keyMaterial.fill(0);
  }
}

export async function encryptPack(payload, passphrase, { iterations = DEFAULT_ITERATIONS } = {}) {
  assertCryptoSupport();
  const normalized = validatePassphrase(passphrase);
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new Error('Invalid key derivation iteration count.');
  }
  const plaintext = encoder.encode(JSON.stringify(payload));
  if (plaintext.byteLength > MAX_PLAINTEXT_BYTES) {
    throw new Error('Backup pack exceeds the maximum supported uncompressed size (250 MB).');
  }
  const compressed = await gzipCompress(plaintext, 'backup pack');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const header = new Uint8Array(HEADER_BYTES);
  header.set(MAGIC, 0);
  header.set([VERSION_1, KDF_PBKDF2_SHA256, COMPRESSION_GZIP, CIPHER_AES_256_GCM], 4);
  new DataView(header.buffer).setUint32(8, iterations, false);
  header.set(salt, 12);
  header.set(iv, 28);

  const key = await deriveKey(normalized, salt, iterations, 'encrypt');
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header }, key, compressed),
  );
  const packBytes = HEADER_BYTES + encrypted.byteLength;
  if (packBytes > MAX_PACK_BYTES) throw new Error('Encrypted backup pack exceeds the 50 MB limit.');
  const bytes = new Uint8Array(packBytes);
  bytes.set(header, 0);
  bytes.set(encrypted, HEADER_BYTES);
  return { bytes, rawBytes: plaintext.byteLength, compressedBytes: compressed.byteLength, packBytes };
}

export async function decryptPack(inputBytes, passphrase, { maxPlaintextBytes = MAX_PLAINTEXT_BYTES } = {}) {
  assertCryptoSupport();
  const bytes = toUint8Array(inputBytes);
  if (bytes.byteLength > MAX_PACK_BYTES) throw new Error('Choose a backup pack smaller than 50 MB.');
  if (!isBackupPack(bytes)) throw new Error('This file is not a Pocket Ledger encrypted backup pack.');
  if (bytes.byteLength < MIN_PACK_BYTES) throw new Error('This backup pack is truncated or damaged.');
  if (bytes[4] !== VERSION_1) throw new Error('Unsupported backup pack version. Update Pocket Ledger.');
  if (bytes[5] !== KDF_PBKDF2_SHA256 || bytes[6] !== COMPRESSION_GZIP || bytes[7] !== CIPHER_AES_256_GCM) {
    throw new Error('Unsupported backup pack cipher or compression format.');
  }
  const iterations = new DataView(bytes.buffer, bytes.byteOffset, HEADER_BYTES).getUint32(8, false);
  if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new Error('Backup pack header has an unsupported key derivation cost.');
  }
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Enter the passphrase to unlock this backup pack.');
  }

  const header = bytes.subarray(0, HEADER_BYTES);
  const key = await deriveKey(passphrase, bytes.subarray(12, 28), iterations, 'decrypt');
  let decrypted;
  try {
    decrypted = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(28, 40), additionalData: header }, key, bytes.subarray(HEADER_BYTES)),
    );
  } catch {
    throw new Error('Wrong passphrase or damaged backup pack.');
  }
  return decodeJson(await gzipDecompress(decrypted, maxPlaintextBytes, 'Backup pack'), 'Backup pack payload');
}

class BoundedUint8ArrayWriter extends Writer {
  constructor(maxBytes, label = 'Zip archive entry') {
    super();
    this.maxBytes = maxBytes;
    this.label = label;
    this.chunks = [];
    this.total = 0;
    this.exceeded = false;
  }

  async writeUint8Array(array) {
    if (this.total + array.byteLength > this.maxBytes) {
      this.exceeded = true;
      throw new Error(`${this.label} exceeds the maximum supported uncompressed size (250 MB).`);
    }
    this.chunks.push(array.slice());
    this.total += array.byteLength;
  }

  async getData() {
    const out = new Uint8Array(this.total);
    let offset = 0;
    for (const chunk of this.chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
    return out;
  }
}

export async function createZipArchive(files, { password = '' } = {}) {
  const normalized = password ? validatePassphrase(password) : '';
  const encodedFiles = files.map(({ name, data }) => ({
    name,
    bytes: typeof data === 'string' ? encoder.encode(data) : toUint8Array(data, 'Invalid zip entry input.'),
  }));
  const rawBytes = encodedFiles.reduce((sum, item) => sum + item.bytes.byteLength, 0);
  if (rawBytes > MAX_PLAINTEXT_BYTES) {
    throw new Error('Export exceeds the maximum supported uncompressed size (250 MB).');
  }

  const out = new Uint8ArrayWriter();
  const writer = new ZipWriter(out, { useWebWorkers: false });
  const options = {
    level: 6,
    ...(normalized ? { password: normalized, encryptionStrength: 3, zipCrypto: false } : {}),
  };
  for (const item of encodedFiles) {
    await writer.add(item.name, new Uint8ArrayReader(item.bytes), options);
  }
  await writer.close();
  const bytes = await out.getData();
  if (bytes.byteLength > MAX_PACK_BYTES) {
    throw new Error('Compressed zip archive exceeds the 50 MB limit.');
  }
  return { bytes, rawBytes, compressedBytes: bytes.byteLength, packBytes: bytes.byteLength };
}

function isUnsafeZipPath(filename) {
  return /^(?:[\\/]|[a-zA-Z]:)/.test(filename) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(filename);
}

function isIgnoredZipEntry(filename) {
  const parts = filename.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.includes('__MACOSX') || parts.at(-1) === '.DS_Store' || (parts.at(-1) || '').startsWith('._');
}

function pickZipTarget(entries) {
  const usable = [];
  for (const entry of entries) {
    if (entry.directory || isIgnoredZipEntry(entry.filename)) continue;
    if (isUnsafeZipPath(entry.filename)) throw new Error('Zip archive contains an unsafe file path.');
    const base = entry.filename.replace(/\\/g, '/').split('/').at(-1).toLowerCase();
    usable.push({ entry, base });
  }
  const jsonExact = usable.find((item) => item.base === 'backup.json');
  if (jsonExact) return { entry: jsonExact.entry, entryKind: 'backup' };
  const jsonAny = usable.find((item) => item.base.endsWith('.json'));
  if (jsonAny) return { entry: jsonAny.entry, entryKind: 'backup' };
  const csvExact = usable.find((item) => item.base === 'transactions.csv');
  if (csvExact) return { entry: csvExact.entry, entryKind: 'csv' };
  const csvAny = usable.find((item) => item.base.endsWith('.csv'));
  if (csvAny) return { entry: csvAny.entry, entryKind: 'csv' };
  throw new Error('This .zip archive does not contain a Pocket Ledger backup (.json) or spreadsheet (.csv).');
}

export async function readZipArchive(inputBytes, { passphrase = '', maxPlaintextBytes = MAX_PLAINTEXT_BYTES } = {}) {
  const bytes = toUint8Array(inputBytes, 'Invalid zip archive input.');
  if (bytes.byteLength > MAX_PACK_BYTES) throw new Error('Choose a zip archive smaller than 50 MB.');
  if (!isZipBytes(bytes)) throw new Error('This file is not a valid zip archive.');

  const reader = new ZipReader(new Uint8ArrayReader(bytes), { useWebWorkers: false });
  let entries;
  try {
    entries = await reader.getEntries();
  } catch (error) {
    await reader.close().catch(() => {});
    if (/unsafe/i.test(error?.message)) throw new Error('Zip archive contains an unsafe file path.');
    throw new Error('Zip archive is damaged or could not be read.');
  }

  let selected;
  let extracted;
  try {
    if (entries.length > MAX_ZIP_ENTRIES) throw new Error('This zip archive contains too many files.');
    selected = pickZipTarget(entries);
    if (selected.entry.encrypted && !passphrase) {
      return { status: 'needs-password', container: 'zip', entryName: selected.entry.filename };
    }
    const writer = new BoundedUint8ArrayWriter(maxPlaintextBytes, 'Zip archive entry');
    try {
      extracted = await selected.entry.getData(
        writer,
        selected.entry.encrypted ? { password: passphrase.normalize('NFC') } : undefined,
      );
    } catch (error) {
      if (writer.exceeded) {
        throw new Error('Zip archive entry exceeds the maximum supported uncompressed size (250 MB).');
      }
      const msg = String(error?.message || '');
      if (selected.entry.encrypted || /password|signature|encrypted/i.test(msg)) {
        throw new Error('Wrong passphrase or damaged zip archive.');
      }
      throw new Error('Zip archive is damaged or could not be extracted.');
    }
  } finally {
    await reader.close().catch(() => {});
  }

  const label = selected.entryKind === 'backup' ? 'Backup file payload' : 'CSV file';
  const text = decodeUtf8(extracted, label);
  if (selected.entryKind === 'backup') {
    const payload = parseJsonText(text, 'Backup file payload');
    return { status: 'ready', container: 'zip', kind: 'backup', payload, encrypted: Boolean(selected.entry.encrypted) };
  }
  return {
    status: 'ready',
    container: 'zip',
    kind: 'csv',
    csvText: text,
    sourceName: selected.entry.filename,
    encrypted: Boolean(selected.entry.encrypted),
  };
}

function classifyDecodedText(text, container) {
  const clean = text.replace(/^\uFEFF/, '');
  if (clean.trimStart().startsWith('{')) {
    return { status: 'ready', container, kind: 'backup', payload: parseJsonText(clean, 'Backup file'), encrypted: false };
  }
  return { status: 'ready', container, kind: 'csv', csvText: text, encrypted: false };
}

export async function inspectAndDecodeContainer(inputBytes, { passphrase = '', maxPlaintextBytes = MAX_PLAINTEXT_BYTES } = {}) {
  const bytes = toUint8Array(inputBytes, 'Invalid import file input.');
  if (isBackupPack(bytes)) {
    if (bytes.byteLength > MAX_PACK_BYTES) throw new Error('Choose a backup pack smaller than 50 MB.');
    if (!passphrase) return { status: 'needs-password', container: 'pledger' };
    const payload = await decryptPack(bytes, passphrase, { maxPlaintextBytes });
    if (payload?.format === CSV_PACK_FORMAT) {
      if (payload.version !== 1 || typeof payload.csv !== 'string') {
        throw new Error('Unsupported encrypted CSV file.');
      }
      return {
        status: 'ready',
        container: 'pledger',
        kind: 'csv',
        csvText: payload.csv,
        sourceName: typeof payload.ledgerName === 'string' && payload.ledgerName ? payload.ledgerName : 'CSV Export',
        exportedAt: typeof payload.exportedAt === 'string' ? payload.exportedAt : null,
        encrypted: true,
      };
    }
    return { status: 'ready', container: 'pledger', kind: 'backup', payload, encrypted: true };
  }
  if (isZipBytes(bytes)) {
    return readZipArchive(bytes, { passphrase, maxPlaintextBytes });
  }
  if (isGzipBytes(bytes)) {
    const raw = await decompressBytesGzip(bytes, { maxPlaintextBytes });
    return classifyDecodedText(decodeUtf8(raw, 'Compressed file'), 'gzip');
  }
  if (bytes.byteLength > maxPlaintextBytes) {
    throw new Error('File exceeds the maximum supported size (250 MB).');
  }
  return classifyDecodedText(decodeUtf8(bytes, 'Import file'), 'plain');
}

function packResult(packed, spec) {
  const packBytes = packed.packBytes ?? packed.compressedBytes ?? packed.bytes.byteLength;
  return {
    bytes: packed.bytes,
    rawBytes: packed.rawBytes,
    compressedBytes: packed.compressedBytes ?? packBytes,
    packBytes,
    compressed: spec.compressed,
    encrypted: spec.encrypted,
    format: spec.value,
  };
}

async function encodeBySpec(spec, { zipFiles = null, jsonPayload = null, textPayload = null, password = '' } = {}) {
  if (spec.codec === 'zip') {
    const packed = await createZipArchive(zipFiles(), { password: spec.encrypted ? password : '' });
    return packResult(packed, spec);
  }
  if (spec.codec === 'pledger') {
    return packResult(await encryptPack(jsonPayload(), password), spec);
  }
  if (spec.codec === 'gzip') {
    const packed = textPayload !== null ? await compressTextGzip(textPayload) : await compressJsonGzip(jsonPayload());
    return packResult(packed, spec);
  }
  if (spec.codec === 'plain') {
    const bytes = encoder.encode(textPayload);
    return packResult({ bytes, rawBytes: bytes.byteLength, compressedBytes: bytes.byteLength, packBytes: bytes.byteLength }, spec);
  }
  throw new Error('Unsupported export format.');
}

export async function encodeBackupContainer(backup, { format = '', password = '', csvText = '', getCsvText = null } = {}) {
  const spec = getExportFormatSpec('backup', resolveExportFormat('backup', { format, password }));
  if (!spec) throw new Error('Unsupported backup export format.');
  return encodeBySpec(spec, {
    password,
    jsonPayload: () => backup,
    zipFiles: () => [
      { name: 'backup.json', data: JSON.stringify(backup) },
      { name: 'transactions.csv', data: typeof getCsvText === 'function' ? getCsvText() : csvText },
    ],
  });
}

export async function encodeCheckpointContainer(checkpoint) {
  const spec = getExportFormatSpec('checkpoint', resolveExportFormat('checkpoint'));
  return encodeBySpec(spec, { jsonPayload: () => checkpoint });
}

export async function encodeCsvContainer(
  csvText,
  { format = '', compress = false, password = '', ledgerName = 'Ledger', exportedAt = new Date().toISOString() } = {},
) {
  const spec = getExportFormatSpec('csv', resolveExportFormat('csv', { format, compress, password }));
  if (!spec) throw new Error('Unsupported CSV export format.');
  return encodeBySpec(spec, {
    password,
    textPayload: csvText,
    jsonPayload: () => ({ format: CSV_PACK_FORMAT, version: 1, exportedAt, ledgerName, csv: csvText }),
    zipFiles: () => [{ name: 'transactions.csv', data: csvText }],
  });
}
