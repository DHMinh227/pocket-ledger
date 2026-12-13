import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { LedgerEngine } from '../web/db/engine.js';
import sample from '../web/sample-transactions.json' with { type: 'json' };
import {
  buildPocketLedgerBackup,
  claimSetupToken,
  classifyTransaction,
  deterministicIds,
  epochToIsoDate,
  fetchSimplefinAccounts,
  parseAmountToSignedCents,
  pushOperationsToSyncServer,
  resolveFirebaseIdToken,
  transformSimplefinPayload,
  truncateDescription,
} from '../scripts/simplefin-sync.js';

function makeEngine(now = () => Date.now()) {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    exec: (sql) => sqlite.exec(sql),
    run: (sql, params = []) => sqlite.prepare(sql).run(...params),
    all: (sql, params = []) => sqlite.prepare(sql).all(...params),
  };
  const engine = new LedgerEngine(db, { now });
  engine.initialize({ sample, personal: [], mode: 'personal' });
  return engine;
}

test('parseAmountToSignedCents parses signed decimal strings using integer math only', () => {
  assert.deepEqual(parseAmountToSignedCents('-42.50'), { type: 'expense', amountCents: 4250 });
  assert.deepEqual(parseAmountToSignedCents('1250.00'), { type: 'income', amountCents: 125000 });
  assert.deepEqual(parseAmountToSignedCents('19.9'), { type: 'income', amountCents: 1990 });
  assert.deepEqual(parseAmountToSignedCents('-0.015'), { type: 'expense', amountCents: 2 });
  assert.equal(parseAmountToSignedCents('0.00'), null);
  assert.equal(parseAmountToSignedCents('-0'), null);
  assert.deepEqual(parseAmountToSignedCents('9999999.99'), { type: 'income', amountCents: 999999999 });
  assert.equal(parseAmountToSignedCents('10000000.00'), null);
  assert.equal(parseAmountToSignedCents('abc'), null);
});

test('truncateDescription collapses whitespace and respects 80 UTF-16 code units without splitting surrogates', () => {
  assert.equal(truncateDescription('   Whole   Foods  Market  '), 'Whole Foods Market');
  assert.equal(truncateDescription('   '), 'Bank transaction');
  const withSurrogateAtBoundary = `${'a'.repeat(79)}\u{1F600}tail`;
  const truncated = truncateDescription(withSurrogateAtBoundary);
  assert.equal(truncated.length, 79);
  assert.equal(truncated, 'a'.repeat(79));
});

test('classifyTransaction maps expense and income descriptions to valid categories', () => {
  assert.equal(classifyTransaction('Whole Foods Market #12', 'expense'), 'Food & drink');
  assert.equal(classifyTransaction('City Metro Transit', 'expense'), 'Transport');
  assert.equal(classifyTransaction('Comcast Internet Bill', 'expense'), 'Bills');
  assert.equal(classifyTransaction('Netflix Subscription', 'expense'), 'Entertainment');
  assert.equal(classifyTransaction('CVS Pharmacy', 'expense'), 'Health');
  assert.equal(classifyTransaction('Apartment Rent', 'expense'), 'Housing');
  assert.equal(classifyTransaction('Amazon Marketplace', 'expense'), 'Shopping');
  assert.equal(classifyTransaction('Random Merchant', 'expense'), 'Other');
  assert.equal(classifyTransaction('ACME Payroll Direct Deposit', 'income'), 'Salary');
  assert.equal(classifyTransaction('Stripe Client Payment', 'income'), 'Freelance');
  assert.equal(classifyTransaction('Bank Interest', 'income'), 'Other income');
});

test('deterministicIds produces protocol-compliant unique IDs and epochToIsoDate formats UTC dates', () => {
  const a = deterministicIds('acct-1', 'tx-99');
  const b = deterministicIds('acct-1', 'tx-99');
  const c = deterministicIds('acct-2', 'tx-99');
  assert.deepEqual(a, b);
  assert.notEqual(a.recordId, c.recordId);
  assert.match(a.recordId, /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/);
  assert.match(a.opId, /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/);
  assert.equal(epochToIsoDate(1794614400), '2026-11-14');
});

test('transformSimplefinPayload filters pending/non-USD, deduplicates reruns, and produces importable Pocket Ledger v1 backup', () => {
  const now = 1794650000000;
  const payload = {
    errors: [],
    accounts: [
      {
        id: 'chk-usd-1',
        name: 'Checking',
        currency: 'USD',
        transactions: [
          { id: 't1', posted: 1794528000, amount: '-18.75', description: 'Starbucks Coffee', pending: false },
          { id: 't2', posted: 1794528000, amount: '3200.00', description: 'ACME Payroll Direct Deposit', pending: false },
          { id: 't3', posted: 1794528000, amount: '-9.99', description: 'Pending Cafe', pending: true },
          { id: 't4', posted: 1794528000, amount: '0.00', description: 'Zero fee', pending: false },
        ],
      },
      {
        id: 'chk-eur-1',
        name: 'Euro Account',
        currency: 'EUR',
        transactions: [
          { id: 'e1', posted: 1794528000, amount: '-50.00', description: 'Paris Cafe', pending: false },
        ],
      },
    ],
  };

  const first = transformSimplefinPayload(payload, { deviceId: '00000000-0000-4000-8000-000000000001' }, { now });
  assert.equal(first.operations.length, 2);
  assert.equal(first.stats.accountsTotal, 2);
  assert.equal(first.stats.accountsUsd, 1);
  assert.equal(first.stats.skippedNonUsdAccounts, 1);
  assert.equal(first.stats.skippedPending, 1);
  assert.equal(first.stats.skippedInvalidAmount, 1);
  assert.equal(first.stats.added, 2);

  // Rerun with same payload deduplicates everything
  const second = transformSimplefinPayload(payload, first.nextState, { now: now + 1000 });
  assert.equal(second.operations.length, 0);
  assert.equal(second.stats.skippedDuplicate, 2);

  // Feed built backup directly into Pocket Ledger's real LedgerEngine.importBackup()
  const backup = buildPocketLedgerBackup(first.operations, { now });
  const engine = makeEngine(() => now);
  const importedId = engine.importBackup(backup);
  const imported = engine.listTransactions(importedId);
  assert.equal(imported.length, 2);
  const summary = engine.summary(importedId);
  assert.equal(summary.income, 320000);
  assert.equal(summary.spending, 1875);
  assert.equal(summary.savings, 318125);
});

test('claimSetupToken, fetchSimplefinAccounts, resolveFirebaseIdToken, and pushOperationsToSyncServer handle HTTP flows and batching', async () => {
  const claimUrl = 'https://bridge.example.com/claim/secret-token';
  const setupToken = Buffer.from(claimUrl, 'utf8').toString('base64');

  const claimed = await claimSetupToken(setupToken, async (url, init) => {
    assert.equal(url, claimUrl);
    assert.equal(init.method, 'POST');
    return new Response('https://user123:pass456@bridge.example.com/simplefin', { status: 200 });
  });
  assert.equal(claimed, 'https://user123:pass456@bridge.example.com/simplefin');

  const accounts = await fetchSimplefinAccounts(claimed, {
    startDate: 1700000000,
    endDate: 1700086400,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://bridge.example.com/simplefin/accounts?start-date=1700000000&end-date=1700086400');
      assert.equal(init.headers.Authorization, `Basic ${Buffer.from('user123:pass456').toString('base64')}`);
      return new Response(JSON.stringify({ accounts: [], errors: [] }), { status: 200 });
    },
  });
  assert.deepEqual(accounts, { accounts: [], errors: [] });

  const token = await resolveFirebaseIdToken(
    { FIREBASE_WEB_API_KEY: 'api-key', FIREBASE_REFRESH_TOKEN: 'refresh-tok' },
    async (url, init) => {
      assert.match(url, /securetoken\.googleapis\.com\/v1\/token\?key=api-key/);
      assert.equal(init.method, 'POST');
      return new Response(JSON.stringify({ id_token: 'fresh-jwt' }), { status: 200 });
    },
  );
  assert.equal(token, 'fresh-jwt');

  // Batch >100 operations across 2 /v1/sync calls
  const ops = Array.from({ length: 105 }, (_, idx) => ({
    protocol: 1,
    id: `op-${idx}`,
    ledgerId: 'main',
    deviceId: '00000000-0000-4000-8000-000000000001',
    recordId: `rec-${idx}`,
    clock: `001700000000000:${String(idx).padStart(6, '0')}:00000000-0000-4000-8000-000000000001`,
    kind: 'put',
    fields: {
      amountCents: 100,
      date: '2026-11-14',
      description: 'Test',
      classification: { type: 'expense', category: 'Other' },
    },
    restores: [],
  }));

  const batches = [];
  const syncResult = await pushOperationsToSyncServer(ops, {
    syncUrl: 'https://sync.example.com/',
    idToken: 'fresh-jwt',
    cursor: '10',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://sync.example.com/v1/sync');
      assert.equal(init.headers.Authorization, 'Bearer fresh-jwt');
      const body = JSON.parse(init.body);
      batches.push(body);
      return new Response(
        JSON.stringify({
          protocol: 1,
          cursor: String(Number(body.cursor) + body.operations.length),
          acknowledged: body.operations.map((o) => o.id),
          changes: [],
          hasMore: false,
        }),
        { status: 200 },
      );
    },
  });

  assert.equal(batches.length, 2);
  assert.equal(batches[0].operations.length, 100);
  assert.equal(batches[1].operations.length, 5);
  assert.equal(batches[1].cursor, '110');
  assert.equal(syncResult.pushed, 105);
  assert.equal(syncResult.cursor, '115');
  assert.equal(syncResult.acknowledged.length, 105);
});

test('transformSimplefinPayload skips unposted zero timestamps and uses valid transacted_at when posted is 0', () => {
  const now = 1794650000000;
  const payload = {
    errors: [],
    accounts: [
      {
        id: 'chk-1',
        name: 'Checking',
        currency: 'USD',
        transactions: [
          { id: 'p1', posted: 0, amount: '-12.00', description: 'Unposted coffee', pending: true },
          { id: 'p2', posted: 0, transacted_at: 1794528000, amount: '-8.50', description: 'Pending cafe', pending: true },
        ],
      },
    ],
  };
  const result = transformSimplefinPayload(
    payload,
    { deviceId: '00000000-0000-4000-8000-000000000001' },
    { includePending: true, now },
  );
  assert.equal(result.stats.skippedInvalidDate, 1);
  assert.equal(result.operations.length, 1);
  assert.equal(result.operations[0].fields.date, '2026-11-13');
});
