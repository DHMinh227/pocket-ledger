import {
  categoryInfo, countLabel, displayDate, displayMonth, expenseCategories,
  incomeCategories, money,
} from './ledger.js';
import { LedgerClient } from './db/client.js';
import { WorkspaceSession } from './session.js';
import { createDialogController, el } from './ui/dom.js';
import { setupDataPanel } from './ui/data-panel.js';
import { setupPwaController } from './ui/pwa.js';

const preferencesKey = 'pocket-ledger:mode';
const legacySampleKey = 'pocket-ledger:entries:sample';
const ledgerKey = (mode) => `pocket-ledger:entries:${mode === 'sample' ? 'sample-v2' : mode}`;

function parseRouteTab(hash = '') {
  if (hash === '#transactions') return 'transactions';
  if (hash === '#chat' || hash === '#ledger-chat') return 'chat';
  return 'overview';
}

/** Reads legacy localStorage arrays once on first boot without modifying or deleting any keys. */
export function readLegacyBrowserData(storage = globalThis.localStorage) {
  const readJson = (key) => {
    try { return JSON.parse(storage.getItem(key)); } catch { return null; }
  };
  const legacy = (key) => {
    const raw = storage.getItem(key);
    if (raw === null) return null;
    const value = JSON.parse(raw);
    if (!Array.isArray(value)) throw new Error('The old browser ledger is damaged. Its original data has been kept.');
    return value;
  };
  return {
    mode: readJson(preferencesKey) === 'personal' ? 'personal' : 'sample',
    sampleV2: legacy(ledgerKey('sample')),
    legacySample: legacy(legacySampleKey),
    personal: legacy(ledgerKey('personal')),
  };
}

/** Mounts the Pocket Ledger DOM UI against an explicit `WorkspaceSession` (or creates the default worker session). */
export function mountApp({
  doc = globalThis.document,
  win = globalThis.window,
  session = null,
  database = null,
  readLegacyStorage = () => readLegacyBrowserData(win.localStorage),
  download = null,
  registerServiceWorker = true,
} = {}) {
  const $ = (id) => doc.getElementById(id);
  const [periodSelect, modeSelect, typeSelect, chatLog, questionInput, matchesDialog, transactionDialog, transactionForm] =
    ['period', 'ledger-mode', 'transaction-type', 'chat-log', 'question', 'matches-dialog', 'transaction-dialog', 'transaction-form'].map($);
  const appShell = $('app-shell');
  const mobileAddButton = $('mobile-add-transaction');
  const mobileBackupsButton = $('mobile-data-backups');
  const fields = transactionForm.elements;
  const iconSprite = new URL('./icons.svg', import.meta.url);
  const node = (tag, className = '', text = null) => el(tag, className, text, doc);

  const ownedDatabase = !session && !database ? new LedgerClient(new URL('./db/worker.js', import.meta.url)) : null;
  const activeSession = session ?? new WorkspaceSession({
    database: database ?? ownedDatabase,
    readLegacyStorage,
  });

  let editingDraft = null;
  let noticeTimer;
  let activeMobileTab = parseRouteTab(win.location?.hash || '');

  function icon(name) {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = doc.createElementNS('http://www.w3.org/2000/svg', 'use');
    svg.classList.add('icon');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', `${iconSprite}#${name}`);
    svg.append(use);
    return svg;
  }
  doc.querySelectorAll('[data-icon]').forEach((item) => item.append(icon(item.dataset.icon)));

  function showNotice(message) {
    const notice = $('notice');
    notice.textContent = message;
    notice.hidden = false;
    win.clearTimeout(noticeTimer);
    noticeTimer = win.setTimeout(() => { notice.hidden = true; }, 5500);
  }

  function syncMobileTabState() {
    if (appShell) appShell.dataset.mobileView = activeMobileTab;
    doc.querySelectorAll('[data-mobile-tab]').forEach((link) => {
      if (link.dataset.mobileTab === activeMobileTab) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
  }

  function transactionRow(entry, { editable = false, shortDate = false } = {}) {
    const row = node('tr');
    const name = node(editable ? 'button' : 'span', 'transaction-label');
    if (editable) Object.assign(name, { type: 'button', title: `Edit ${entry.description}` }).dataset.entryId = entry.id;
    const mark = node('span', `row-icon ${entry.type}`);
    mark.append(icon(categoryInfo(entry.category).icon));
    const label = node('span', 'transaction-copy', entry.description);
    label.append(node('span', 'mobile-category', `${entry.category} · ${displayDate(entry.date, shortDate)}`));
    name.append(mark, label);
    const nameCell = node('td');
    nameCell.append(name);
    row.append(
      nameCell,
      node('td', '', entry.category),
      node('td', '', displayDate(entry.date, shortDate)),
      node('td', `transaction-amount ${entry.type}`, `${entry.type === 'income' ? '+' : '−'}${money(entry.amountCents)}`),
    );
    return row;
  }

  function syncInteractiveControls() {
    const interactive = activeSession.interactive;
    $('add-transaction').disabled = !interactive;
    if (mobileAddButton) mobileAddButton.disabled = !interactive;
    modeSelect.disabled = !interactive;
    periodSelect.disabled = !interactive;
    typeSelect.disabled = !interactive;
    questionInput.disabled = !interactive;
    $('chat-form').querySelector('[type="submit"]').disabled = !interactive;
    $('data-backups').disabled = !interactive;
    if (mobileBackupsButton) mobileBackupsButton.disabled = !interactive;
    if (!interactive) {
      $('transactions-prev').disabled = true;
      $('transactions-next').disabled = true;
    }
  }

  function renderAll() {
    const overview = activeSession.view === 'overview';
    $('page-title').textContent = overview ? 'Overview' : 'Transactions';
    $('page-description').textContent = overview ? 'See what came in, what went out, and what you kept.' : 'Review or edit the entries in your ledger.';
    $('metrics').hidden = !overview;
    $('breakdown').hidden = !overview;
    $('view-all').hidden = !overview;
    $('filter-wrap').hidden = overview;
    $('transactions-heading').textContent = overview ? 'Recent transactions' : 'All transactions';
    doc.querySelectorAll('[data-view]').forEach((link) => {
      if (link.dataset.view === activeSession.view) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    syncMobileTabState();

    periodSelect.replaceChildren(new win.Option('All dates', ''), ...activeSession.months.map((m) => new win.Option(displayMonth(m), m)));
    periodSelect.value = activeSession.period;

    modeSelect.value = activeSession.mode;
    modeSelect.querySelector('[value="personal"]').textContent = activeSession.personalLedgerName;
    syncInteractiveControls();
    $('ledger-status').textContent = activeSession.statusLabel();
    $('ledger-count').textContent = activeSession.statusDetailText();

    if (overview && activeSession.summary) {
      const s = activeSession.summary;
      $('breakdown-empty').textContent = 'No expenses in this period.';
      $('income-total').textContent = money(s.income);
      $('spending-total').textContent = money(s.spending);
      $('savings-total').textContent = money(s.savings);
      $('savings-total').classList.toggle('negative', s.savings < 0);
      $('income-note').textContent = countLabel(s.incomeCount, 'entry', 'entries');
      $('spending-note').textContent = countLabel(s.expenseCount, 'expense', 'expenses');
      $('chart-total').textContent = money(s.spending);
      $('breakdown-content').hidden = !s.spending;
      $('breakdown-empty').hidden = !!s.spending;
      const legend = $('legend');
      legend.replaceChildren();
      if (s.spending) {
        const stops = [];
        let acc = 0;
        for (const [name, vals] of s.ranked) {
          const { color } = categoryInfo(name);
          const start = acc / s.spending * 100;
          acc += vals.amount;
          stops.push(`${color} ${start}% ${acc / s.spending * 100}%`);
          const item = node('li');
          const dot = node('span', 'legend-dot');
          dot.style.background = color;
          item.append(dot, node('span', '', name), node('span', 'legend-amount', money(vals.amount)));
          legend.append(item);
        }
        $('donut').style.background = `conic-gradient(${stops.join(', ')})`;
      }
    }

    typeSelect.value = activeSession.typeFilter;
    const page = activeSession.transactionsPage;
    $('transactions-description').textContent = overview
      ? 'Your latest income and expenses.'
      : countLabel(page.total, 'matching transaction', 'matching transactions');
    $('transactions-empty').textContent = activeSession.typeFilter === 'all'
      ? 'No transactions in this period.'
      : `No ${activeSession.typeFilter === 'income' ? 'income entries' : 'expenses'} in this period.`;
    $('transactions-empty').hidden = !!page.rows.length;
    const fragment = doc.createDocumentFragment();
    for (const entry of page.rows) fragment.append(transactionRow(entry, { editable: true, shortDate: !!activeSession.period }));
    $('transaction-rows').replaceChildren(fragment);

    const pagination = $('transactions-pagination');
    if (overview || page.total <= page.pageSize) {
      pagination.hidden = true;
    } else {
      const start = page.pageIndex * page.pageSize + 1;
      const end = page.pageIndex * page.pageSize + page.rows.length;
      $('transactions-page-info').textContent = `Showing ${start.toLocaleString()}–${end.toLocaleString()} of ${page.total.toLocaleString()}`;
      $('transactions-prev').disabled = page.pageIndex === 0;
      $('transactions-next').disabled = !page.hasMore;
      pagination.hidden = false;
    }

    $('chat-examples').replaceChildren(...activeSession.chatContext.prompts.map(({ label, question }) => {
      const b = node('button', 'prompt', label);
      b.type = 'button';
      b.dataset.question = question;
      return b;
    }));
    $('chat-note').textContent = activeSession.chatContext.note;
  }

  function renderMatches() {
    const table = $('matches-table');
    const mv = activeSession.matchesView;
    if (!mv) {
      if (matchesDialog.open) matchesDialog.close();
      return;
    }
    for (const body of [...table.tBodies]) body.remove();
    $('matches-count').textContent = mv.headerText;
    if (mv.status !== 'ready') return;

    for (const group of mv.groups) {
      const body = table.createTBody();
      const heading = node('th', '', group.label);
      heading.scope = 'rowgroup';
      heading.colSpan = 4;
      const headingRow = node('tr', 'match-group');
      headingRow.append(heading);
      body.append(headingRow);

      if (!group.rows.length) {
        const blank = node('td', 'match-empty', mv.emptyGroupText);
        blank.colSpan = 4;
        body.insertRow().append(blank);
      } else {
        const f = doc.createDocumentFragment();
        for (const entry of group.rows) f.append(transactionRow(entry));
        body.append(f);
      }

      if (group.hasMore) {
        const moreRow = node('tr');
        const moreCell = node('td', 'matches-more-cell');
        moreCell.colSpan = 4;
        const moreButton = node('button', 'button secondary', group.loadingMore ? 'Loading…' : `Show more (${activeSession.pageSize})`);
        moreButton.type = 'button';
        moreButton.disabled = group.loadingMore;
        moreButton.addEventListener('click', () => {
          activeSession.loadMoreAnswerMatches(group.groupIndex).catch((err) => showNotice(err.message));
        });
        moreCell.append(moreButton);
        moreRow.append(moreCell);
        body.append(moreRow);
      }
    }
  }

  async function showMatches(answerData) {
    if (!matchesDialog.open) matchesDialog.showModal();
    return activeSession.openAnswerMatches(answerData);
  }

  function renderChatMessage(message, answer) {
    message.replaceChildren(node('p', '', answer.text));
    if (answer.detail) message.append(node('p', 'message-detail', answer.detail));
    if (answer.matchCount > 0) {
      const button = node('button', 'button secondary match-button', 'View matching transactions');
      button.type = 'button';
      button.setAttribute('aria-haspopup', 'dialog');
      button.addEventListener('click', () => showMatches(answer).catch((e) => showNotice(e.message)));
      message.append(button);
    }
  }

  function appendChatMessage(kind, answer) {
    const message = node('div', `chat-message ${kind}-message`);
    renderChatMessage(message, answer);
    chatLog.append(message);
    return message;
  }

  async function handleAskQuestion(question) {
    const input = question.trim();
    if (!input || !activeSession.ready) return;
    appendChatMessage('user', { text: input });
    const reply = appendChatMessage('assistant', { text: 'Checking your transactions…' });
    questionInput.value = '';
    chatLog.scrollTop = chatLog.scrollHeight;
    const answer = await activeSession.askQuestion(input);
    if (reply.isConnected && answer) { renderChatMessage(reply, answer); chatLog.scrollTop = chatLog.scrollHeight; }
  }

  function updateFormCategories(selected) {
    const categories = fields.type.value === 'income' ? incomeCategories : expenseCategories;
    fields.category.replaceChildren(...categories.map(({ name }) => new win.Option(name, name)));
    if (selected) fields.category.value = selected;
  }

  const txDialogCtrl = createDialogController(transactionDialog, {
    alertEl: $('transaction-error'),
    closeButton: $('close-dialog'),
    onClose: () => { editingDraft = null; },
  });
  createDialogController(matchesDialog, {
    onClose: () => activeSession.closeAnswerMatches(),
  });

  function openTransaction(entry) {
    transactionForm.reset();
    txDialogCtrl.setError('');
    editingDraft = activeSession.createTransactionDraft(entry);
    $('delete-transaction').hidden = !editingDraft.canDelete;
    $('dialog-title').textContent = editingDraft.title;
    $('dialog-ledger').textContent = editingDraft.ledgerName;
    fields.date.value = editingDraft.date;
    fields.type.value = editingDraft.type;
    fields.description.value = editingDraft.description;
    fields.amount.value = editingDraft.amount;
    updateFormCategories(editingDraft.category);
    transactionDialog.showModal();
  }

  const submitButton = transactionForm.querySelector('[type="submit"]');
  const deleteButton = $('delete-transaction');
  const cancelButton = $('cancel-dialog');
  const submitMutation = (run) => txDialogCtrl.runBusy(
    [submitButton, deleteButton, cancelButton, fields.type, fields.amount, fields.description, fields.category, fields.date].filter(Boolean),
    async () => { await run(); transactionDialog.close(); },
  );

  transactionForm.addEventListener('submit', (e) => {
    e.preventDefault();
    submitMutation(() => activeSession.saveTransactionDraft({
      ...editingDraft,
      date: fields.date.value,
      description: fields.description.value,
      category: fields.category.value,
      type: fields.type.value,
      amount: fields.amount.value,
    }));
  });

  deleteButton.addEventListener('click', () => {
    if (editingDraft?.id && win.confirm('Delete this transaction?')) {
      submitMutation(() => activeSession.removeTransaction(editingDraft.id));
    }
  });
  const handleAddClick = () => { if (activeSession.ready) openTransaction(); };
  $('add-transaction').addEventListener('click', handleAddClick);
  mobileAddButton?.addEventListener('click', handleAddClick);
  cancelButton.addEventListener('click', () => { if (!txDialogCtrl.isBusy()) transactionDialog.close(); });
  fields.type.addEventListener('change', () => updateFormCategories());
  $('transaction-rows').addEventListener('click', (e) => {
    const button = e.target.closest('[data-entry-id]');
    if (!button) return;
    activeSession.getTransaction(button.dataset.entryId)
      .then((entry) => { if (entry) openTransaction(entry); })
      .catch((err) => showNotice(err.message));
  });

  async function applyHashRoute() {
    const nextTab = parseRouteTab(win.location?.hash || '');
    const changed = nextTab !== activeMobileTab;
    activeMobileTab = nextTab;
    syncMobileTabState();
    if (nextTab === 'chat') {
      activeSession.warmUpChat();
      if (activeSession.view !== 'overview') await activeSession.setView('overview');
    } else {
      await activeSession.setView(nextTab);
    }
    if (changed) win.scrollTo?.(0, 0);
  }

  const on = (target, ev, fn) => target.addEventListener(ev, () => Promise.resolve(fn()).catch((e) => showNotice(e.message)));
  on($('transactions-prev'), 'click', () => activeSession.goToPage('prev'));
  on($('transactions-next'), 'click', () => activeSession.goToPage('next'));
  on(periodSelect, 'change', () => activeSession.setPeriod(periodSelect.value));
  on(typeSelect, 'change', () => activeSession.setTypeFilter(typeSelect.value));
  on(modeSelect, 'change', () => activeSession.selectMode(modeSelect.value));
  on(win, 'hashchange', applyHashRoute);

  questionInput.addEventListener('focus', () => activeSession.warmUpChat(), { passive: true });
  $('chat-examples').addEventListener('pointerdown', () => activeSession.warmUpChat(), { passive: true });
  $('chat-form').addEventListener('submit', (e) => { e.preventDefault(); handleAskQuestion(questionInput.value); questionInput.focus(); });
  $('chat-examples').addEventListener('click', (e) => { const b = e.target.closest('[data-question]'); if (b) handleAskQuestion(b.dataset.question); });

  activeSession.addEventListener('change', renderAll);
  activeSession.addEventListener('matches-change', renderMatches);
  activeSession.addEventListener('chat-reset', () => {
    chatLog.replaceChildren();
    appendChatMessage('assistant', { text: `You’re using ${activeSession.mode === 'personal' ? 'your personal ledger' : 'the sample ledger'}. Ask about spending, savings, or how two months compare.` });
    questionInput.value = '';
  });
  activeSession.addEventListener('notice', (e) => showNotice(e.detail.message));

  const dataPanel = setupDataPanel({
    session: activeSession,
    showNotice,
    doc,
    win,
    download,
    trigger: $('data-backups'),
  });
  mobileBackupsButton?.addEventListener('click', () => {
    if (activeSession.interactive) dataPanel.open();
  });

  const pwa = setupPwaController({
    doc,
    win,
    installButtons: [$('install-app'), $('mobile-install-app')],
    offlineStatusEl: $('offline-status'),
    statusStripEl: $('status-strip'),
    showNotice,
  });

  async function boot() {
    syncInteractiveControls();
    syncMobileTabState();
    try {
      const initialTab = parseRouteTab(win.location?.hash || '');
      activeMobileTab = initialTab;
      await activeSession.start({ initialView: initialTab === 'transactions' ? 'transactions' : 'overview' });
      syncInteractiveControls();
      syncMobileTabState();
      $('startup-status').hidden = true;
      if (initialTab === 'chat') activeSession.warmUpChat();

      const search = String(win.location?.search || '');
      if (search && new URLSearchParams(search).get('action') === 'add') {
        openTransaction();
        win.history?.replaceState?.(null, '', `${win.location?.pathname || './'}${win.location?.hash || ''}`);
      }

      if (registerServiceWorker && 'serviceWorker' in win.navigator) {
        win.navigator.serviceWorker.register('./service-worker.js', { scope: './' }).then(async (reg) => {
          if (!win.navigator.serviceWorker.controller) await win.navigator.serviceWorker.ready;
          pwa.setServiceWorkerStatus(reg.active ? 'Offline app is ready' : 'Available offline after this page finishes saving');
        }).catch(() => { pwa.setServiceWorkerStatus('Offline app cache unavailable · ledger is saved'); });
      } else if (registerServiceWorker) {
        pwa.setServiceWorkerStatus('Saved on this device');
      }
    } catch (error) {
      ownedDatabase?.close?.();
      syncInteractiveControls();
      $('startup-status').replaceChildren(node('strong', '', 'Couldn’t open your local ledger'), node('p', '', error.message));
      const retry = node('button', 'button secondary', 'Retry');
      retry.type = 'button';
      retry.addEventListener('click', () => win.location.reload());
      $('startup-status').append(retry);
      $('ledger-status').textContent = 'Database unavailable';
    }
  }

  return { session: activeSession, dataPanel, pwa, ready: boot() };
}

if (typeof document !== 'undefined' && document.getElementById?.('transaction-form')) {
  mountApp();
}
