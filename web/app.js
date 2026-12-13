import {
  amountInCents, categoryInfo, displayDate, displayMonth, expenseCategories, incomeCategories,
  localDateKey, money, previousMonthKey, validDate,
} from './ledger.js';
import { expandSampleLedger } from './sample-ledger.js';
import { LedgerClient } from './db/client.js';
import { GoogleAccount } from './auth/google.js';
import { SyncClient } from './sync/client.js';
import { setupDataPanel } from './ui/data-panel.js';

const $ = (id) => document.getElementById(id);
const periodSelect = $('period');
const modeSelect = $('ledger-mode');
const typeSelect = $('transaction-type');
const chatLog = $('chat-log');
const questionInput = $('question');
const matchesDialog = $('matches-dialog');
const transactionDialog = $('transaction-dialog');
const transactionForm = $('transaction-form');
const fields = transactionForm.elements;
const preferencesKey = 'pocket-ledger:mode';
const legacySampleKey = 'pocket-ledger:entries:sample';
const ledgerKey = (mode) => `pocket-ledger:entries:${mode === 'sample' ? 'sample-v2' : mode}`;
const modes = { sample: 'Sample ledger', personal: 'My ledger' };
const iconSprite = new URL('./icons.svg', import.meta.url);

function readStorage(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

let mode = readStorage(preferencesKey) === 'personal' ? 'personal' : 'sample';
let activeLedgerName = modes[mode];
const PAGE_SIZE = 100;
let visibleEntries = new Map();
let pageCursors = [null];
let pageIndex = 0;
let pageTotal = 0;
let txRenderSeq = 0;
let periodSeq = 0;
let chatCtxSeq = 0;
let personalId = 'personal';
let ready = false;
let ledgerComplete = true;
let sync;
const database = new LedgerClient(new URL('./db/worker.js', import.meta.url));
const activeId = () => mode === 'sample' ? 'sample' : personalId;
const config = await fetch(new URL('./config.json', import.meta.url)).then((response) => response.json()).catch(() => ({ syncUrl: '', firebase: null }));
const account = new GoogleAccount(config, new URL('./vendor/firebase.mjs', import.meta.url).href);
let period = '';
let view = 'overview';
let editingId = null;
let editingBaseline = null;
let noticeTimer;

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', `${iconSprite}#${name}`);
  svg.append(use);
  return svg;
}

document.querySelectorAll('[data-icon]').forEach((element) => element.append(icon(element.dataset.icon)));

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function showNotice(message) {
  const notice = $('notice');
  notice.textContent = message;
  notice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 5500);
}

async function syncPeriods(reselect = false) {
  const id = activeId();
  const seq = ++periodSeq;
  const currentMonth = localDateKey().slice(0, 7);
  const recordedMonths = await database.call('distinctMonths', id);
  if (seq !== periodSeq || id !== activeId()) return;
  const months = [...new Set([currentMonth, ...recordedMonths])].sort().reverse();
  if (reselect || (period && !months.includes(period))) {
    period = mode === 'sample' && recordedMonths.length ? recordedMonths[0] : currentMonth;
  }
  periodSelect.replaceChildren(
    new Option('All dates', ''),
    ...months.map((month) => new Option(displayMonth(month), month)),
  );
  periodSelect.value = period;
}

function countLabel(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

async function renderOverview() {
  if (!ledgerComplete) {
    for (const id of ['income-total','spending-total','savings-total','chart-total']) $(id).textContent = '—';
    $('income-note').textContent = 'Initial download incomplete'; $('spending-note').textContent = 'Connect to finish downloading';
    $('breakdown-content').hidden = true; $('breakdown-empty').hidden = false;
    $('breakdown-empty').textContent = 'Your complete ledger is still downloading.'; return;
  }
  $('breakdown-empty').textContent = 'No expenses in this period.';
  const id = activeId(); const selectedPeriod = period;
  const summary = await database.call('summary', id, selectedPeriod);
  if (id !== activeId() || selectedPeriod !== period || view !== 'overview') return;
  $('income-total').textContent = money(summary.income);
  $('spending-total').textContent = money(summary.spending);
  $('savings-total').textContent = money(summary.savings);
  $('savings-total').classList.toggle('negative', summary.savings < 0);
  $('income-note').textContent = countLabel(summary.incomeCount, 'entry', 'entries');
  $('spending-note').textContent = countLabel(summary.expenseCount, 'expense', 'expenses');
  $('chart-total').textContent = money(summary.spending);
  $('breakdown-content').hidden = !summary.spending;
  $('breakdown-empty').hidden = !!summary.spending;
  const legend = $('legend');
  legend.replaceChildren();
  if (!summary.spending) return;

  const stops = [];
  let accumulated = 0;
  for (const [name, values] of summary.ranked) {
    const { color } = categoryInfo(name);
    const start = accumulated / summary.spending * 100;
    accumulated += values.amount;
    const end = accumulated / summary.spending * 100;
    stops.push(`${color} ${start}% ${end}%`);
    const item = node('li');
    const dot = node('span', 'legend-dot');
    dot.style.background = color;
    item.append(dot, node('span', '', name), node('span', 'legend-amount', money(values.amount)));
    legend.append(item);
  }
  $('donut').style.background = `conic-gradient(${stops.join(', ')})`;
}

function latestFirst(entries) {
  return [...entries].reverse().sort((a, b) => b.date.localeCompare(a.date));
}

function transactionRow(entry, { editable = false, shortDate = false } = {}) {
  const row = node('tr');
  const nameCell = node('td');
  const name = node(editable ? 'button' : 'span', 'transaction-label');
  if (editable) {
    name.type = 'button';
    name.title = `Edit ${entry.description}`;
    name.dataset.entryId = entry.id;
  }
  const mark = node('span', `row-icon ${entry.type}`);
  mark.append(icon(categoryInfo(entry.category).icon));
  const label = node('span', '', entry.description);
  label.append(node('span', 'mobile-category', entry.category));
  name.append(mark, label);
  nameCell.append(name);
  const amount = `${entry.type === 'income' ? '+' : '−'}${money(entry.amountCents)}`;
  row.append(nameCell, node('td', '', entry.category), node('td', '', displayDate(entry.date, shortDate)),
    node('td', `transaction-amount ${entry.type}`, amount));
  return row;
}

async function renderTransactions(pageAction = 'reset') {
  const overview = view === 'overview';
  const id = activeId();
  const selectedPeriod = period;
  const type = overview ? 'all' : typeSelect.value;
  if (overview || pageAction === 'reset') {
    pageCursors = [null];
    pageIndex = 0;
    pageTotal = 0;
  } else if (pageAction === 'prev' && pageIndex > 0) {
    pageIndex -= 1;
  }
  const cursor = overview ? null : (pageCursors[pageIndex] ?? null);
  const seq = ++txRenderSeq;
  const body = $('transaction-rows');
  const pagination = $('transactions-pagination');

  if (!ledgerComplete) {
    visibleEntries = new Map();
    body.replaceChildren();
    $('transactions-description').textContent = overview ? 'Your latest income and expenses.' : '0 matching transactions';
    $('transactions-empty').textContent = 'Connect to finish downloading your complete ledger.';
    $('transactions-empty').hidden = false;
    pagination.hidden = true;
    return;
  }

  const page = await database.call('listTransactionsPage', id, {
    prefix: selectedPeriod,
    type,
    limit: overview ? 5 : PAGE_SIZE,
    cursor,
    includeTotal: !overview && cursor === null,
  });
  if (seq !== txRenderSeq || id !== activeId() || selectedPeriod !== period || (view === 'overview') !== overview || (!overview && typeSelect.value !== type)) {
    return;
  }

  if (typeof page.total === 'number') pageTotal = page.total;
  if (!overview && page.hasMore && page.nextCursor) {
    pageCursors[pageIndex + 1] = page.nextCursor;
  }

  visibleEntries = new Map(page.rows.map((entry) => [entry.id, entry]));
  const totalCount = overview ? page.rows.length : pageTotal;
  $('transactions-description').textContent = overview ? 'Your latest income and expenses.' :
    countLabel(totalCount, 'matching transaction', 'matching transactions');
  $('transactions-empty').textContent = type === 'all' ? 'No transactions in this period.' :
    `No ${type === 'income' ? 'income entries' : 'expenses'} in this period.`;
  $('transactions-empty').hidden = !!page.rows.length;

  const fragment = document.createDocumentFragment();
  for (const entry of page.rows) {
    fragment.append(transactionRow(entry, { editable: true, shortDate: !!selectedPeriod }));
  }
  body.replaceChildren(fragment);

  if (overview || totalCount <= PAGE_SIZE) {
    pagination.hidden = true;
  } else {
    const start = pageIndex * PAGE_SIZE + 1;
    const end = pageIndex * PAGE_SIZE + page.rows.length;
    $('transactions-page-info').textContent = `Showing ${start.toLocaleString()}–${end.toLocaleString()} of ${totalCount.toLocaleString()}`;
    $('transactions-prev').disabled = pageIndex === 0;
    $('transactions-next').disabled = !page.hasMore;
    pagination.hidden = false;
  }
}

async function showMatches(answerData) {
  const table = $('matches-table');
  for (const body of [...table.tBodies]) body.remove();
  const id = activeId();
  const groups = answerData.groups || [];
  let entryCount = answerData.matchCount ?? 0;
  let staleLedger = false;

  if (answerData.matches) {
    entryCount = 0;
    for (const { label, entries } of answerData.matches) {
      entryCount += entries.length;
      const body = table.createTBody();
      const heading = node('th', '', label);
      heading.scope = 'rowgroup';
      heading.colSpan = 4;
      const headingRow = node('tr', 'match-group');
      headingRow.append(heading);
      body.append(headingRow);
      if (!entries.length) {
        const blank = node('td', 'match-empty', 'No expenses recorded.');
        blank.colSpan = 4;
        body.insertRow().append(blank);
      }
      const fragment = document.createDocumentFragment();
      for (const entry of latestFirst(entries)) fragment.append(transactionRow(entry));
      body.append(fragment);
    }
    $('matches-count').textContent = countLabel(entryCount, 'transaction used in this answer', 'transactions used in this answer');
    matchesDialog.showModal();
    return;
  }

  $('matches-count').textContent = `${countLabel(entryCount, 'transaction used in this answer', 'transactions used in this answer')} · Loading…`;
  matchesDialog.showModal();

  const initialPages = await Promise.all(
    groups.map((_, groupIndex) =>
      database.call('listAnswerMatches', id, answerData.query, { groupIndex, limit: PAGE_SIZE }),
    ),
  );
  if (!matchesDialog.open || id !== activeId()) return;

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const { label } = groups[groupIndex];
    const page = initialPages[groupIndex];
    if (page.opSeq !== answerData.answeredAtOpRowid) staleLedger = true;
    const body = table.createTBody();
    const heading = node('th', '', label);
    heading.scope = 'rowgroup';
    heading.colSpan = 4;
    const headingRow = node('tr', 'match-group');
    headingRow.append(heading);
    body.append(headingRow);

    const appendPageRows = (rows) => {
      const fragment = document.createDocumentFragment();
      for (const entry of rows) fragment.append(transactionRow(entry));
      body.append(fragment);
    };

    if (!page.rows.length) {
      const blank = node('td', 'match-empty', 'No expenses recorded.');
      blank.colSpan = 4;
      body.insertRow().append(blank);
    } else {
      appendPageRows(page.rows);
    }

    if (page.hasMore && page.nextCursor) {
      let nextCursor = page.nextCursor;
      const moreRow = node('tr');
      const moreCell = node('td', 'matches-more-cell');
      moreCell.colSpan = 4;
      const moreButton = node('button', 'button secondary', `Show more (${PAGE_SIZE})`);
      moreButton.type = 'button';
      moreButton.addEventListener('click', async () => {
        moreButton.disabled = true;
        moreButton.textContent = 'Loading…';
        try {
          const nextPage = await database.call('listAnswerMatches', id, answerData.query, {
            groupIndex,
            limit: PAGE_SIZE,
            cursor: nextCursor,
          });
          moreRow.remove();
          appendPageRows(nextPage.rows);
          if (nextPage.hasMore && nextPage.nextCursor) {
            nextCursor = nextPage.nextCursor;
            moreButton.disabled = false;
            moreButton.textContent = `Show more (${PAGE_SIZE})`;
            body.append(moreRow);
          }
        } catch (error) {
          moreButton.disabled = false;
          moreButton.textContent = `Show more (${PAGE_SIZE})`;
          showNotice(error.message);
        }
      });
      moreCell.append(moreButton);
      moreRow.append(moreCell);
      body.append(moreRow);
    }
  }

  const baseLabel = countLabel(entryCount, 'transaction used in this answer', 'transactions used in this answer');
  $('matches-count').textContent = staleLedger ? `${baseLabel} · Ledger updated since this answer` : baseLabel;
}

async function renderChatContext() {
  const id = activeId();
  const selectedPeriod = period;
  const seq = ++chatCtxSeq;
  const expenseDate = await database.call('latestExpenseDate', id, selectedPeriod);
  if (seq !== chatCtxSeq || id !== activeId() || selectedPeriod !== period) return;
  const dailyPrompt = expenseDate ? `How much did I spend on ${displayDate(expenseDate, true)}?` : 'How much did I spend today?';
  const month = selectedPeriod || localDateKey().slice(0, 7);
  const previousMonth = previousMonthKey(month);
  const prompts = [dailyPrompt, 'How much did I save?', 'What did I spend the most on?'];
  if (validDate(`${previousMonth}-01`)) {
    prompts.push(`Compare ${displayMonth(month)} to ${displayMonth(previousMonth)}`);
  }
  const buttons = prompts.map((prompt) => {
    const button = node('button', 'prompt', prompt);
    button.type = 'button';
    button.dataset.question = expenseDate && prompt === dailyPrompt ? `How much did I spend on ${expenseDate}?` : prompt;
    return button;
  });
  $('chat-examples').replaceChildren(...buttons);
  $('chat-note').textContent = selectedPeriod
    ? `Spending totals default to ${displayMonth(selectedPeriod)}. Savings and top categories default to all dates.`
    : 'Questions without a date use all dates.';
}

function render() {
  if (view === 'overview') renderOverview().catch((error) => showNotice(error.message));
  renderTransactions('reset').catch((error) => showNotice(error.message));
  renderChatContext().catch((error) => showNotice(error.message));
}

function updateView() {
  view = location.hash === '#transactions' ? 'transactions' :
    location.hash === '#overview' || !location.hash ? 'overview' : view;
  const overview = view === 'overview';
  $('page-title').textContent = overview ? 'Overview' : 'Transactions';
  $('page-description').textContent = overview ? 'See what came in, what went out, and what you kept.' :
    'Review or edit the entries in your ledger.';
  $('metrics').hidden = !overview;
  $('breakdown').hidden = !overview;
  $('view-all').hidden = !overview;
  $('filter-wrap').hidden = overview;
  $('transactions-heading').textContent = overview ? 'Recent transactions' : 'All transactions';
  document.querySelectorAll('[data-view]').forEach((link) => {
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  render();
}

function renderChatMessage(message, answer) {
  const { text, detail, matches, matchCount } = answer;
  message.replaceChildren(node('p', '', text));
  if (detail) message.append(node('p', 'message-detail', detail));
  const hasMatches = (matchCount && matchCount > 0) || matches?.some(({ entries }) => entries.length);
  if (hasMatches) {
    const button = node('button', 'button secondary match-button', 'View matching transactions');
    button.type = 'button';
    button.setAttribute('aria-haspopup', 'dialog');
    button.addEventListener('click', () => showMatches(answer).catch((error) => showNotice(error.message)));
    message.append(button);
  }
}

function appendChatMessage(kind, answer) {
  const message = node('div', `chat-message ${kind}-message`);
  renderChatMessage(message, answer);
  chatLog.append(message);
  return message;
}

async function askQuestion(question) {
  if (!ready || !ledgerComplete) { showNotice('Finish the initial ledger download before asking questions.'); return; }
  const input = question.trim();
  if (!input) return;

  const ledgerId = activeId();
  const selectedMonth = period;
  const askedAt = new Date();
  appendChatMessage('user', { text: input });
  const reply = appendChatMessage('assistant', { text: 'Checking your transactions…' });
  questionInput.value = '';
  chatLog.scrollTop = chatLog.scrollHeight;

  let answer;
  try {
    answer = await database.call('answerLight', ledgerId, input, selectedMonth, askedAt.toISOString());
  } catch (error) {
    console.error('Ledger chat failed to answer.', error);
    answer = { text: 'I couldn’t answer that question. Refresh the page and try again.' };
  }

  // A ledger switch clears the chat, including any answers that are still loading.
  if (reply.isConnected) {
    renderChatMessage(reply, answer);
    chatLog.scrollTop = chatLog.scrollHeight;
  }
}

function resetChat() {
  chatLog.replaceChildren();
  appendChatMessage('assistant', {
    text: `You’re using ${mode === 'personal' ? 'your personal ledger' : 'the sample ledger'}. Ask about spending, savings, or how two months compare.`,
  });
  questionInput.value = '';
}

function updateFormCategories(selected) {
  const categories = fields.type.value === 'income' ? incomeCategories : expenseCategories;
  fields.category.replaceChildren(...categories.map(({ name }) => new Option(name, name)));
  if (selected) fields.category.value = selected;
}

function openTransaction(entry) {
  transactionForm.reset();
  $('transaction-error').hidden = true;
  editingId = entry?.id ?? null;
  editingBaseline = entry ? structuredClone(entry) : null;
  $('delete-transaction').hidden = !entry;
  $('dialog-title').textContent = entry ? 'Edit transaction' : 'Add transaction';
  $('dialog-ledger').textContent = activeLedgerName || modes[mode];
  const today = localDateKey();
  fields.date.value = entry?.date ?? (period && !today.startsWith(period) ? `${period}-01` : today);
  fields.type.value = entry?.type ?? 'expense';
  fields.description.value = entry?.description ?? '';
  fields.amount.value = entry ? (entry.amountCents / 100).toFixed(2) : '';
  updateFormCategories(entry?.category);
  transactionDialog.showModal();
}

function showFormError(message) {
  $('transaction-error').textContent = message;
  $('transaction-error').hidden = false;
}

async function refreshLedger({ reselect = false, render: shouldRender = true } = {}) {
  const id = activeId();
  const status = await database.call('status', id);
  if (id !== activeId()) return;
  ledgerComplete = !status.owner || !!status.ready;
  questionInput.disabled = !ledgerComplete;
  $('chat-form').querySelector('[type="submit"]').disabled = !ledgerComplete;
  await syncPeriods(reselect);
  if (id !== activeId()) return;
  if (shouldRender) render();
  activeLedgerName = status.name;
  if (mode === 'personal') modeSelect.querySelector('[value="personal"]').textContent = status.name;
  const visibleCount = status.visible ?? status.records;
  $('pending-status').textContent = id === 'sample' ? 'Demo entries are separate from your money.' :
    `${status.pending} ${status.owner ? 'pending upload' : 'saved local changes'} · ${countLabel(visibleCount, 'transaction', 'transactions')}`;
}

async function commitTransaction(method, args, message, date) {
  const submit = transactionForm.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    await database.call(method, activeId(), ...args);
    if (date && period) period = date.slice(0, 7);
    if (date && typeSelect.value !== 'all') typeSelect.value = 'all';
    transactionDialog.close();
    await refreshLedger();
    sync.schedule();
    database.call('checkpoint', activeId()).catch(() => showNotice('Saved successfully. A local checkpoint could not be created; export a backup.'));
    showNotice(message);
  } catch (error) { showFormError(error.message); }
  finally { submit.disabled = false; }
}

transactionForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const entry = {
    id: editingId ?? crypto.randomUUID(),
    date: fields.date.value,
    description: fields.description.value.trim(),
    category: fields.category.value,
    type: fields.type.value,
    amountCents: amountInCents(fields.amount.value),
  };
  if (!entry.description || !entry.amountCents || !validDate(entry.date)) {
    showFormError('Enter a description, a valid date, and a positive amount with up to two decimal places.');
    return;
  }
  commitTransaction('save', [entry, !!editingId, editingBaseline], editingId ? 'Transaction updated.' : 'Transaction added.', entry.date);
});

$('delete-transaction').addEventListener('click', () => {
  if (window.confirm('Delete this transaction?')) {
    commitTransaction('remove', [editingId], 'Transaction deleted. You can restore it in Data & sync.');
  }
});
$('add-transaction').addEventListener('click', () => { if (ready) openTransaction(); });
$('close-dialog').addEventListener('click', () => transactionDialog.close());
$('cancel-dialog').addEventListener('click', () => transactionDialog.close());
fields.type.addEventListener('change', () => updateFormCategories());
$('transaction-rows').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-entry-id]');
  if (!button) return;
  const entryId = button.dataset.entryId;
  const entry = visibleEntries.get(entryId) ?? await database.call('getTransaction', activeId(), entryId);
  if (entry) openTransaction(entry);
});
$('transactions-prev').addEventListener('click', () => {
  if (pageIndex > 0) renderTransactions('prev').catch((error) => showNotice(error.message));
});
$('transactions-next').addEventListener('click', () => {
  if (pageCursors[pageIndex + 1]) {
    pageIndex += 1;
    renderTransactions('next').catch((error) => showNotice(error.message));
  }
});
let chatWarmupStarted = false;
function warmUpChat() {
  if (!ready || chatWarmupStarted) return;
  chatWarmupStarted = true;
  database.call('preloadChat').catch(() => { chatWarmupStarted = false; });
}
questionInput.addEventListener('focus', warmUpChat, { passive: true });
$('chat-examples').addEventListener('pointerdown', warmUpChat, { passive: true });
$('chat-form').addEventListener('submit', (event) => {
  event.preventDefault();
  askQuestion(questionInput.value);
  questionInput.focus();
});
$('chat-examples').addEventListener('click', (event) => {
  const button = event.target.closest('[data-question]');
  if (button) askQuestion(button.dataset.question);
});
periodSelect.addEventListener('change', () => {
  period = periodSelect.value;
  render();
});
typeSelect.addEventListener('change', () => { renderTransactions('reset').catch((error) => showNotice(error.message)); });
modeSelect.addEventListener('change', async () => {
  mode = modeSelect.value;
  try {
    localStorage.setItem(preferencesKey, JSON.stringify(mode));
  } catch {
    showNotice('This browser couldn’t remember your ledger selection.');
  }
  try {
    await database.call('setMode', mode);
    typeSelect.value = 'all';
    await refreshLedger({ reselect: true });
  } catch (error) { showNotice(error.message); return; }
  resetChat();
  sync.select(activeId());
});
window.addEventListener('hashchange', updateView);

async function selectPersonal(id) {
  await database.call('selectPersonal', id);
  personalId = id; mode = 'personal'; modeSelect.value = mode;
  typeSelect.value = 'all';
  await refreshLedger({ reselect: true });
  resetChat();
  sync.select(activeId());
}

async function start() {
  $('add-transaction').disabled = true; modeSelect.disabled = true;
  try {
    // Never silently replace malformed legacy data with an empty ledger.
    const legacy = (key) => {
      const raw = localStorage.getItem(key);
      if (raw === null) return null;
      const value = JSON.parse(raw);
      if (!Array.isArray(value)) throw new Error('The old browser ledger is damaged. Its original data has been kept.');
      return value;
    };
    let migration;
    try { migration = { sample: legacy(ledgerKey('sample')) ?? expandSampleLedger(legacy(legacySampleKey)), personal: legacy(ledgerKey('personal')) ?? [], mode }; }
    catch (error) { migration = { migrationError: error.message }; }
    const initial = await database.call('initialize', migration);
    mode = initial.mode; personalId = initial.personalId; modeSelect.value = mode;
    sync = new SyncClient(database, account, config, async (id) => { if (id === activeId()) await refreshLedger(); });
    sync.addEventListener('status', () => { $('sync-status').textContent = sync.message; });
    setupDataPanel({ database, account, sync, config, activeId, selectPersonal, refreshLedger, showNotice });
    await refreshLedger({ reselect: true, render: false }); resetChat(); updateView();
    ready = true; $('add-transaction').disabled = false; modeSelect.disabled = false;
    $('data-sync').disabled = false; $('startup-status').hidden = true;
    sync.select(activeId());
    account.addEventListener('change', () => sync.sync());
    account.initialize().catch((error) => showNotice(`Google sign-in is unavailable: ${error.message}`));
    database.call('checkpoint', activeId()).catch(() => {});
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./service-worker.js', { scope: './' }).then(async (registration) => {
        if (!navigator.serviceWorker.controller) await navigator.serviceWorker.ready;
        $('offline-status').textContent = 'Available offline after this page finishes saving';
        const worker = registration.active;
        if (worker) $('offline-status').textContent = 'Offline app is ready';
      }).catch(() => { $('offline-status').textContent = 'Offline app cache unavailable · ledger is saved'; });
    }
  } catch (error) {
    $('startup-status').replaceChildren(node('strong', '', 'Couldn’t open your local ledger'), node('p', '', error.message));
    const retry = node('button', 'button secondary', 'Retry'); retry.type = 'button'; retry.addEventListener('click', () => location.reload());
    $('startup-status').append(retry);
    $('sync-status').textContent = 'Database unavailable';
  }
}
start();
