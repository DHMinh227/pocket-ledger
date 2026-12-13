export const PACK_EXTENSION = '.pledger';
export const HEADER_BYTES = 40;
export const MIN_PACK_BYTES = 56;
export const MAX_PACK_BYTES = 50 * 1024 * 1024;
export const MAX_PLAINTEXT_BYTES = 250 * 1024 * 1024;
export const DEFAULT_ITERATIONS = 600_000;
export const MIN_ITERATIONS = 100_000;
export const MAX_ITERATIONS = 5_000_000;
export const MIN_PASSPHRASE_LENGTH = 12;

const MAGIC = [0x50, 0x4c, 0x44, 0x47]; // "PLDG"
const VERSION_1 = 1;
const KDF_PBKDF2_SHA256 = 1;
const COMPRESSION_GZIP = 1;
const CIPHER_AES_256_GCM = 1;
const SALT_BYTES = 16;
const IV_BYTES = 12;

const encoder = new TextEncoder();

export function assertCryptoSupport() {
  if (
    typeof globalThis.crypto?.subtle?.importKey !== 'function' ||
    typeof globalThis.crypto?.subtle?.deriveKey !== 'function' ||
    typeof globalThis.crypto?.subtle?.encrypt !== 'function' ||
    typeof globalThis.crypto?.subtle?.decrypt !== 'function' ||
    typeof globalThis.crypto?.getRandomValues !== 'function' ||
    typeof globalThis.CompressionStream !== 'function' ||
    typeof globalThis.DecompressionStream !== 'function'
  ) {
    throw new Error('Encrypted sync packs require HTTPS (or localhost) in a current browser.');
  }
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new Error('Invalid binary sync pack input.');
}

export function isSyncPack(input) {
  if (!input) return false;
  let bytes;
  try {
    bytes = toUint8Array(input);
  } catch {
    return false;
  }
  return bytes.byteLength >= 4 &&
    bytes[0] === MAGIC[0] &&
    bytes[1] === MAGIC[1] &&
    bytes[2] === MAGIC[2] &&
    bytes[3] === MAGIC[3];
}

function concatChunks(chunks, total) {
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function runTransformStream(stream, input, { maxOutputBytes = Infinity, onTooLarge, onStreamError }) {
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const chunks = [];
  let total = 0;

  // Write and drain concurrently so large payloads cannot deadlock stream backpressure.
  const writePromise = (async () => {
    await writer.write(input);
    await writer.close();
  })();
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
    return concatChunks(chunks, total);
  } catch (error) {
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
    if (error?.message === onTooLarge) throw error;
    throw new Error(onStreamError);
  }
}

async function gzipCompress(bytes) {
  return runTransformStream(new CompressionStream('gzip'), bytes, {
    maxOutputBytes: MAX_PACK_BYTES,
    onTooLarge: 'Compressed sync pack exceeds the 50 MB limit.',
    onStreamError: 'Could not compress the sync pack.',
  });
}

async function gzipDecompress(bytes, maxBytes = MAX_PLAINTEXT_BYTES) {
  return runTransformStream(new DecompressionStream('gzip'), bytes, {
    maxOutputBytes: maxBytes,
    onTooLarge: 'Sync pack exceeds the maximum supported uncompressed size (250 MB).',
    onStreamError: 'Sync pack payload is damaged or could not be decompressed.',
  });
}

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

function buildHeader(iterations, salt, iv) {
  const header = new Uint8Array(HEADER_BYTES);
  header.set(MAGIC, 0);
  header[4] = VERSION_1;
  header[5] = KDF_PBKDF2_SHA256;
  header[6] = COMPRESSION_GZIP;
  header[7] = CIPHER_AES_256_GCM;
  new DataView(header.buffer, header.byteOffset, HEADER_BYTES).setUint32(8, iterations, false);
  header.set(salt, 12);
  header.set(iv, 28);
  return header;
}

export async function encryptPack(payload, passphrase, { iterations = DEFAULT_ITERATIONS } = {}) {
  assertCryptoSupport();
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Use a passphrase with at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new Error('Invalid key derivation iteration count.');
  }
  const plaintext = encoder.encode(JSON.stringify(payload));
  if (plaintext.byteLength > MAX_PLAINTEXT_BYTES) {
    throw new Error('Sync pack exceeds the maximum supported uncompressed size (250 MB).');
  }
  const compressed = await gzipCompress(plaintext);
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const header = buildHeader(iterations, salt, iv);
  const key = await deriveKey(passphrase, salt, iterations, 'encrypt');
  const encryptedBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: header },
    key,
    compressed,
  );
  const encrypted = new Uint8Array(encryptedBuffer);
  const packBytes = HEADER_BYTES + encrypted.byteLength;
  if (packBytes > MAX_PACK_BYTES) {
    throw new Error('Encrypted sync pack exceeds the 50 MB limit.');
  }
  const combined = new Uint8Array(packBytes);
  combined.set(header, 0);
  combined.set(encrypted, HEADER_BYTES);
  return {
    bytes: combined,
    rawBytes: plaintext.byteLength,
    compressedBytes: compressed.byteLength,
    packBytes,
  };
}

export async function decryptPack(inputBytes, passphrase, { maxPlaintextBytes = MAX_PLAINTEXT_BYTES } = {}) {
  assertCryptoSupport();
  const bytes = toUint8Array(inputBytes);
  if (bytes.byteLength > MAX_PACK_BYTES) {
    throw new Error('Choose a sync pack smaller than 50 MB.');
  }
  if (!isSyncPack(bytes)) {
    throw new Error('This file is not a Pocket Ledger encrypted sync pack.');
  }
  if (bytes.byteLength < MIN_PACK_BYTES) {
    throw new Error('This sync pack is truncated or damaged.');
  }
  const version = bytes[4];
  if (version !== VERSION_1) {
    throw new Error('Unsupported sync pack version. Update Pocket Ledger.');
  }
  const kdfId = bytes[5];
  const compressionId = bytes[6];
  const cipherId = bytes[7];
  if (kdfId !== KDF_PBKDF2_SHA256 || compressionId !== COMPRESSION_GZIP || cipherId !== CIPHER_AES_256_GCM) {
    throw new Error('Unsupported sync pack cipher or compression format.');
  }
  const iterations = new DataView(bytes.buffer, bytes.byteOffset, HEADER_BYTES).getUint32(8, false);
  if (iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new Error('Sync pack header has an unsupported key derivation cost.');
  }
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Enter the passphrase to unlock this sync pack.');
  }

  const header = bytes.subarray(0, HEADER_BYTES);
  const salt = bytes.subarray(12, 28);
  const iv = bytes.subarray(28, 40);
  const ciphertext = bytes.subarray(HEADER_BYTES);

  const key = await deriveKey(passphrase, salt, iterations, 'decrypt');
  let decrypted;
  try {
    const buffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: header },
      key,
      ciphertext,
    );
    decrypted = new Uint8Array(buffer);
  } catch {
    throw new Error('Wrong passphrase or damaged sync pack.');
  }

  const decompressed = await gzipDecompress(decrypted, maxPlaintextBytes);
  let json;
  try {
    json = new TextDecoder('utf-8', { fatal: true }).decode(decompressed);
  } catch {
    throw new Error('Sync pack payload is not valid UTF-8.');
  }
  try {
    return JSON.parse(json);
  } catch {
    throw new Error('Sync pack payload is not valid JSON.');
  }
}
