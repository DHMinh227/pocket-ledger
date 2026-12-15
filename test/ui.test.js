import assert from 'node:assert/strict';
import test from 'node:test';
import { mountApp } from '../web/app.js';
import { createInProcessDatabase } from '../web/db/rpc.js';
import { WorkspaceSession } from '../web/session.js';
import { createButton, createDialogController, el } from '../web/ui/dom.js';
import { setupDataPanel } from '../web/ui/data-panel.js';
import { createPackDialog } from '../web/ui/pack-dialog.js';
import { createTestEngine } from './helpers/sqlite.js';

function createFakeDom() {
  class FakeClassList {
    constructor(owner) { this.owner = owner; this.set = new Set(); }
    add(...names) { for (const n of names) this.set.add(n); this.owner.className = [...this.set].join(' '); }
    toggle(name, force) {
      const next = force === undefined ? !this.set.has(name) : Boolean(force);
      if (next) this.set.add(name);
      else this.set.delete(name);
      this.owner.className = [...this.set].join(' ');
      return next;
    }
    contains(name) { return this.set.has(name); }
  }

  class FakeElement extends EventTarget {
    constructor(tag) {
      super();
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.style = {};
      this.classList = new FakeClassList(this);
      this.className = '';
      this.textContent = '';
      this.value = '';
      this.type = '';
      this.name = '';
      this.id = '';
      this.htmlFor = '';
      this.href = '';
      this.download = '';
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.required = false;
      this.open = false;
      this.returnValue = '';
      this.focused = false;
      this.files = [];
      this.parentNode = null;
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.tBodies = [];
      this.elements = {};
    }

    get childElementCount() { return this.children.length; }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === body) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); }
    focus() { this.focused = true; }
    reset() {
      for (const field of Object.values(this.elements)) {
        if (field && 'value' in field) field.value = '';
      }
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent(new Event('click', { bubbles: true }));
    }
    showModal() { this.open = true; }
    close() {
      if (!this.open) return;
      this.open = false;
      this.dispatchEvent(new Event('close'));
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      if (Array.isArray(this.parentNode.tBodies)) {
        this.parentNode.tBodies = this.parentNode.tBodies.filter((b) => b !== this);
      }
      this.parentNode = null;
    }
    createTBody() {
      const tbody = new FakeElement('tbody');
      this.append(tbody);
      this.tBodies.push(tbody);
      return tbody;
    }
    insertRow() {
      const tr = new FakeElement('tr');
      this.append(tr);
      return tr;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n.tagName === '#FRAGMENT') {
          this.append(...n.children);
          n.children = [];
          continue;
        }
        n.parentNode = this;
        this.children.push(n);
      }
    }
    replaceChildren(...nodes) {
      for (const old of this.children) old.parentNode = null;
      this.children = [];
      this.append(...nodes);
    }
    findAll(pred, out = []) {
      for (const child of this.children) {
        if (pred(child)) out.push(child);
        child.findAll(pred, out);
      }
      return out;
    }
    matchesSelector(selector) {
      if (selector === '[type="submit"]') return this.type === 'submit';
      if (selector === '[value="personal"]') return this.value === 'personal';
      if (selector === '[data-entry-id]') return 'entryId' in this.dataset;
      if (selector === '[data-question]') return 'question' in this.dataset;
      if (selector === '[data-icon]') return 'icon' in this.dataset;
      if (selector === '[data-view]') return 'view' in this.dataset;
      return false;
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matchesSelector?.(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector(selector) {
      return this.findAll((n) => n.matchesSelector(selector))[0] ?? null;
    }
    querySelectorAll(selector) {
      if (selector.includes('input[type="password"]')) {
        return this.findAll((n) => n.tagName === 'INPUT' && (n.type === 'password' || n.type === 'text'));
      }
      return this.findAll((n) => n.matchesSelector(selector));
    }
  }

  class FakeOption extends FakeElement {
    constructor(text = '', value = '') {
      super('option');
      this.textContent = text;
      this.value = value;
    }
  }

  const body = new FakeElement('body');
  const byId = new Map();
  const doc = {
    body,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createDocumentFragment: () => new FakeElement('#fragment'),
    registerId(id, node) {
      node.id = id;
      byId.set(id, node);
      if (!node.parentNode) body.append(node);
      return node;
    },
    getElementById: (id) => byId.get(id) ?? body.findAll((n) => n.id === id)[0] ?? null,
    querySelectorAll: (selector) => body.querySelectorAll(selector),
  };
  const win = {
    Option: FakeOption,
    location: { hash: '', reload() {} },
    navigator: { storage: { persisted: async () => false, persist: async () => true } },
    confirm: () => true,
    setTimeout: () => 1,
    clearTimeout: () => {},
    addEventListener() {},
  };
  return { doc, win, FakeElement };
}

function buildAppFixture(doc) {
  const reg = (id, tag = 'div', props = {}) => {
    const node = doc.createElement(tag);
    Object.assign(node, props);
    return doc.registerId(id, node);
  };

  const ids = [
    ['page-title', 'h1'], ['page-description', 'p'], ['metrics', 'section'], ['breakdown', 'section'],
    ['view-all', 'a'], ['filter-wrap', 'label'], ['transactions-heading', 'h2'],
    ['period', 'select'], ['transaction-type', 'select'], ['add-transaction', 'button'],
    ['data-backups', 'button', { disabled: true }], ['startup-status', 'div'], ['notice', 'div', { hidden: true }],
    ['ledger-status', 'strong'], ['ledger-count', 'small'], ['offline-status', 'span'],
    ['breakdown-empty', 'p'], ['breakdown-content', 'div'], ['income-total', 'p'], ['spending-total', 'p'],
    ['savings-total', 'p'], ['income-note', 'span'], ['spending-note', 'span'], ['chart-total', 'strong'],
    ['legend', 'ul'], ['donut', 'div'], ['transactions-description', 'p'], ['transactions-empty', 'p'],
    ['transaction-rows', 'tbody'], ['transactions-pagination', 'div'], ['transactions-page-info', 'span'],
    ['transactions-prev', 'button'], ['transactions-next', 'button'], ['chat-log', 'div'],
    ['chat-examples', 'div'], ['chat-note', 'p'], ['question', 'input'], ['matches-dialog', 'dialog'],
    ['matches-table', 'table'], ['matches-count', 'p'], ['transaction-dialog', 'dialog'],
    ['transaction-error', 'p', { hidden: true }], ['close-dialog', 'button'], ['delete-transaction', 'button'],
    ['cancel-dialog', 'button'], ['dialog-title', 'h2'], ['dialog-ledger', 'p'],
  ];
  for (const [id, tag, props] of ids) reg(id, tag, props);

  const modeSelect = reg('ledger-mode', 'select');
  const personalOpt = doc.createElement('option');
  personalOpt.value = 'personal';
  personalOpt.textContent = 'My ledger';
  modeSelect.append(personalOpt);

  const chatForm = reg('chat-form', 'form');
  const chatSubmit = doc.createElement('button');
  chatSubmit.type = 'submit';
  chatForm.append(chatSubmit);

  const txForm = reg('transaction-form', 'form');
  const txSubmit = doc.createElement('button');
  txSubmit.type = 'submit';
  txForm.append(txSubmit);
  for (const name of ['type', 'amount', 'description', 'category', 'date']) {
    const field = doc.createElement(name === 'type' || name === 'category' ? 'select' : 'input');
    field.name = name;
    txForm.elements[name] = field;
    txForm.append(field);
  }
}

async function waitForCondition(predicate, label, maxTurns = 500) {
  for (let i = 0; i < maxTurns; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for condition: ${label}`);
}

test('createDialogController owns guarded close, cancel locking, re-entrancy protection, connection-aware restore, and error reporting', async () => {
  const { doc } = createFakeDom();
  const dialog = el('dialog', '', null, doc);
  const alertEl = el('p', 'form-error', '', doc);
  alertEl.hidden = true;
  const closeButton = createButton('Close', { doc });
  const primary = createButton('Save', { doc });
  const alreadyDisabled = createButton('Merge', { doc });
  alreadyDisabled.disabled = true;
  dialog.append(alertEl, closeButton, primary, alreadyDisabled);
  doc.body.append(dialog);

  let closeCount = 0;
  let runCount = 0;
  const ctrl = createDialogController(dialog, {
    alertEl,
    closeButton,
    onClose: () => { closeCount += 1; },
  });

  dialog.showModal();
  dialog.returnValue = 'stale';

  let release;
  const gate = new Promise((r) => { release = r; });
  const pending = ctrl.runBusy([primary, alreadyDisabled], async () => {
    runCount += 1;
    await gate;
    throw new Error('Disk write failed');
  }, { button: primary, busyText: 'Saving…', restoreText: 'Save' });

  // Re-entrant locked invocation is ignored without running twice or corrupting disabled states
  await ctrl.runBusy([primary, alreadyDisabled], async () => { runCount += 1; }, { button: primary, busyText: 'Duplicate…', restoreText: 'Save' });
  assert.equal(runCount, 1);

  // While busy: controls disabled, closedby="none", cancel prevented, closeButton ignored
  assert.equal(ctrl.isBusy(), true);
  assert.equal(dialog.getAttribute('closedby'), 'none');
  assert.equal(closeButton.disabled, true);
  assert.equal(primary.disabled, true);
  assert.equal(primary.textContent, 'Saving…');

  const cancelEvent = new Event('cancel', { cancelable: true });
  dialog.dispatchEvent(cancelEvent);
  assert.equal(cancelEvent.defaultPrevented, true);

  closeButton.disabled = false; // even if invoked programmatically while busy
  closeButton.click();
  assert.equal(dialog.open, true);

  release();
  await pending;

  // After failure: error visible, busy cleared, primary re-enabled, alreadyDisabled stays disabled
  assert.equal(ctrl.isBusy(), false);
  assert.equal(dialog.getAttribute('closedby'), null);
  assert.equal(alertEl.hidden, false);
  assert.equal(alertEl.textContent, 'Disk write failed');
  assert.equal(primary.disabled, false);
  assert.equal(primary.textContent, 'Save');
  assert.equal(alreadyDisabled.disabled, true);

  // Detached button during step transition does not get overwritten by restoreText()
  let restoreCalled = false;
  await ctrl.runBusy([primary], async () => {
    primary.remove();
  }, { button: primary, busyText: 'Reading…', restoreText: () => { restoreCalled = true; return undefined; } });
  assert.equal(restoreCalled, false);
  assert.equal(primary.textContent, 'Reading…');

  // Clicking closeButton when idle closes dialog, resets returnValue, error, and invokes onClose
  closeButton.click();
  assert.equal(dialog.open, false);
  assert.equal(dialog.returnValue, '');
  assert.equal(alertEl.hidden, true);
  assert.equal(closeCount, 1);
});

test('createPackDialog and setupDataPanel run deterministically over injected DOM adapter and refresh partial-retry preview counts', async () => {
  const { engine, db, close } = createTestEngine({ withChat: true, initialize: false });
  const baseDb = createInProcessDatabase(engine);
  const database = {
    call(method, args = [], options = {}) {
      if (method === 'commitImport' && args[1]?.mode === 'csv') {
        return baseDb.call(method, [args[0], { ...args[1], batchSize: 1 }], options);
      }
      return baseDb.call(method, args, options);
    },
  };
  const session = new WorkspaceSession({
    database,
    readLegacyStorage: () => ({ sample: [], personal: [], mode: 'personal' }),
    now: () => new Date(2026, 10, 20, 12),
  });
  const { doc, win } = createFakeDom();
  const dataTrigger = el('button', '', 'Data & backups', doc);

  const downloads = [];
  const notices = [];
  try {
    await session.start();
    await session.saveTransaction({
      id: 'ui-tx-1', date: '2026-11-10', description: 'Coffee', category: 'Food & drink', type: 'expense', amountCents: 450,
    });
    await session.database.call('checkpoint', ['personal', true]);

    const panel = setupDataPanel({
      session,
      showNotice: (msg) => notices.push(msg),
      doc,
      win,
      trigger: dataTrigger,
      download: (bytes, filename, mimeType) => downloads.push({ bytes, filename, mimeType }),
    });

    // Explicit trigger opens data panel without relying on global DOM IDs
    await panel.open();
    assert.equal(panel.dialog.open, true);
    const cpButton = panel.dialog.findAll((n) => n.tagName === 'BUTTON' && n.textContent.startsWith('Download checkpoint'))[0];
    assert.ok(cpButton);
    cpButton.click();
    await waitForCondition(() => downloads.length === 1, 'checkpoint download');
    assert.match(downloads[0].filename, /checkpoint-.*\.json\.gz$/);

    // Export default .zip via packDialog
    const pack = createPackDialog({
      session,
      download: (bytes, filename, mimeType) => downloads.push({ bytes, filename, mimeType }),
      showNotice: (msg) => notices.push(msg),
      doc,
    });
    pack.openExport();
    assert.equal(pack.dialog.open, true);
    pack.dialog.children[0].dispatchEvent(new Event('submit', { cancelable: true }));
    await waitForCondition(() => !pack.dialog.open && downloads.length === 2, 'zip backup export');
    assert.match(downloads[1].filename, /\.zip$/);
    assert.ok(notices.some((n) => /Backup \.zip downloaded/.test(n)));

    // Import exported .zip back -> Merge stays disabled with up-to-date note
    pack.openImport();
    const fileInput = pack.dialog.findAll((n) => n.tagName === 'INPUT' && n.type === 'file')[0];
    fileInput.files = [{
      name: downloads[1].filename,
      size: downloads[1].bytes.byteLength,
      arrayBuffer: async () => downloads[1].bytes.buffer.slice(0),
    }];
    fileInput.dispatchEvent(new Event('change'));
    await waitForCondition(
      () => pack.dialog.findAll((n) => n.tagName === 'BUTTON' && n.textContent.startsWith('Merge into')).length === 1,
      'backup preview rendered',
    );
    const mergeBtn = pack.dialog.findAll((n) => n.tagName === 'BUTTON' && n.textContent.startsWith('Merge into'))[0];
    assert.equal(mergeBtn.disabled, true);
    assert.ok(pack.dialog.findAll((n) => n.textContent.includes('Already up to date')).length > 0);
    pack.dialog.close();

    // Partial CSV import failure refreshes preview stats in packDialog while showing error alert, then retries cleanly
    pack.openImport();
    const csvInput = pack.dialog.findAll((n) => n.tagName === 'INPUT' && n.type === 'file')[0];
    const csvBytes = new TextEncoder().encode('Date,Description,Amount\n2026-11-11,Tea,-3.00\n2026-11-12,Lunch,-12.00\n');
    csvInput.files = [{
      name: 'partial.csv',
      size: csvBytes.byteLength,
      arrayBuffer: async () => csvBytes.buffer.slice(0),
    }];
    csvInput.dispatchEvent(new Event('change'));
    await waitForCondition(
      () => pack.dialog.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Import into My ledger').length === 1,
      'csv preview rendered',
    );
    const initialStats = pack.dialog.findAll((n) => n.className === 'pack-stat-value').map((n) => n.textContent);
    assert.equal(initialStats[2], '2'); // 2 new
    assert.equal(initialStats[3], '0'); // 0 already on device

    // Trigger mid-batch failure after 1st CSV row commits (existing tx-1 is op #1, Tea is op #2, Lunch fails as op #3)
    db.exec("CREATE TRIGGER fail_ui_csv BEFORE INSERT ON operations WHEN (SELECT COUNT(*) FROM operations WHERE ledger_id='personal') >= 2 BEGIN SELECT RAISE(ABORT,'storage limit'); END;");
    const importBtn = pack.dialog.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Import into My ledger')[0];
    importBtn.click();
    await waitForCondition(
      () => pack.dialog.findAll((n) => n.getAttribute('role') === 'alert' && !n.hidden).length === 1,
      'partial error alert visible',
    );
    assert.equal(pack.dialog.open, true);
    const alertNode = pack.dialog.findAll((n) => n.getAttribute('role') === 'alert')[0];
    assert.match(alertNode.textContent, /storage limit.*1 of 2/);
    const refreshedStats = pack.dialog.findAll((n) => n.className === 'pack-stat-value').map((n) => n.textContent);
    assert.equal(refreshedStats[2], '1'); // live updated remaining count!
    assert.equal(refreshedStats[3], '1'); // live updated already-imported count!

    // Drop trigger and click the refreshed retry button -> imports remaining 1 row and closes dialog
    db.exec('DROP TRIGGER fail_ui_csv;');
    const retryBtn = pack.dialog.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Import into My ledger')[0];
    assert.equal(retryBtn.disabled, false);
    retryBtn.click();
    await waitForCondition(() => !pack.dialog.open, 'retry commit closes dialog');
    assert.equal(session.summary.spending, 450 + 300 + 1200);
  } finally {
    close();
  }
});

test('mountApp boots over injected Node DOM + database adapters, guards row-click errors, and manages matchesDialog via createDialogController', async () => {
  const { engine, close } = createTestEngine({ withChat: true, initialize: false });
  const baseDb = createInProcessDatabase(engine);
  let failGetTransaction = false;
  const database = {
    call(method, args = [], options = {}) {
      if (method === 'getTransaction' && failGetTransaction) {
        return Promise.reject(new Error('Transaction lookup failed'));
      }
      return baseDb.call(method, args, options);
    },
  };

  const { doc, win } = createFakeDom();
  buildAppFixture(doc);
  const downloads = [];

  try {
    const mounted = mountApp({
      doc,
      win,
      database,
      readLegacyStorage: () => ({ sample: [], personal: [], mode: 'personal' }),
      download: (bytes, name, type) => downloads.push({ bytes, name, type }),
      registerServiceWorker: false,
    });
    await mounted.ready;

    assert.equal(doc.getElementById('startup-status').hidden, true);
    assert.equal(doc.getElementById('data-backups').disabled, false);
    assert.equal(doc.getElementById('spending-total').textContent, '$0.00');

    // Open Add Transaction dialog, fill form fields, submit -> renders updated totals and row
    doc.getElementById('add-transaction').click();
    assert.equal(doc.getElementById('transaction-dialog').open, true);
    const form = doc.getElementById('transaction-form');
    form.elements.type.value = 'expense';
    form.elements.category.value = 'Food & drink';
    form.elements.date.value = '2026-11-15';
    form.elements.description.value = 'MountApp Espresso';
    form.elements.amount.value = '6.25';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await waitForCondition(() => !doc.getElementById('transaction-dialog').open, 'transaction saved');
    assert.equal(doc.getElementById('spending-total').textContent, '$6.25');

    // Row click rejection is guarded and surfaced to #notice instead of throwing an unhandled rejection
    mounted.session.visibleEntries.clear();
    failGetTransaction = true;
    const rowBtn = doc.getElementById('transaction-rows').findAll((n) => 'entryId' in n.dataset)[0];
    assert.ok(rowBtn);
    const rowClick = new Event('click', { bubbles: true });
    Object.defineProperty(rowClick, 'target', { value: rowBtn });
    doc.getElementById('transaction-rows').dispatchEvent(rowClick);
    await waitForCondition(
      () => !doc.getElementById('notice').hidden && doc.getElementById('notice').textContent === 'Transaction lookup failed',
      'row-click error notice',
    );
    assert.equal(doc.getElementById('notice').textContent, 'Transaction lookup failed');
    failGetTransaction = false;

    // matchesDialog is unified under createDialogController: closing clears returnValue and session.matchesView
    const ans = await mounted.session.askQuestion('How much did I spend all time?');
    const matchesDialog = doc.getElementById('matches-dialog');
    matchesDialog.showModal();
    matchesDialog.returnValue = 'stale-return';
    await mounted.session.openAnswerMatches(ans);
    assert.ok(mounted.session.matchesView !== null);
    matchesDialog.close();
    assert.equal(matchesDialog.returnValue, '');
    assert.equal(mounted.session.matchesView, null);

    // Explicit trigger on #data-backups opens the data panel
    doc.getElementById('data-backups').click();
    await waitForCondition(() => mounted.dataPanel.dialog.open, 'data panel opened via trigger');
    assert.equal(mounted.dataPanel.dialog.open, true);
  } finally {
    close();
  }
});

test('mountApp disables all interactive controls consistently when worker boot fails', async () => {
  const { doc, win } = createFakeDom();
  buildAppFixture(doc);
  const failingDb = {
    call: () => Promise.reject(new Error('Pocket Ledger is already open in another tab.')),
  };

  const mounted = mountApp({
    doc,
    win,
    database: failingDb,
    readLegacyStorage: () => ({ sample: [], personal: [], mode: 'personal' }),
    registerServiceWorker: false,
  });
  await mounted.ready;

  assert.equal(doc.getElementById('add-transaction').disabled, true);
  assert.equal(doc.getElementById('ledger-mode').disabled, true);
  assert.equal(doc.getElementById('period').disabled, true);
  assert.equal(doc.getElementById('transaction-type').disabled, true);
  assert.equal(doc.getElementById('question').disabled, true);
  assert.equal(doc.getElementById('chat-form').querySelector('[type="submit"]').disabled, true);
  assert.equal(doc.getElementById('data-backups').disabled, true);
  assert.equal(doc.getElementById('ledger-status').textContent, 'Database unavailable');
  assert.ok(doc.getElementById('startup-status').findAll((n) => n.textContent.includes('already open in another tab')).length > 0);
});

test('mountApp terminates its internally owned worker when boot fails', async () => {
  const originalWorker = globalThis.Worker;
  let terminated = 0;
  globalThis.Worker = class FailingBootWorker {
    postMessage(msg) {
      Promise.resolve().then(() => this.onmessage?.({ data: { id: msg.id, error: 'Corrupt database' } }));
    }
    terminate() { terminated += 1; }
  };
  try {
    const { doc, win } = createFakeDom();
    buildAppFixture(doc);
    const mounted = mountApp({
      doc,
      win,
      readLegacyStorage: () => ({ sample: [], personal: [], mode: 'personal' }),
      registerServiceWorker: false,
    });
    await mounted.ready;
    assert.equal(terminated, 1);
    assert.equal(doc.getElementById('ledger-status').textContent, 'Database unavailable');
  } finally {
    globalThis.Worker = originalWorker;
  }
});
