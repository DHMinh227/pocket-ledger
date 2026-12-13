import test from 'node:test';
import assert from 'node:assert/strict';
import sample from '../web/sample-transactions.json' with { type: 'json' };
import {
  decryptPack,
  DEFAULT_ITERATIONS,
  encryptPack,
  HEADER_BYTES,
  isSyncPack,
  MIN_ITERATIONS,
  MIN_PACK_BYTES,
} from '../web/sync/crypto.js';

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
  assert.equal(isSyncPack(packed.bytes), true);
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
  await assert.rejects(() => decryptPack(packed.bytes, 'wrong-passphrase-here'), /Wrong passphrase or damaged sync pack/);
});

test('decryptPack detects single-bit tampering in header, ciphertext, and auth tag', async () => {
  const packed = await encryptPack({ entries: ['a', 'b', 'c'] }, PASS, FAST);
  // Flip a bit in: version(4), iterations(11), salt(12), iv(28), ciphertext(40), auth tag(end)
  for (const offset of [4, 11, 12, 28, HEADER_BYTES, packed.bytes.byteLength - 1]) {
    const tampered = packed.bytes.slice();
    tampered[offset] ^= 0x01;
    await assert.rejects(() => decryptPack(tampered, PASS));
  }
});

test('header validation rejects non-PLDG files, truncated inputs, bad versions, and out-of-range iterations', async () => {
  assert.equal(isSyncPack(new Uint8Array([0x50, 0x4c, 0x44])), false);
  assert.equal(isSyncPack(new TextEncoder().encode('{"format":"pocket-ledger"}')), false);

  await assert.rejects(() => decryptPack(new TextEncoder().encode('{"format":"pocket-ledger"}'), PASS), /not a Pocket Ledger encrypted sync pack/);

  const tooShort = new Uint8Array(MIN_PACK_BYTES - 1);
  tooShort.set([0x50, 0x4c, 0x44, 0x47], 0);
  await assert.rejects(() => decryptPack(tooShort, PASS), /truncated or damaged/);

  const packed = await encryptPack({ ok: true }, PASS, FAST);
  const badVersion = packed.bytes.slice();
  badVersion[4] = 2;
  await assert.rejects(() => decryptPack(badVersion, PASS), /Unsupported sync pack version/);

  const lowIter = packed.bytes.slice();
  new DataView(lowIter.buffer).setUint32(8, 10_000, false);
  await assert.rejects(() => decryptPack(lowIter, PASS), /unsupported key derivation cost/);

  const highIter = packed.bytes.slice();
  new DataView(highIter.buffer).setUint32(8, 9_999_999, false);
  await assert.rejects(() => decryptPack(highIter, PASS), /unsupported key derivation cost/);
});

test('passphrase rules enforce minimum length on export, non-empty on import, and NFC normalization', async () => {
  await assert.rejects(() => encryptPack({ a: 1 }, 'short-pass', FAST), /at least 12 characters/);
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
