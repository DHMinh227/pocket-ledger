import test from 'node:test';
import assert from 'node:assert/strict';
import sample from '../web/sample-transactions.json' with { type: 'json' };
import * as cryptoMod from '../web/data/crypto.js';
import {
  compressJsonGzip,
  compressTextGzip,
  createZipArchive,
  decompressJsonGzip,
  decompressTextGzip,
  decryptPack,
  DEFAULT_ITERATIONS,
  encodeBackupContainer,
  encodeCheckpointContainer,
  encodeCsvContainer,
  encryptPack,
  HEADER_BYTES,
  inspectAndDecodeContainer,
  isBackupPack,
  isGzipBytes,
  isZipBytes,
  MIN_ITERATIONS,
  MIN_PACK_BYTES,
  readZipArchive,
} from '../web/data/crypto.js';
import {
  buildExportResult,
  describeLockedContainer,
  EXPORT_FORMATS,
  formatByteSize,
  getExportFormatSpec,
  resolveExportFormat,
} from '../web/data/formats.js';

const FAST = { iterations: MIN_ITERATIONS };
const PASS = 'correct-horse-battery-staple';

test('encryptPack and decryptPack round-trip with default 600k iterations and strong compression', async () => {
  const payload = {
    format: 'pocket-ledger',
    version: 1,
    currency: 'USD',
    records: sample.slice(0, 80),
  };
  const packed = await encryptPack(payload, PASS);
  assert.equal(isBackupPack(packed.bytes), true);
  const view = new DataView(packed.bytes.buffer, packed.bytes.byteOffset, HEADER_BYTES);
  assert.equal(packed.bytes[4], 1);
  assert.equal(view.getUint32(8, false), DEFAULT_ITERATIONS);
  assert.ok(packed.packBytes < packed.rawBytes * 0.5, `expected >50% compression, got ${packed.packBytes}/${packed.rawBytes}`);

  const decoded = await decryptPack(packed.bytes, PASS);
  assert.deepEqual(decoded, payload);
});

test('encryptPack produces distinct salt, iv, and ciphertext on repeated calls', async () => {
  const payload = { hello: 'world', entries: [1, 2, 3] };
  const first = await encryptPack(payload, PASS, FAST);
  const second = await encryptPack(payload, PASS, FAST);
  assert.notDeepEqual(first.bytes.subarray(12, 28), second.bytes.subarray(12, 28));
  assert.notDeepEqual(first.bytes.subarray(28, 40), second.bytes.subarray(28, 40));
  assert.notDeepEqual(first.bytes.subarray(HEADER_BYTES), second.bytes.subarray(HEADER_BYTES));
});

test('decryptPack rejects wrong passphrase without leaking details', async () => {
  const packed = await encryptPack({ secret: 12345 }, PASS, FAST);
  await assert.rejects(() => decryptPack(packed.bytes, 'wrong-passphrase-here'), /Wrong passphrase or damaged backup pack/);
});

test('decryptPack detects single-bit tampering in header, ciphertext, and auth tag', async () => {
  const packed = await encryptPack({ entries: ['a', 'b', 'c'] }, PASS, FAST);
  for (const offset of [4, 11, 12, 28, HEADER_BYTES, packed.bytes.byteLength - 1]) {
    const tampered = packed.bytes.slice();
    tampered[offset] ^= 0x01;
    await assert.rejects(() => decryptPack(tampered, PASS));
  }
});

test('header validation rejects non-PLDG files, truncated inputs, bad versions, and out-of-range iterations', async () => {
  assert.equal(isBackupPack(new Uint8Array([0x50, 0x4c, 0x44])), false);
  assert.equal(isBackupPack(new TextEncoder().encode('{"format":"pocket-ledger"}')), false);

  await assert.rejects(() => decryptPack(new TextEncoder().encode('{"format":"pocket-ledger"}'), PASS), /not a Pocket Ledger encrypted backup pack/);

  const tooShort = new Uint8Array(MIN_PACK_BYTES - 1);
  tooShort.set([0x50, 0x4c, 0x44, 0x47], 0);
  await assert.rejects(() => decryptPack(tooShort, PASS), /truncated or damaged/);

  const packed = await encryptPack({ ok: true }, PASS, FAST);
  const badVersion = packed.bytes.slice();
  badVersion[4] = 2;
  await assert.rejects(() => decryptPack(badVersion, PASS), /Unsupported backup pack version/);

  const lowIter = packed.bytes.slice();
  new DataView(lowIter.buffer).setUint32(8, 10_000, false);
  await assert.rejects(() => decryptPack(lowIter, PASS), /unsupported key derivation cost/);

  const highIter = packed.bytes.slice();
  new DataView(highIter.buffer).setUint32(8, 9_999_999, false);
  await assert.rejects(() => decryptPack(highIter, PASS), /unsupported key derivation cost/);
});

test('passphrase rules enforce minimum length on export, non-empty on import, non-blank, and NFC normalization', async () => {
  await assert.rejects(() => encryptPack({ a: 1 }, 'short-pass', FAST), /at least 12 characters/);
  await assert.rejects(() => encryptPack({ a: 1 }, '            ', FAST), /not blank spaces/);
  const decomposedTooShort = 'a\u0301'.repeat(6);
  assert.equal(decomposedTooShort.length, 12);
  assert.equal(decomposedTooShort.normalize('NFC').length, 6);
  await assert.rejects(() => encryptPack({ a: 1 }, decomposedTooShort, FAST), /at least 12 characters/);
  await assert.rejects(() => encryptPack({ a: 1 }, PASS, { iterations: 1000 }), /iteration count/);

  const nfc = 'm\u1eadt-kh\u1ea9u-d\u00e0i-123'.normalize('NFC');
  const nfd = nfc.normalize('NFD');
  assert.notEqual(nfc, nfd);

  const packed = await encryptPack({ note: 'Ti\u1ebfng Vi\u1ec7t' }, nfc, FAST);
  await assert.rejects(() => decryptPack(packed.bytes, ''), /Enter the passphrase/);
  const decoded = await decryptPack(packed.bytes, nfd);
  assert.equal(decoded.note, 'Ti\u1ebfng Vi\u1ec7t');
});

test('decryptPack enforces streaming decompression size cap cleanly', async () => {
  const big = { text: 'Pocket Ledger compressible payload! '.repeat(200) };
  const packed = await encryptPack(big, PASS, FAST);
  await assert.rejects(
    () => decryptPack(packed.bytes, PASS, { maxPlaintextBytes: 512 }),
    /exceeds the maximum supported uncompressed size/,
  );
});

test('gzip helpers compress and decompress JSON and CSV text with magic-byte and size checks', async () => {
  const payload = { format: 'pocket-ledger', version: 1, currency: 'USD', records: sample.slice(0, 30) };
  const gzJson = await compressJsonGzip(payload);
  assert.equal(isGzipBytes(gzJson.bytes), true);
  assert.equal(isBackupPack(gzJson.bytes), false);
  assert.ok(gzJson.compressedBytes < gzJson.rawBytes);
  assert.deepEqual(await decompressJsonGzip(gzJson.bytes), payload);

  const csvText = 'Date,Description,Amount\n2026-11-01,Coffee,-4.50\n'.repeat(20);
  const gzCsv = await compressTextGzip(csvText);
  assert.equal(isGzipBytes(gzCsv.bytes), true);
  assert.equal(await decompressTextGzip(gzCsv.bytes), csvText);

  assert.equal(isGzipBytes(new Uint8Array([0x1f])), false);
  await assert.rejects(() => decompressJsonGzip(new Uint8Array([0x7b, 0x7d])), /not a valid gzip archive/);
  await assert.rejects(
    () => decompressTextGzip(gzCsv.bytes, { maxPlaintextBytes: 128 }),
    /exceeds the maximum supported uncompressed size/,
  );
});

test('createZipArchive, readZipArchive, and inspectAndDecodeContainer handle plain/AES-256 ZIP, precedence, and zip-bombs', async () => {
  const backup = { format: 'pocket-ledger', version: 1, currency: 'USD', records: [], operations: [] };
  const csv = 'Date,Description,Amount\n2026-11-01,Coffee,-4.50\n';

  // Dual backup + CSV .zip prefers backup.json cleanly, both plain and AES-256 password-protected
  const plainZip = await createZipArchive([
    { name: 'transactions.csv', data: csv },
    { name: 'backup.json', data: JSON.stringify(backup) },
  ]);
  assert.equal(isZipBytes(plainZip.bytes), true);
  const decodedZip = await inspectAndDecodeContainer(plainZip.bytes);
  assert.equal(decodedZip.status, 'ready');
  assert.equal(decodedZip.container, 'zip');
  assert.equal(decodedZip.kind, 'backup');
  assert.deepEqual(decodedZip.payload, backup);

  // Also verify CSV entry is present alongside backup.json in standard .zip exports
  const { ZipReader, Uint8ArrayReader, Uint8ArrayWriter } = await import('@zip.js/zip.js');
  const zr = new ZipReader(new Uint8ArrayReader(plainZip.bytes), { useWebWorkers: false });
  const names = (await zr.getEntries()).map((e) => e.filename).sort();
  await zr.close();
  assert.deepEqual(names, ['backup.json', 'transactions.csv']);

  // AES-256 encrypted .zip returns needs-password without passphrase, rejects wrong password, and unlocks with NFC match
  await assert.rejects(() => createZipArchive([{ name: 'transactions.csv', data: csv }], { password: 'short' }), /at least 12/);
  const nfcPass = 'm\u1eadt-kh\u1ea9u-zip-12'.normalize('NFC');
  const encZip = await createZipArchive([
    { name: 'backup.json', data: JSON.stringify(backup) },
    { name: 'transactions.csv', data: csv },
  ], { password: nfcPass });
  assert.equal(isZipBytes(encZip.bytes), true);
  const lockedZip = await inspectAndDecodeContainer(encZip.bytes);
  assert.deepEqual(lockedZip, { status: 'needs-password', container: 'zip', entryName: 'backup.json' });
  await assert.rejects(() => inspectAndDecodeContainer(encZip.bytes, { passphrase: 'wrong-zip-passphrase' }), /Wrong passphrase or damaged zip archive/);
  const unlockedZip = await inspectAndDecodeContainer(encZip.bytes, { passphrase: nfcPass.normalize('NFD') });
  assert.equal(unlockedZip.status, 'ready');
  assert.equal(unlockedZip.kind, 'backup');
  assert.deepEqual(unlockedZip.payload, backup);

  // Verify AES-256 WinZip extra-field metadata (0x9901 + AES-3 strength) is written
  const encReader = new ZipReader(new Uint8ArrayReader(encZip.bytes), { useWebWorkers: false });
  const encEntries = await encReader.getEntries();
  await encReader.close();
  assert.equal(encEntries.every((e) => e.encrypted && !e.zipCrypto && e.extraFieldAES?.type === 0x9901 && e.extraFieldAES?.strength === 3), true);

  // CSV-only .zip resolves to kind: 'csv'
  const csvZip = await createZipArchive([{ name: 'folder/transactions.csv', data: csv }], { password: PASS });
  assert.equal((await inspectAndDecodeContainer(csvZip.bytes)).status, 'needs-password');
  const decodedCsvZip = await inspectAndDecodeContainer(csvZip.bytes, { passphrase: PASS });
  assert.equal(decodedCsvZip.kind, 'csv');
  assert.equal(decodedCsvZip.csvText, csv);

  // Streaming zip-bomb check
  const bombZip = await createZipArchive([{ name: 'transactions.csv', data: 'Date,Description,Amount\n2026-11-01,A,-1.00\n'.repeat(200) }]);
  await assert.rejects(
    () => readZipArchive(bombZip.bytes, { maxPlaintextBytes: 512 }),
    /exceeds the maximum supported uncompressed size/,
  );

  // Missing backup/csv inside .zip and unsafe path traversal
  const emptyNotesZip = await createZipArchive([{ name: 'readme.txt', data: 'hello' }]);
  await assert.rejects(() => readZipArchive(emptyNotesZip.bytes), /does not contain a Pocket Ledger backup/);
  const traversalZip = await createZipArchive([{ name: '../evil.csv', data: csv }]);
  await assert.rejects(() => readZipArchive(traversalZip.bytes), /unsafe file path/);

  // Unified decoder also handles .pledger needs-password and gzip JSON/CSV
  const pack = await encryptPack(backup, PASS, FAST);
  assert.deepEqual(await inspectAndDecodeContainer(pack.bytes), { status: 'needs-password', container: 'pledger' });
  const unlockedPack = await inspectAndDecodeContainer(pack.bytes, { passphrase: PASS });
  assert.equal(unlockedPack.kind, 'backup');
  const gzCsv = await compressTextGzip(csv);
  const decodedGzCsv = await inspectAndDecodeContainer(gzCsv.bytes);
  assert.equal(decodedGzCsv.kind, 'csv');
  assert.equal(decodedGzCsv.container, 'gzip');
});

test('formats policy and symmetric container codecs round-trip every backup, checkpoint, and CSV format', async () => {
  assert.equal(formatByteSize(512), '512 B');
  assert.equal(formatByteSize(2048), '2.0 KB');
  assert.equal(formatByteSize(2 * 1024 * 1024), '2.00 MB');
  assert.equal(resolveExportFormat('backup'), 'zip');
  assert.equal(resolveExportFormat('backup', { password: PASS }), 'pledger');
  assert.equal(resolveExportFormat('csv'), 'csv');
  assert.equal(resolveExportFormat('csv', { compress: true }), 'zip');
  assert.equal(resolveExportFormat('csv', { password: PASS }), 'csv.pledger');
  assert.equal(getExportFormatSpec('csv', 'csv.pledger')?.encrypted, true);
  assert.match(describeLockedContainer('zip'), /\.zip archive is encrypted/);
  assert.match(describeLockedContainer('pledger'), /\.pledger pack is encrypted/);

  const backup = { format: 'pocket-ledger', version: 1, currency: 'USD', records: [], operations: [] };
  const csv = 'Date,Description,Amount\n2026-11-01,Tea,-3.50\n';

  for (const format of ['zip', 'zip-encrypted', 'pledger', 'json.gz']) {
    const encoded = await encodeBackupContainer(backup, {
      format,
      password: format === 'zip-encrypted' || format === 'pledger' ? PASS : '',
      csvText: csv,
    });
    assert.equal(encoded.format, format);
    const meta = buildExportResult('backup', format, encoded, { ledgerId: 'personal', stamp: '2026-12-15' });
    assert.match(meta.notice, /downloaded/);
    const decoded = await inspectAndDecodeContainer(encoded.bytes, { passphrase: PASS });
    assert.equal(decoded.kind, 'backup');
    assert.deepEqual(decoded.payload, backup);
  }

  const cpEncoded = await encodeCheckpointContainer(backup);
  assert.equal(cpEncoded.format, 'json.gz');
  const cpMeta = buildExportResult('checkpoint', 'json.gz', cpEncoded, { stamp: '2026-12-15' });
  assert.equal(cpMeta.filename, 'pocket-ledger-checkpoint-2026-12-15.json.gz');
  assert.equal((await inspectAndDecodeContainer(cpEncoded.bytes)).kind, 'backup');

  for (const format of ['csv', 'zip', 'zip-encrypted', 'csv.pledger', 'csv.gz']) {
    const encoded = await encodeCsvContainer(csv, {
      format,
      password: format === 'zip-encrypted' || format === 'csv.pledger' ? PASS : '',
      ledgerName: 'Personal Ledger',
      exportedAt: '2026-12-15T00:00:00.000Z',
    });
    assert.equal(encoded.format, format);
    const meta = buildExportResult('csv', format, encoded, { stamp: '2026-12-15' });
    assert.ok(meta.filename.startsWith('pocket-ledger-transactions-2026-12-15'));
    const decoded = await inspectAndDecodeContainer(encoded.bytes, { passphrase: PASS });
    assert.equal(decoded.kind, 'csv');
    assert.equal(decoded.csvText, csv);
  }

  // Canonical format table uses 'csv.pledger' directly
  assert.ok(EXPORT_FORMATS.csv.some((item) => item.value === 'csv.pledger'));

  // BOM-prefixed gzip JSON decodes identically to plain/zip JSON
  const bomGz = await compressTextGzip(`\ufeff${JSON.stringify(backup)}`);
  assert.deepEqual(await decompressJsonGzip(bomGz.bytes), backup);

  // Missing CompressionStream surfaces the real gzip support error instead of masking it as HTTPS/Web Crypto
  const origCompressionStream = globalThis.CompressionStream;
  try {
    globalThis.CompressionStream = undefined;
    await assert.rejects(() => encryptPack(backup, PASS, FAST), /Compression Streams support/);
  } finally {
    globalThis.CompressionStream = origCompressionStream;
  }
});
