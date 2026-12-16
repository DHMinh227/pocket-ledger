import assert from 'node:assert/strict';
import test from 'node:test';
import { generatePwaIcons } from '../scripts/pwa-icons.js';
import { isIOSDevice, isStandaloneDisplay, setupPwaController } from '../web/ui/pwa.js';
import { mountApp } from '../web/app.js';
import { createInProcessDatabase } from '../web/db/rpc.js';
import { createTestEngine } from './helpers/sqlite.js';

function createPwaFakeDom({ userAgent = 'Mozilla/5.0 (Linux; Android 14)', standalone = false, online = true, hash = '', search = '' } = {}) {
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
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.returnValue = '';
      this.parentNode = null;
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.tBodies = [];
      this.elements = {};
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); }
    focus() {}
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
      if (selector === '[data-mobile-tab]') return 'mobileTab' in this.dataset;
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
    querySelector(selector) { return this.findAll((n) => n.matchesSelector(selector))[0] ?? null; }
    querySelectorAll(selector) { return this.findAll((n) => n.matchesSelector(selector)); }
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

  const winTarget = new EventTarget();
  const win = {
    Option: FakeOption,
    location: { hash, search, pathname: '/', reload() {} },
    history: {
      replaced: [],
      replaceState(_s, _t, url) { this.replaced.push(url); },
    },
    navigator: {
      userAgent,
      onLine: online,
      standalone: false,
      storage: { persisted: async () => false, persist: async () => true },
    },
    matchMedia: (query) => ({ matches: query === '(display-mode: standalone)' ? standalone : false }),
    confirm: () => true,
    scrollTo() {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    addEventListener: (...args) => winTarget.addEventListener(...args),
    dispatchEvent: (event) => winTarget.dispatchEvent(event),
  };

  return { doc, win };
}

test('generatePwaIcons produces valid PNG files with required PWA and iOS dimensions', () => {
  const icons = generatePwaIcons();
  const expected = {
    'pwa-192x192.png': [192, 192],
    'pwa-512x512.png': [512, 512],
    'pwa-maskable-512x512.png': [512, 512],
    'apple-touch-icon.png': [180, 180],
  };

  for (const [name, [width, height]] of Object.entries(expected)) {
    const bytes = icons[name];
    assert.ok(Buffer.isBuffer(bytes), `${name} should be a Buffer`);
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(bytes.toString('ascii', 12, 16), 'IHDR');
    assert.equal(bytes.readUInt32BE(16), width);
    assert.equal(bytes.readUInt32BE(20), height);
  }
});

test('setupPwaController handles Android beforeinstallprompt, standalone hiding, iOS guide, and offline events', async () => {
  // 1. Android Chromium native prompt flow
  {
    const { doc, win } = createPwaFakeDom({ userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130.0' });
    const btn = doc.registerId('install-app', doc.createElement('button'));
    const offlineStatus = doc.registerId('offline-status', doc.createElement('span'));
    const statusStrip = doc.registerId('status-strip', doc.createElement('div'));
    const notices = [];

    const pwa = setupPwaController({
      doc,
      win,
      installButtons: [btn],
      offlineStatusEl: offlineStatus,
      statusStripEl: statusStrip,
      showNotice: (msg) => notices.push(msg),
    });

    assert.equal(pwa.getInstallMode(), 'hidden');
    assert.equal(btn.hidden, true);

    let prompted = 0;
    const installEvent = new Event('beforeinstallprompt', { cancelable: true });
    installEvent.prompt = async () => { prompted += 1; };
    installEvent.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'web' });
    win.dispatchEvent(installEvent);

    assert.equal(installEvent.defaultPrevented, true);
    assert.equal(pwa.getInstallMode(), 'native');
    assert.equal(btn.hidden, false);
    assert.equal(btn.disabled, false);

    const accepted = await pwa.triggerInstall();
    assert.equal(accepted, true);
    assert.equal(prompted, 1);
    assert.equal(pwa.isInstalled(), true);
    assert.equal(btn.hidden, true);
    assert.ok(notices.some((n) => /installed/i.test(n)));

    // Connectivity transitions
    pwa.setServiceWorkerStatus('Offline app is ready');
    assert.equal(offlineStatus.textContent, 'Offline app is ready');

    win.dispatchEvent(new Event('offline'));
    assert.equal(pwa.isOnline(), false);
    assert.equal(statusStrip.classList.contains('is-offline'), true);
    assert.match(offlineStatus.textContent, /Offline mode/);

    win.dispatchEvent(new Event('online'));
    assert.equal(pwa.isOnline(), true);
    assert.equal(statusStrip.classList.contains('is-offline'), false);
    assert.equal(offlineStatus.textContent, 'Offline app is ready');
  }

  // 2. iOS Safari guide sheet flow
  {
    const { doc, win } = createPwaFakeDom({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15' });
    assert.equal(isIOSDevice(win), true);
    assert.equal(isStandaloneDisplay(win), false);

    const btn = doc.registerId('mobile-install-app', doc.createElement('button'));
    const pwa = setupPwaController({ doc, win, installButtons: [btn] });

    assert.equal(pwa.getInstallMode(), 'ios');
    assert.equal(btn.hidden, false);
    btn.click();
    assert.equal(pwa.iosDialog.open, true);
  }

  // 3. Standalone mode hides install UI even on iOS
  {
    const { doc, win } = createPwaFakeDom({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)', standalone: true });
    assert.equal(isStandaloneDisplay(win), true);
    const btn = doc.registerId('mobile-install-app', doc.createElement('button'));
    const pwa = setupPwaController({ doc, win, installButtons: [btn] });
    assert.equal(pwa.getInstallMode(), 'hidden');
    assert.equal(btn.hidden, true);
  }
});

test('mountApp wires mobile bottom navigation, dedicated #chat route, and ?action=add shortcut', async () => {
  const { engine, close } = createTestEngine({ withChat: true, initialize: false });
  const database = createInProcessDatabase(engine);
  const { doc, win } = createPwaFakeDom({ search: '?action=add', hash: '#overview' });

  const reg = (id, tag = 'div', props = {}) => {
    const node = doc.createElement(tag);
    Object.assign(node, props);
    return doc.registerId(id, node);
  };

  const ids = [
    ['app-shell', 'div'], ['page-title', 'h1'], ['page-description', 'p'], ['metrics', 'section'],
    ['breakdown', 'section'], ['view-all', 'a'], ['filter-wrap', 'label'], ['transactions-heading', 'h2'],
    ['period', 'select'], ['transaction-type', 'select'], ['add-transaction', 'button'],
    ['mobile-add-transaction', 'button', { disabled: true }], ['mobile-data-backups', 'button', { disabled: true }],
    ['data-backups', 'button', { disabled: true }], ['install-app', 'button', { hidden: true }],
    ['mobile-install-app', 'button', { hidden: true }], ['status-strip', 'div'],
    ['startup-status', 'div'], ['notice', 'div', { hidden: true }], ['ledger-status', 'strong'],
    ['ledger-count', 'small'], ['offline-status', 'span'], ['breakdown-empty', 'p'], ['breakdown-content', 'div'],
    ['income-total', 'p'], ['spending-total', 'p'], ['savings-total', 'p'], ['income-note', 'span'],
    ['spending-note', 'span'], ['chart-total', 'strong'], ['legend', 'ul'], ['donut', 'div'],
    ['transactions-description', 'p'], ['transactions-empty', 'p'], ['transaction-rows', 'tbody'],
    ['transactions-pagination', 'div'], ['transactions-page-info', 'span'], ['transactions-prev', 'button'],
    ['transactions-next', 'button'], ['chat-log', 'div'], ['chat-examples', 'div'], ['chat-note', 'p'],
    ['question', 'input'], ['matches-dialog', 'dialog'], ['matches-table', 'table'], ['matches-count', 'p'],
    ['transaction-dialog', 'dialog'], ['transaction-error', 'p', { hidden: true }], ['close-dialog', 'button'],
    ['delete-transaction', 'button'], ['cancel-dialog', 'button'], ['dialog-title', 'h2'], ['dialog-ledger', 'p'],
  ];
  for (const [id, tag, props] of ids) reg(id, tag, props);

  const overviewTab = doc.createElement('a');
  overviewTab.dataset.mobileTab = 'overview';
  const chatTab = doc.createElement('a');
  chatTab.dataset.mobileTab = 'chat';
  doc.body.append(overviewTab, chatTab);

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

  try {
    const mounted = mountApp({
      doc,
      win,
      database,
      readLegacyStorage: () => ({ sample: [], personal: [], mode: 'personal' }),
      registerServiceWorker: false,
    });
    await mounted.ready;

    // Shortcut ?action=add opened the transaction sheet automatically and cleaned the URL
    assert.equal(doc.getElementById('transaction-dialog').open, true);
    assert.deepEqual(win.history.replaced, ['/#overview']);
    doc.getElementById('transaction-dialog').close();

    // Mobile buttons are enabled once ready and invoke their dialogs
    assert.equal(doc.getElementById('mobile-add-transaction').disabled, false);
    assert.equal(doc.getElementById('mobile-data-backups').disabled, false);
    doc.getElementById('mobile-add-transaction').click();
    assert.equal(doc.getElementById('transaction-dialog').open, true);
    doc.getElementById('transaction-dialog').close();

    doc.getElementById('mobile-data-backups').click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(mounted.dataPanel.dialog.open, true);
    mounted.dataPanel.dialog.close();

    // Navigating to #chat switches mobile tab state cleanly
    win.location.hash = '#chat';
    win.dispatchEvent(new Event('hashchange'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(doc.getElementById('app-shell').dataset.mobileView, 'chat');
    assert.equal(chatTab.getAttribute('aria-current'), 'page');
    assert.equal(overviewTab.getAttribute('aria-current'), null);
  } finally {
    close();
  }
});
