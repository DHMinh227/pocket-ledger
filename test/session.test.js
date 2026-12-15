import assert from 'node:assert/strict';
import test from 'node:test';
import { readLegacyBrowserData } from '../web/app.js';
import { createInProcessDatabase } from '../web/db/rpc.js';
import { WorkspaceSession } from '../web/session.js';
import { createTestEngine } from './helpers/sqlite.js';

test('WorkspaceSession uses atomic snapshots for startup/mutations, skips legacy reads on return, and manages CRUD, pagination, and chat matches', async () => {
  const { engine, sqlite } = createTestEngine({ withChat: true, initialize: false });
  const rpcLog = [];
  const baseDb = createInProcessDatabase(engine);
  const database = {
    call(method, args = [], options = {}) {
      rpcLog.push(method);
      return baseDb.call(method, args, options);
    },
  };
  let legacyReads = 0;

  const session = new WorkspaceSession({
    database,
    readLegacyStorage: () => { legacyReads += 1; return { sample: [], personal: [], mode: 'sample' }; },
    now: () => new Date(2026, 10, 20, 12),
    pageSize: 2,
  });

  const notices = [];
  let chatResets = 0;
  let matchesChanges = 0;
  session.addEventListener('notice', (e) => notices.push(e.detail.message));
  session.addEventListener('chat-reset', () => { chatResets += 1; });
  session.addEventListener('matches-change', () => { matchesChanges += 1; });

  try {
    await session.start();
    assert.equal(legacyReads, 1);
    assert.equal(session.ready, true);
    assert.equal(session.mode, 'sample');
    assert.equal(chatResets, 1);
    assert.equal(session.statusLabel(), 'Sample ledger · stays on this device');
    assert.match(session.statusDetailText(), /Demo entries/);
    // First boot issues bootState + initialize + 1 atomic workspaceSnapshot (+ background checkpoint)
    assert.deepEqual(rpcLog.slice(0, 3), ['bootState', 'initialize', 'workspaceSnapshot']);

    rpcLog.length = 0;
    await session.selectMode('personal');
    assert.deepEqual(rpcLog, ['setMode', 'workspaceSnapshot']);
    assert.equal(session.mode, 'personal');
    assert.equal(chatResets, 2);
    assert.equal(session.summary.spending, 0);
    assert.equal(session.statusLabel(), 'Saved locally on this device');

    // Returning boot reads persisted SQLite mode directly in 2 RPCs (bootState + workspaceSnapshot) and skips readLegacyStorage
    let returningLegacyReads = 0;
    rpcLog.length = 0;
    const returningSession = new WorkspaceSession({
      database,
      readLegacyStorage: () => { returningLegacyReads += 1; return { sample: [], personal: [], mode: 'sample' }; },
      now: () => new Date(2026, 10, 20, 12),
    });
    await returningSession.start();
    assert.equal(returningLegacyReads, 0);
    assert.equal(returningSession.mode, 'personal');
    assert.deepEqual(rpcLog.slice(0, 2), ['bootState', 'workspaceSnapshot']);

    await session.saveTransaction({
      id: 'tx-1', date: '2026-11-10', description: 'Coffee', category: 'Food & drink', type: 'expense', amountCents: 450,
    });
    await session.saveTransaction({
      id: 'tx-2', date: '2026-11-11', description: 'Books', category: 'Shopping', type: 'expense', amountCents: 1550,
    });
    await session.saveTransaction({
      id: 'tx-3', date: '2026-11-12', description: 'Payroll', category: 'Salary', type: 'income', amountCents: 50000,
    });
    await session.saveTransaction({
      id: 'tx-4', date: '2026-11-13', description: 'Tea', category: 'Food & drink', type: 'expense', amountCents: 300,
    });

    assert.equal(session.summary.spending, 2300);
    assert.equal(session.summary.income, 50000);
    assert.equal(session.transactionsPage.pageSize, 5);
    assert.ok(notices.includes('Transaction added.'));

    await session.saveTransaction(
      { id: 'tx-1', date: '2026-11-10', description: 'Coffee', category: 'Food & drink', type: 'expense', amountCents: 600 },
      { isEdit: true, baseline: { id: 'tx-1', date: '2026-11-10', description: 'Coffee', category: 'Food & drink', type: 'expense', amountCents: 450 } },
    );
    assert.equal(session.summary.spending, 2450);
    await session.reapplyAmount('tx-1', 450);
    assert.equal(session.summary.spending, 2300);

    // Pre-decoded data panel state loads in 1 single atomic dataPanelSnapshot RPC
    rpcLog.length = 0;
    const panelState = await session.loadDataPanelState();
    assert.deepEqual(rpcLog, ['dataPanelSnapshot']);
    assert.equal(panelState.canReturnToLocal, false);
    assert.ok(panelState.historyItems.some((item) => item.title.includes('$4.50') && item.sourceLabel === 'This device'));
    assert.equal(panelState.historyItems.some((item) => item.canReapplyAmount && item.reapplyAmountCents === 600), true);

    await session.removeTransaction('tx-2');
    assert.equal(session.summary.spending, 750);
    await session.restoreTransaction('tx-2');
    assert.equal(session.summary.spending, 2300);

    await session.setView('transactions');
    assert.equal(session.transactionsPage.total, 4);
    assert.equal(session.transactionsPage.rows.length, 2);
    assert.equal(session.transactionsPage.hasMore, true);
    await session.goToPage('next');
    assert.equal(session.transactionsPage.pageIndex, 1);
    assert.equal(session.transactionsPage.rows.length, 2);
    await session.goToPage('prev');
    assert.equal(session.transactionsPage.pageIndex, 0);
    await session.setTypeFilter('expense');
    assert.equal(session.transactionsPage.total, 3);

    await session.warmUpChat();
    const answer = await session.askQuestion('How much did I spend all time?');
    assert.equal(answer.text, 'You spent $23.00 across all dates.');
    assert.equal(answer.matchCount, 3);
    assert.equal(answer.emptyLabel, 'No expenses recorded.');

    // Session-owned matches inspection + Load More + stale ledger detection + close cancellation
    const mv = await session.openAnswerMatches(answer);
    assert.equal(mv.status, 'ready');
    assert.equal(mv.staleLedger, false);
    assert.equal(mv.emptyGroupText, 'No expenses recorded.');
    assert.equal(mv.groups[0].rows.length, 2);
    assert.equal(mv.groups[0].hasMore, true);
    assert.ok(matchesChanges >= 2);
    await session.loadMoreAnswerMatches(0);
    assert.equal(session.matchesView.groups[0].rows.length, 3);
    assert.equal(session.matchesView.groups[0].hasMore, false);

    // Stage-5 emptyLabel flows straight into matchesView without inspecting query.intent
    const savingsAns = await session.askQuestion('How much did I save?');
    assert.equal(savingsAns.emptyLabel, 'No transactions recorded.');
    const savingsMv = await session.openAnswerMatches(savingsAns);
    assert.equal(savingsMv.emptyGroupText, 'No transactions recorded.');

    // Editing after answer flags stale ledger when opening matches again
    await session.saveTransaction({ id: 'tx-5', date: '2026-11-14', description: 'Snack', category: 'Food & drink', type: 'expense', amountCents: 200 });
    await session.openAnswerMatches(answer);
    assert.equal(session.matchesView.staleLedger, true);
    assert.match(session.matchesView.headerText, /Ledger updated since this answer/);

    // closeAnswerMatches discards in-flight match fetches safely
    const pendingMatches = session.openAnswerMatches(answer);
    session.closeAnswerMatches();
    assert.equal(await pendingMatches, null);
    assert.equal(session.matchesView, null);
  } finally {
    sqlite.close();
  }
});

test('WorkspaceSession handles unified exportFile, uniform commitImport results, refreshed partial-retry previews, recovery, and integrity checks', async () => {
  const { engine, sqlite } = createTestEngine({ withChat: true, initialize: false });
  let importCsvFailPartial = false;
  const baseAdapter = createInProcessDatabase(engine);
  const database = {
    async call(method, args = [], options = {}) {
      if (method === 'commitImport' && importCsvFailPartial) {
        return {
          status: 'partial',
          kind: 'csv',
          targetLedgerId: 'personal',
          applied: 1,
          total: 2,
          alreadyImported: 0,
          skipped: 0,
          preview: {
            targetId: 'personal',
            targetName: 'My ledger',
            totalRows: 2,
            newRows: 1,
            newRecords: 1,
            alreadyImported: 1,
            skipped: 0,
          },
          error: 'Simulated partial CSV failure.',
          partialImport: { applied: 1, total: 2 },
        };
      }
      return baseAdapter.call(method, args, options);
    },
  };

  const session = new WorkspaceSession({
    database,
    readLegacyStorage: () => ({ sample: [], personal: [], mode: 'personal' }),
    now: () => new Date(2026, 10, 20, 12),
  });

  const notices = [];
  let dataChanges = 0;
  session.addEventListener('notice', (e) => notices.push(e.detail.message));
  session.addEventListener('data-change', () => { dataChanges += 1; });

  try {
    await session.start();
    assert.equal(session.getImportStep().step, 'select');

    const csvBuffer = new TextEncoder().encode('Date,Description,Amount\n2026-11-05,Trader Joes,-35.20\n2026-11-06,Employer Payroll,2000.00').buffer;
    const stagedCsv = await session.inspectImportFile(csvBuffer, { fileName: 'bank.csv', fileSize: csvBuffer.byteLength });
    assert.equal(stagedCsv.status, 'ready');
    assert.equal(stagedCsv.kind, 'csv');
    assert.equal(stagedCsv.fileName, 'bank.csv');
    assert.equal(stagedCsv.preview.newRows, 2);
    const csvRes = await session.commitImport('csv');
    assert.equal(csvRes.status, 'committed');
    assert.equal(csvRes.applied, 2);
    assert.equal(session.getImportStep().step, 'select');
    assert.equal(session.summary.spending, 3520);
    const csvHistory = (await session.loadDataPanelState()).historyItems;
    assert.ok(csvHistory.some((item) => item.sourceLabel === 'CSV import' && item.timestampMs > 0));

    const csvOut = await session.exportFile({ kind: 'csv', format: 'csv' });
    assert.match(csvOut.filename, /\.csv$/);
    assert.match(csvOut.notice, /^CSV exported/);
    const csvOutText = new TextDecoder().decode(csvOut.bytes);
    assert.match(csvOutText, /Trader Joes/);
    assert.match(csvOutText, /-?35\.20/);

    const csvZipEnc = await session.exportFile({ kind: 'csv', format: 'zip-encrypted', password: 'strong-passphrase-123' });
    assert.match(csvZipEnc.filename, /\.zip$/);
    assert.match(csvZipEnc.notice, /^Encrypted CSV \.zip downloaded/);
    const lockedCsv = await session.inspectImportFile(csvZipEnc.bytes.buffer.slice(0), { fileName: csvZipEnc.filename });
    assert.equal(lockedCsv.status, 'locked');
    assert.equal(session.getImportStep().step, 'unlock');
    assert.match(session.getImportStep().lockMessage, /\.zip archive is encrypted/);
    const unlockedCsv = await session.unlockImport('strong-passphrase-123');
    assert.equal(unlockedCsv.status, 'ready');
    assert.equal(unlockedCsv.kind, 'csv');
    assert.equal(unlockedCsv.preview.alreadyImported, 2);
    await session.resetImport();
    assert.equal(session.getImportStep().step, 'select');

    // Partial failure keeps import ready AND refreshes preview counts for retry
    const partialCsv = 'Date,Description,Amount\n2026-11-07,Cafe,-5.00\n2026-11-08,Bakery,-7.00\n';
    const stagedPartial = await session.inspectImportFile(new TextEncoder().encode(partialCsv).buffer);
    assert.equal(stagedPartial.preview.newRows, 2);
    const beforePartialChanges = dataChanges;
    importCsvFailPartial = true;
    await assert.rejects(() => session.commitImport('csv'), (err) => err.partialImport?.applied === 1);
    importCsvFailPartial = false;
    const retryStep = session.getImportStep();
    assert.equal(retryStep.step, 'review');
    assert.equal(retryStep.stats[2].value, '1'); // updated New transactions
    assert.equal(retryStep.stats[3].value, '1'); // updated Already on device
    assert.equal(dataChanges, beforePartialChanges + 1);
    await session.resetImport();

    const exportedPack = await session.exportFile({ kind: 'backup', format: 'pledger', password: 'strong-passphrase-123' });
    assert.match(exportedPack.filename, /\.pledger$/);
    assert.match(exportedPack.notice, /^High-security backup downloaded/);

    const peerDb = createTestEngine({ withChat: true, initialize: false });
    const peerSession = new WorkspaceSession({
      database: createInProcessDatabase(peerDb.engine),
      readLegacyStorage: () => ({ sample: [], personal: [], mode: 'personal' }),
      now: () => new Date(2026, 10, 20, 12),
    });
    await peerSession.start();
    const lockedPeer = await peerSession.inspectImportFile(exportedPack.bytes.buffer.slice(0));
    assert.equal(lockedPeer.status, 'locked');
    assert.equal(lockedPeer.container, 'pledger');
    await assert.rejects(() => peerSession.unlockImport('wrong-passphrase'), /Wrong passphrase/);
    assert.equal(peerSession.getImportStep().step, 'unlock');
    const staged = await peerSession.unlockImport('strong-passphrase-123');
    assert.equal(staged.preview.newOps, 2);
    const merged = await peerSession.commitImport('merge');
    assert.equal(merged.status, 'committed');
    assert.equal(merged.applied, 2);
    assert.equal(peerSession.getImportStep().step, 'select');
    assert.equal(peerSession.summary.income, 200000);

    await peerSession.inspectImportFile(exportedPack.bytes.buffer.slice(0), { passphrase: 'strong-passphrase-123' });
    const separateRes = await peerSession.commitImport('separate');
    assert.equal(separateRes.status, 'committed');
    assert.equal(separateRes.mode, 'separate');
    assert.match(separateRes.recoveredId, /^recovery:/);
    const peerPanel = await peerSession.loadDataPanelState();
    assert.equal(peerPanel.canReturnToLocal, true);
    assert.equal(peerPanel.otherLedgers.some((l) => l.id === separateRes.recoveredId && l.canDelete && !l.canOpen), true);

    await peerSession.useLocalLedger();
    assert.equal(peerSession.activeId, 'personal');
    peerDb.sqlite.close();

    const check = await session.checkIntegrity();
    assert.equal(check.ok, true);
    assert.ok(notices.some((n) => n.includes('Database integrity OK')));
  } finally {
    sqlite.close();
  }
});

test('WorkspaceSession prevents selectMode period race, auto-switches to personal on sample import, and exports/deletes recovered ledgers', async () => {
  const { engine, sqlite } = createTestEngine({ withChat: true, initialize: false });
  const baseAdapter = createInProcessDatabase(engine);
  let releaseSetMode;
  const setModeGate = new Promise((resolve) => { releaseSetMode = resolve; });
  let blockSetMode = false;
  const database = {
    async call(method, args = [], options = {}) {
      if (method === 'setMode' && blockSetMode) {
        await setModeGate;
      }
      return baseAdapter.call(method, args, options);
    },
  };

  const session = new WorkspaceSession({
    database,
    readLegacyStorage: () => ({ personal: [], mode: 'sample' }),
    now: () => new Date(2026, 11, 13, 12), // 2026-12-13
  });

  try {
    await session.start();
    assert.equal(session.mode, 'sample');
    assert.equal(session.period, '2026-11');

    // Importing a CSV while still on sample targets 'personal', leaves sample untouched, and switches to 'personal'
    const csvBytes = new TextEncoder().encode('Date,Description,Amount\n2026-10-08,Market,-24.50\n');
    const sampleStage = await session.inspectImportFile(csvBytes.buffer);
    assert.equal(sampleStage.switchesFromSample, true);
    assert.equal(sampleStage.preview.targetId, 'personal');
    await session.commitImport('csv');
    assert.equal(session.mode, 'personal');
    assert.equal(session.activeId, 'personal');
    assert.equal(session.period, '2026-10');
    assert.equal(session.summary.spending, 2450);

    // Switch back to sample, then start switching to personal while DB call is pending:
    // period resets immediately to 2026-12, switching=true, and concurrent view/period/filter/row calls never deadlock switching.
    await session.selectMode('sample');
    assert.equal(session.period, '2026-11');
    blockSetMode = true;
    const switchPromise = session.selectMode('personal');
    assert.equal(session.switching, true);
    assert.equal(session.interactive, false);
    assert.equal(session.mode, 'personal');
    assert.equal(session.period, '2026-12');
    assert.equal(await session.getTransaction('sample-entry'), null);
    await session.setPeriod('2026-09');
    await session.setTypeFilter('expense');
    await session.setView('transactions');
    assert.equal(session.period, '2026-12');
    assert.equal(session.typeFilter, 'all');
    releaseSetMode();
    await switchPromise;
    blockSetMode = false;
    assert.equal(session.switching, false);
    assert.equal(session.interactive, true);
    assert.equal(session.view, 'transactions');
    assert.equal(session.period, '2026-12');
    assert.equal(engine.bootState().mode, 'personal');
    await session.setView('overview');

    // Export default .zip backup & AES-256 encrypted .zip CSV
    const zipBackup = await session.exportFile({ kind: 'backup' });
    assert.match(zipBackup.filename, /\.zip$/);
    assert.equal(zipBackup.format, 'zip');
    const encCsvZip = await session.exportFile({ kind: 'csv', format: 'zip-encrypted', password: 'strong-passphrase-12' });
    assert.match(encCsvZip.filename, /\.zip$/);
    assert.equal(encCsvZip.format, 'zip-encrypted');

    // Stage .zip backup as separate ledger without a redundant selectPersonal DB write, and verify delete closes open matchesView
    const selectCallsBefore = [];
    const origCall = database.call;
    database.call = (method, args, opts) => {
      if (method === 'selectPersonal') selectCallsBefore.push(args);
      return origCall(method, args, opts);
    };
    await session.inspectImportFile(zipBackup.bytes.buffer.slice(0));
    const { recoveredId } = await session.commitImport('separate');
    database.call = origCall;
    assert.equal(selectCallsBefore.length, 0);
    assert.equal(engine.bootState().mode, 'personal');
    assert.match(recoveredId, /^recovery:/);

    const recAnswer = await session.askQuestion('How much did I spend all time?');
    await session.openAnswerMatches(recAnswer);
    assert.ok(session.matchesView !== null);
    let matchesClosedEvents = 0;
    session.addEventListener('matches-change', () => { matchesClosedEvents += 1; });
    await session.deleteRecoveredLedger(recoveredId);
    assert.equal(session.activeId, 'personal');
    assert.equal(session.matchesView, null);
    assert.ok(matchesClosedEvents >= 1);

    // 1) Separate import of historical backup (2025-10) while now is 2026-12 selects 2025-10 automatically
    const histDb = createTestEngine({ withChat: true, initialize: false });
    let histBytes;
    try {
      histDb.engine.initialize({ sample: [], personal: [], mode: 'personal' });
      histDb.engine.save('personal', {
        id: 'hist-1', date: '2025-10-15', description: 'Historical rent', category: 'Housing', type: 'expense', amountCents: 120000,
      });
      histBytes = new TextEncoder().encode(JSON.stringify(histDb.engine.exportBackup('personal')));
    } finally {
      histDb.sqlite.close();
    }
    await session.inspectImportFile(histBytes.buffer);
    const { recoveredId: histRecoveredId } = await session.commitImport('separate');
    assert.equal(session.period, '2025-10');
    assert.equal(session.transactionsPage.rows.length, 1);
    assert.equal(session.summary.spending, 120000);
    assert.equal(session.personalLedgerName, 'Recovered ledger');

    // 2) Deleting the active recovered ledger while viewing Sample resets personalLedgerName from engine response
    await session.selectMode('sample');
    assert.equal(session.personalLedgerName, 'Recovered ledger');
    await session.deleteRecoveredLedger(histRecoveredId);
    assert.equal(session.personalId, 'personal');
    assert.equal(session.personalLedgerName, 'My ledger');

    // 3) Failing selectPersonal rolls back mode, personalId, period, and activeId
    const modeBeforeFail = session.mode;
    const personalBeforeFail = session.personalId;
    const periodBeforeFail = session.period;
    await assert.rejects(() => session.selectPersonal('recovery:missing'), /Ledger not found/);
    assert.equal(session.mode, modeBeforeFail);
    assert.equal(session.personalId, personalBeforeFail);
    assert.equal(session.period, periodBeforeFail);
    assert.equal(session.activeId, modeBeforeFail === 'sample' ? 'sample' : personalBeforeFail);
  } finally {
    sqlite.close();
  }
});

test('WorkspaceSession preserves pageIndex if loading next page fails', async () => {
  const { engine, sqlite } = createTestEngine({ withChat: true, initialize: false });
  const baseAdapter = createInProcessDatabase(engine);
  let failNextPage = false;
  const database = {
    async call(method, args = [], options = {}) {
      if (method === 'listTransactionsPage' && failNextPage) {
        throw new Error('Transient page read error');
      }
      return baseAdapter.call(method, args, options);
    },
  };
  const session = new WorkspaceSession({
    database,
    readLegacyStorage: () => ({ sample: [], personal: [], mode: 'personal' }),
    now: () => new Date(2026, 10, 20, 12),
    pageSize: 1,
  });
  try {
    await session.start();
    await session.saveTransaction({ id: 'p1', date: '2026-11-10', description: 'A', category: 'Bills', type: 'expense', amountCents: 100 });
    await session.saveTransaction({ id: 'p2', date: '2026-11-11', description: 'B', category: 'Bills', type: 'expense', amountCents: 200 });
    await session.setView('transactions');
    assert.equal(session.transactionsPage.pageIndex, 0);
    failNextPage = true;
    await assert.rejects(() => session.goToPage('next'), /Transient page read error/);
    failNextPage = false;
    await session.goToPage('next');
    assert.equal(session.transactionsPage.pageIndex, 1);
  } finally {
    sqlite.close();
  }
});

test('WorkspaceSession owns protocol-aligned transaction draft validation, uniform import step models, and non-destructive legacy storage reading', async () => {
  const { engine, sqlite } = createTestEngine({ withChat: true, initialize: false });
  const session = new WorkspaceSession({
    database: createInProcessDatabase(engine),
    readLegacyStorage: () => ({ sample: [], personal: [], mode: 'personal' }),
    now: () => new Date(2026, 10, 20, 12), // 2026-11-20
    uuid: () => 'draft-uuid-1',
  });

  try {
    await session.start();

    // 1) New transaction draft defaults (uses today when period matches current month, else <period>-01)
    const todayDraft = session.createTransactionDraft();
    assert.equal(todayDraft.isEdit, false);
    assert.equal(todayDraft.canDelete, false);
    assert.equal(todayDraft.title, 'Add transaction');
    assert.equal(todayDraft.ledgerName, 'My ledger');
    assert.equal(todayDraft.date, '2026-11-20');
    assert.equal(todayDraft.type, 'expense');
    assert.equal(todayDraft.category, 'Housing');
    assert.equal(todayDraft.amount, '');

    session.period = '2026-09';
    assert.equal(session.createTransactionDraft().date, '2026-09-01');
    session.period = '2026-11';

    // 2) Protocol-aligned draft validation catches blank fields, bad decimals, >80 chars, and mismatched type/category
    assert.throws(() => session.validateTransactionDraft({
      date: '2026-11-20', description: '   ', type: 'expense', category: 'Bills', amount: '10.00',
    }), /Enter a description/);
    assert.throws(() => session.validateTransactionDraft({
      date: '2026-11-20', description: 'Coffee', type: 'expense', category: 'Bills', amount: '10.123',
    }), /positive amount/);
    assert.throws(() => session.validateTransactionDraft({
      date: '2026-02-29', description: 'Leap error', type: 'expense', category: 'Bills', amount: '10.00',
    }), /valid date/);
    assert.throws(() => session.validateTransactionDraft({
      date: '2026-11-20', description: 'x'.repeat(81), type: 'expense', category: 'Bills', amount: '10.00',
    }), /1–80 characters/);
    assert.throws(() => session.validateTransactionDraft({
      date: '2026-11-20', description: 'Mismatch', type: 'income', category: 'Food & drink', amount: '10.00',
    }), /Category must match/);

    // 3) Saving via draft persists exact cents and edit draft preserves baseline + formatted amount
    const created = await session.saveTransactionDraft({
      date: '2026-11-20', description: '  Groceries  ', type: 'expense', category: 'Food & drink', amount: '42.5',
    });
    assert.equal(created.id, 'draft-uuid-1');
    assert.equal(created.description, 'Groceries');
    assert.equal(created.amountCents, 4250);

    const editDraft = session.createTransactionDraft(created);
    assert.equal(editDraft.isEdit, true);
    assert.equal(editDraft.canDelete, true);
    assert.equal(editDraft.title, 'Edit transaction');
    assert.equal(editDraft.amount, '42.50');
    assert.deepEqual(editDraft.baseline, created);

    await session.saveTransactionDraft({ ...editDraft, amount: '55.00' });
    assert.equal(session.summary.spending, 5500);

    // 4) Uniform import step view-models (select -> review CSV/backup, warnings, notes, gating, progress)
    assert.equal(session.getImportStep().step, 'select');
    assert.equal(session.formatImportProgress({ phase: 'starting' }), 'Importing CSV…');
    assert.equal(session.formatImportProgress({ phase: 'reading' }), 'Reading CSV…');
    assert.equal(session.formatImportProgress({ phase: 'importing', done: 1200, total: 5000 }), 'Importing CSV… 1,200 of 5,000');

    // Sample-mode CSV preview includes switch warning, progress tracking flag, & enabled primary action
    await session.selectMode('sample');
    const csvBuf = new TextEncoder().encode('Date,Description,Amount\n2026-11-10,Bakery,-8.50\nbad-date,Skip,-1.00\n').buffer;
    await session.inspectImportFile(csvBuf, { fileName: 'nov.csv', fileSize: csvBuf.byteLength });
    const csvModel = session.getImportStep();
    assert.equal(csvModel.step, 'review');
    assert.equal(csvModel.title, 'Review CSV import');
    assert.equal(csvModel.stats[1].detail, '1 invalid rows skipped');
    assert.equal(csvModel.warnings.length, 1);
    assert.match(csvModel.warnings[0], /Sample ledger stays untouched/);
    assert.equal(csvModel.actions.primary.label, 'Import into My ledger');
    assert.equal(csvModel.actions.primary.disabled, false);
    assert.equal(csvModel.actions.primary.tracksProgress, true);
    assert.equal(csvModel.actions.primary.initialProgressText, 'Importing CSV…');

    // Re-importing same CSV after commit disables primary button and adds empty note
    await session.commitImport('csv');
    const csvBuf2 = new TextEncoder().encode('Date,Description,Amount\n2026-11-10,Bakery,-8.50\n').buffer;
    await session.inspectImportFile(csvBuf2, { fileName: 'nov.csv', fileSize: csvBuf2.byteLength });
    const dupCsvModel = session.getImportStep();
    assert.equal(dupCsvModel.actions.primary.disabled, true);
    assert.match(dupCsvModel.notes[0], /No new CSV transactions/);
    await session.resetImport();

    // Backup preview: unrelated history warning, already-up-to-date note, and mergeError hiding merge button
    const otherDb = createTestEngine({ withChat: true });
    otherDb.engine.save('personal', {
      id: 'ext-1', date: '2026-11-12', description: 'Other PC', type: 'expense', category: 'Bills', amountCents: 1900,
    });
    const otherBytes = new TextEncoder().encode(JSON.stringify(otherDb.engine.exportBackup('personal')));
    const sampleBytes = new TextEncoder().encode(JSON.stringify(otherDb.engine.exportBackup('sample')));
    otherDb.close();

    await session.inspectImportFile(otherBytes.buffer.slice(0), { fileName: 'other.json' });
    const unrelatedModel = session.getImportStep();
    assert.equal(unrelatedModel.title, 'Review backup');
    assert.ok(unrelatedModel.warnings.some((w) => /No shared edit history/.test(w)));
    assert.equal(unrelatedModel.actions.primary.disabled, false);
    assert.equal(unrelatedModel.actions.primary.tracksProgress, false);
    assert.equal(unrelatedModel.actions.secondary.label, 'Open as separate ledger');
    await session.commitImport('merge');

    // Re-staging the merged backup marks it already up to date and disables merge
    await session.inspectImportFile(otherBytes.buffer.slice(0), { fileName: 'other.json' });
    const upToDateModel = session.getImportStep();
    assert.equal(upToDateModel.actions.primary.disabled, true);
    assert.match(upToDateModel.notes[0], /Already up to date/);
    await session.resetImport();

    // Sample backup cannot merge into personal -> warning shown, primary merge omitted, separate open allowed
    await session.inspectImportFile(sampleBytes.buffer, { fileName: 'sample.json' });
    const mergeErrModel = session.getImportStep();
    assert.ok(mergeErrModel.warnings.some((w) => /Sample ledger data cannot be merged/.test(w)));
    assert.equal(mergeErrModel.actions.primary, null);
    assert.equal(mergeErrModel.actions.secondary.mode, 'separate');
    await session.resetImport();

    // 5) readLegacyBrowserData from web/app.js reads non-destructively without requiring a browser DOM
    const map = new Map([
      ['pocket-ledger:mode', JSON.stringify('personal')],
      ['pocket-ledger:entries:personal', JSON.stringify([{ id: 'l1' }])],
      ['pocket-ledger:entries:sample', JSON.stringify([{ id: 's1' }])],
    ]);
    let removed = false;
    const mockStorage = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      removeItem: () => { removed = true; },
    };
    const legacy = readLegacyBrowserData(mockStorage);
    assert.deepEqual(legacy, { mode: 'personal', sampleV2: null, legacySample: [{ id: 's1' }], personal: [{ id: 'l1' }] });
    assert.equal(removed, false);

    assert.throws(() => readLegacyBrowserData({
      getItem: (k) => (k === 'pocket-ledger:entries:personal' ? '{"not":"array"}' : null),
    }), /damaged/);
  } finally {
    sqlite.close();
  }
});

test('WorkspaceSession gates cold-boot navigation before start() completes without firing premature RPCs', async () => {
  const { engine, close } = createTestEngine({ withChat: true, initialize: false });
  const baseDb = createInProcessDatabase(engine);
  let releaseBoot;
  const bootGate = new Promise((resolve) => { releaseBoot = resolve; });
  const rpcLog = [];
  const database = {
    async call(method, args = [], options = {}) {
      rpcLog.push(method);
      if (method === 'bootState') await bootGate;
      return baseDb.call(method, args, options);
    },
  };
  const session = new WorkspaceSession({
    database,
    readLegacyStorage: () => ({ sample: [], personal: [], mode: 'personal' }),
    now: () => new Date(2026, 10, 20, 12),
  });
  try {
    const starting = session.start({ initialView: 'overview' });
    assert.equal(session.ready, false);
    assert.equal(session.interactive, false);

    // Cold-boot hashchange / view / period / filter / row actions never issue premature DB RPCs
    await session.setView('transactions');
    await session.setPeriod('2026-09');
    await session.setTypeFilter('expense');
    assert.equal(await session.getTransaction('missing'), null);
    assert.deepEqual(rpcLog, ['bootState']);

    releaseBoot();
    await starting;
    assert.equal(session.ready, true);
    assert.equal(session.interactive, true);
    assert.equal(session.view, 'transactions');
  } finally {
    close();
  }
});
