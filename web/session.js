import {
  amountInCents, countLabel, displayDate, displayMonth, expenseCategories,
  formatCentsDecimal, incomeCategories, localDateKey, money, previousMonthKey, validDate,
} from './ledger.js';
import { CSV_IMPORT_DEVICE_ID, formatByteSize, formatCount } from './data/formats.js';
import { clockTimestampMs, validateEntry } from './data/protocol.js';

const CHANGE_ACTION_LABELS = { put: 'Edit', delete: 'Delete', restore: 'Restore' };

function formatOperationChange(change) {
  const actionLabel = CHANGE_ACTION_LABELS[change?.kind] || 'Restore';
  const details = Object.entries(change?.fields || {}).map(([key, value]) => {
    if (key === 'amountCents') return money(value);
    if (value && typeof value === 'object') return `${value.type} · ${value.category}`;
    return value;
  }).join(' · ');
  const timestampMs = clockTimestampMs(change?.clock) || Date.parse(change?.received_at) || 0;
  return { actionLabel, details, timestampMs };
}

/** Pure, DOM-free application state controller coordinating SQLite worker RPCs, chat, and local transfers. */
export class WorkspaceSession extends EventTarget {
  #viewSeq = 0;
  #switchSeq = 0;
  #matchesSeq = 0;
  #chatWarmupStarted = false;
  #pageCursors = [null];
  #pageIndex = 0;
  #pageTotal = 0;

  constructor({
    database,
    readLegacyStorage = null,
    now = () => new Date(),
    uuid = () => crypto.randomUUID(),
    pageSize = 100,
  } = {}) {
    super();
    this.database = database;
    this.readLegacyStorage = readLegacyStorage;
    this.now = now;
    this.uuid = uuid;
    this.pageSize = pageSize;

    this.mode = 'sample';
    this.personalId = 'personal';
    this.personalLedgerName = 'My ledger';
    this.activeLedgerName = 'Sample ledger';
    this.period = '';
    this.months = [];
    this.view = 'overview';
    this.typeFilter = 'all';
    this.ready = false;
    this.switching = false;
    this.status = null;
    this.summary = null;
    this.goals = [];
    this.alertThresholdPct = 80;
    this.overviewAlert = null;
    this.lastSaveAlert = null;
    this.visibleEntries = new Map();
    this.transactionsPage = { rows: [], total: 0, pageIndex: 0, hasMore: false, pageSize: this.pageSize };
    this.chatContext = { prompts: [], note: 'Questions without a date use all dates.' };
    this.importState = { status: 'idle' };
    this.matchesView = null;
  }

  get activeId() { return this.mode === 'sample' ? 'sample' : this.personalId; }
  get interactive() { return this.ready && !this.switching; }
  #db(method, ...args) { return this.database.call(method, args); }
  #emit(type, detail) { this.dispatchEvent(detail === undefined ? new Event(type) : new CustomEvent(type, { detail })); }
  #emitNotice(message) { this.#emit('notice', { message }); }
  #emitChange() { this.#emit('change'); }

  #buildChatContext(expenseDate) {
    const selectedPeriod = this.period;
    const latestMonth = this.months[0] || localDateKey(this.now()).slice(0, 7);
    const primaryMonth = selectedPeriod || latestMonth;
    const secondaryMonth = previousMonthKey(primaryMonth);
    const [primaryLabel, secondaryLabel] = [displayMonth(primaryMonth), displayMonth(secondaryMonth)];
    return {
      prompts: [
        {
          label: expenseDate ? `Spending on ${displayDate(expenseDate)}` : `Cashflow ${primaryLabel}`,
          question: expenseDate ? `How much did I spend on ${expenseDate}?` : `total cashflow ${primaryMonth}`,
        },
        { label: `${primaryLabel} vs ${secondaryLabel}`, question: `compare cashflow ${primaryMonth} vs ${secondaryMonth}` },
        { label: 'Highest expense', question: 'max expense' },
        { label: 'Can I afford $500?', question: 'feasible $500' },
        { label: 'Check alert', question: 'alert' },
        { label: 'Commands', question: 'help' },
      ],
      note: selectedPeriod
        ? `Type "help" for all commands · Undated spending uses ${displayMonth(selectedPeriod)}.`
        : 'Type "help" for all commands (record entries, totals, comparisons, goals, feasibility, alerts).',
    };
  }

  #applyPage(page, pageIndex, limit) {
    this.#pageIndex = pageIndex;
    if (page.total !== undefined) this.#pageTotal = page.total;
    this.#pageCursors[pageIndex + 1] = page.hasMore ? page.nextCursor : null;
    this.visibleEntries = new Map(page.rows.map((entry) => [entry.id, entry]));
    this.transactionsPage = {
      rows: page.rows,
      total: this.#pageTotal,
      pageIndex,
      hasMore: Boolean(page.hasMore),
      pageSize: limit,
    };
  }

  async #loadWorkspace({ reselect = false, selectRecordedIfEmpty = false, emit = true, seq = ++this.#viewSeq } = {}) {
    const id = this.activeId;
    const view = this.view;
    const todayIso = localDateKey(this.now());
    const currentMonth = todayIso.slice(0, 7);
    const snapshot = await this.#db('workspaceSnapshot', id, {
      currentMonth,
      todayIso,
      period: this.period,
      reselect,
      selectRecordedIfEmpty,
      view,
      typeFilter: this.typeFilter,
      pageSize: this.pageSize,
    });
    if (seq !== this.#viewSeq || id !== this.activeId) return null;

    this.status = snapshot.status;
    this.activeLedgerName = snapshot.status.name;
    if (id === this.personalId) this.personalLedgerName = snapshot.status.name;
    this.months = snapshot.months;
    this.period = snapshot.period;
    this.goals = snapshot.goals ?? [];
    this.alertThresholdPct = snapshot.alertThresholdPct ?? 80;
    this.overviewAlert = snapshot.overviewAlert ?? null;
    this.#pageCursors = [null];
    this.#applyPage(snapshot.transactionsPage, 0, view === 'overview' ? 5 : this.pageSize);
    this.chatContext = this.#buildChatContext(snapshot.latestExpenseDate);
    if (view === 'overview') this.summary = snapshot.summary;
    if (emit) this.#emitChange();
    return snapshot;
  }

  async loadTransactions(pageAction = 'reset') {
    const id = this.activeId;
    const overview = this.view === 'overview';
    const selectedPeriod = this.period;
    const selectedType = overview ? 'all' : this.typeFilter;
    const seq = ++this.#viewSeq;

    let nextIndex = this.#pageIndex;
    if (pageAction === 'reset' || overview) nextIndex = 0;
    else if (pageAction === 'next' && this.#pageCursors[this.#pageIndex + 1]) nextIndex = this.#pageIndex + 1;
    else if (pageAction === 'prev' && this.#pageIndex > 0) nextIndex = this.#pageIndex - 1;

    const cursor = nextIndex === 0 ? null : this.#pageCursors[nextIndex];
    const limit = overview ? 5 : this.pageSize;
    const page = await this.#db('listTransactionsPage', id, {
      prefix: selectedPeriod, type: selectedType, limit, cursor, includeTotal: nextIndex === 0,
    });
    if (seq !== this.#viewSeq || id !== this.activeId || selectedPeriod !== this.period) return;
    if (nextIndex === 0) this.#pageCursors = [null];
    this.#applyPage(page, nextIndex, limit);
  }

  async #afterMutation({ checkpoint = false, notice = null, reselect = false, selectRecordedIfEmpty = false } = {}) {
    await this.#loadWorkspace({ reselect, selectRecordedIfEmpty });
    if (checkpoint) {
      this.#db('checkpoint', this.activeId).catch(() => {
        this.#emitNotice('Saved successfully. A local checkpoint could not be created; export a backup.');
      });
    }
    if (notice) this.#emitNotice(notice);
    this.#emit('data-change');
  }

  async start({ initialView = 'overview' } = {}) {
    this.view = initialView === 'transactions' ? 'transactions' : 'overview';
    let initial = await this.#db('bootState');
    if (!initial.initialized) {
      let migration;
      try {
        migration = this.readLegacyStorage?.() ?? {};
      } catch (error) {
        migration = { migrationError: error.message };
      }
      initial = await this.#db('initialize', migration);
    }
    this.mode = initial.mode;
    this.personalId = initial.personalId;
    if (initial.personalLedgerName) this.personalLedgerName = initial.personalLedgerName;
    await this.#loadWorkspace({ reselect: true, emit: false });
    this.ready = true;
    this.#emit('chat-reset');
    this.#emitChange();
    this.#db('checkpoint', this.activeId).catch(() => {});
  }

  async setView(nextView) {
    this.view = nextView === 'transactions' ? 'transactions' : 'overview';
    if (!this.interactive) return;
    await this.#loadWorkspace();
  }

  async setPeriod(nextPeriod) {
    if (!this.interactive) return;
    this.period = nextPeriod || '';
    await this.#loadWorkspace();
  }

  async setTypeFilter(nextType) {
    if (!this.interactive) return;
    this.typeFilter = ['all', 'income', 'expense'].includes(nextType) ? nextType : 'all';
    await this.loadTransactions('reset');
    this.#emitChange();
  }

  async goToPage(direction) {
    if (!this.interactive) return;
    if (direction === 'prev' && this.#pageIndex > 0) { await this.loadTransactions('prev'); this.#emitChange(); }
    else if (direction === 'next' && this.#pageCursors[this.#pageIndex + 1]) { await this.loadTransactions('next'); this.#emitChange(); }
  }

  async #switchLedger({ mode, personalId, dbMethod = null, dbArg, emitDataChange = false, selectRecordedIfEmpty = false }) {
    const switchSeq = ++this.#switchSeq;
    const viewSeq = ++this.#viewSeq;
    const prev = { mode: this.mode, personalId: this.personalId, typeFilter: this.typeFilter, period: this.period };
    this.closeAnswerMatches();
    this.switching = true;
    this.mode = mode;
    if (personalId !== undefined) this.personalId = personalId;
    this.typeFilter = 'all';
    this.period = mode === 'personal' ? localDateKey(this.now()).slice(0, 7) : '';
    this.visibleEntries = new Map();
    this.#emitChange();
    try {
      if (dbMethod) await this.#db(dbMethod, dbArg);
      if (switchSeq !== this.#switchSeq) return;
      const loadedView = this.view;
      await this.#loadWorkspace({ reselect: true, emit: false, selectRecordedIfEmpty, seq: viewSeq });
      if (switchSeq !== this.#switchSeq) return;
      if (this.view !== loadedView) {
        await this.#loadWorkspace({ reselect: false, emit: false, seq: ++this.#viewSeq });
        if (switchSeq !== this.#switchSeq) return;
      }
      this.#emit('chat-reset');
      if (emitDataChange) this.#emit('data-change');
    } catch (error) {
      if (switchSeq === this.#switchSeq) {
        this.mode = prev.mode;
        this.personalId = prev.personalId;
        this.typeFilter = prev.typeFilter;
        this.period = prev.period;
      }
      throw error;
    } finally {
      if (switchSeq === this.#switchSeq) { this.switching = false; this.#emitChange(); }
    }
  }

  selectMode(nextMode) {
    if (!this.ready) return Promise.resolve();
    const mode = nextMode === 'personal' ? 'personal' : 'sample';
    return this.#switchLedger({ mode, dbMethod: 'setMode', dbArg: mode });
  }

  selectPersonal(id, { selectRecordedIfEmpty = false } = {}) {
    if (!this.ready) return Promise.resolve();
    return this.#switchLedger({ mode: 'personal', personalId: id, dbMethod: 'selectPersonal', dbArg: id, emitDataChange: true, selectRecordedIfEmpty });
  }

  async getTransaction(entryId) {
    if (!this.interactive) return null;
    return this.visibleEntries.get(entryId) ?? await this.#db('getTransaction', this.activeId, entryId);
  }

  createTransactionDraft(entry = null) {
    const today = localDateKey(this.now());
    const type = entry?.type === 'income' ? 'income' : 'expense';
    const categories = type === 'income' ? incomeCategories : expenseCategories;
    return {
      id: entry?.id ?? null,
      isEdit: Boolean(entry),
      baseline: entry ? structuredClone(entry) : null,
      canDelete: Boolean(entry),
      title: entry ? 'Edit transaction' : 'Add transaction',
      ledgerName: this.activeLedgerName || (this.mode === 'personal' ? 'My ledger' : 'Sample ledger'),
      date: entry?.date ?? (this.period && !today.startsWith(this.period) ? `${this.period}-01` : today),
      type,
      category: entry?.category ?? categories[0].name,
      description: entry?.description ?? '',
      amount: entry ? formatCentsDecimal(entry.amountCents) : '',
    };
  }

  validateTransactionDraft(draft) {
    const id = draft?.id ?? this.uuid();
    const date = String(draft?.date ?? '').trim();
    const description = String(draft?.description ?? '').trim();
    const type = String(draft?.type ?? '');
    const category = String(draft?.category ?? '');
    const amountCents = typeof draft?.amountCents === 'number'
      ? draft.amountCents
      : amountInCents(String(draft?.amount ?? ''));
    if (!description || !amountCents || !validDate(date)) {
      throw new Error('Enter a description, a valid date, and a positive amount with up to two decimal places.');
    }
    return validateEntry({ id, date, description, type, category, amountCents });
  }

  async saveTransactionDraft(draft, { isEdit = Boolean(draft?.isEdit), baseline = draft?.baseline ?? null } = {}) {
    const entry = this.validateTransactionDraft(draft);
    await this.saveTransaction(entry, { isEdit, baseline });
    return entry;
  }

  async saveTransaction(entry, { isEdit = false, baseline = null } = {}) {
    const saved = await this.#db('save', this.activeId, entry, isEdit, baseline);
    if (entry.date && this.period) this.period = entry.date.slice(0, 7);
    if (entry.date && this.typeFilter !== 'all') this.typeFilter = 'all';
    await this.#afterMutation({ checkpoint: true, notice: isEdit ? 'Transaction updated.' : 'Transaction added.' });
    this.lastSaveAlert = entry.type === 'expense' ? this.overviewAlert : null;
    if (entry.type === 'expense' && this.overviewAlert && (this.overviewAlert.severity === 'critical' || this.overviewAlert.severity === 'warning')) {
      this.#emit('overspending-alert', { alert: this.overviewAlert });
    }
    return saved;
  }

  async createGoal({ name, targetAmount, savedAmount = '', deadline }) {
    const cleanName = String(name ?? '').trim();
    const targetCents = amountInCents(String(targetAmount ?? ''));
    const savedCents = String(savedAmount ?? '').trim() ? amountInCents(String(savedAmount)) : 0;
    const cleanDeadline = String(deadline ?? '').trim();
    const todayIso = localDateKey(this.now());
    if (!cleanName || !targetCents || !validDate(cleanDeadline)) {
      throw new Error('Enter a goal name, a positive target amount, and a valid deadline date.');
    }
    if (cleanDeadline <= todayIso) {
      throw new Error(`Choose a deadline after today (${todayIso}).`);
    }
    const goal = await this.#db('createGoal', this.activeId, {
      name: cleanName,
      targetCents,
      savedCents,
      deadline: cleanDeadline,
    });
    await this.#afterMutation({ notice: `Savings goal "${cleanName}" added.` });
    return goal;
  }

  async contributeGoal(idOrName, amount) {
    const cents = typeof amount === 'number' ? amount : amountInCents(String(amount ?? ''));
    if (!cents) throw new Error('Enter a positive contribution amount.');
    const updated = await this.#db('contributeGoal', this.activeId, idOrName, cents);
    if (!updated) throw new Error('Savings goal not found.');
    await this.#afterMutation({ notice: `Added ${money(cents)} toward "${updated.name}".` });
    return updated;
  }

  async deleteGoal(idOrName) {
    const removed = await this.#db('deleteGoal', this.activeId, idOrName);
    if (!removed) throw new Error('Savings goal not found.');
    await this.#afterMutation({ notice: `Deleted goal "${removed.name}".` });
    return removed;
  }

  async setAlertThreshold(thresholdPct) {
    const pct = await this.#db('setAlertThreshold', this.activeId, thresholdPct);
    await this.#afterMutation({ notice: `Overspending warning threshold set to ${pct}%.` });
    return pct;
  }

  async removeTransaction(recordId) {
    await this.#db('remove', this.activeId, recordId);
    await this.#afterMutation({ checkpoint: true, notice: 'Transaction deleted. You can restore it in Data & backups.' });
  }

  async restoreTransaction(recordId) { await this.#db('restore', this.activeId, recordId); await this.#afterMutation(); }
  async reapplyAmount(recordId, amountCents) { await this.#db('reapplyAmount', this.activeId, recordId, amountCents); await this.#afterMutation(); }

  warmUpChat() {
    if (!this.ready || this.#chatWarmupStarted) return Promise.resolve();
    this.#chatWarmupStarted = true;
    return this.#db('preloadChat').catch(() => { this.#chatWarmupStarted = false; });
  }

  async askQuestion(rawInput, askedAt = this.now()) {
    if (!this.ready) return null;
    const input = String(rawInput ?? '').trim();
    if (!input) return null;
    try {
      const answer = await this.#db('answer', this.activeId, input, this.period, askedAt.toISOString());
      if (answer?.dataChanged) {
        await this.#afterMutation({ checkpoint: true });
      }
      return answer;
    } catch (error) {
      return { text: error?.message || 'I couldn’t answer that question. Refresh the page and try again.' };
    }
  }

  async openAnswerMatches(answerData) {
    const id = this.activeId;
    const seq = ++this.#matchesSeq;
    const groups = answerData?.groups || [];
    const baseLabel = countLabel(answerData?.matchCount ?? 0, 'transaction used in this answer', 'transactions used in this answer');
    const emptyGroupText = answerData?.emptyLabel || 'No transactions recorded.';
    this.matchesView = {
      status: 'loading',
      seq,
      answerData,
      ledgerId: id,
      baseLabel,
      headerText: `${baseLabel} · Loading…`,
      emptyGroupText,
      staleLedger: false,
      groups: [],
    };
    this.#emit('matches-change');

    let initialPages;
    try {
      initialPages = await Promise.all(
        groups.map((_, groupIndex) => this.#db('listAnswerMatches', id, answerData.query, { groupIndex, limit: this.pageSize, cursor: null, includeTotal: false })),
      );
    } catch (error) {
      if (seq === this.#matchesSeq) {
        this.matchesView = null;
        this.#emit('matches-change');
      }
      throw error;
    }
    if (seq !== this.#matchesSeq || id !== this.activeId) return null;

    let staleLedger = false;
    const mappedGroups = groups.map(({ label }, groupIndex) => {
      const page = initialPages[groupIndex];
      if (page.opSeq !== answerData.answeredAtOpRowid) staleLedger = true;
      return {
        groupIndex,
        label,
        rows: page.rows,
        hasMore: Boolean(page.hasMore && page.nextCursor),
        nextCursor: page.nextCursor ?? null,
        loadingMore: false,
      };
    });
    this.matchesView = {
      status: 'ready',
      seq,
      answerData,
      ledgerId: id,
      baseLabel,
      headerText: staleLedger ? `${baseLabel} · Ledger updated since this answer` : baseLabel,
      emptyGroupText,
      staleLedger,
      groups: mappedGroups,
    };
    this.#emit('matches-change');
    return this.matchesView;
  }

  async loadMoreAnswerMatches(groupIndex) {
    const mv = this.matchesView;
    if (!mv || mv.status !== 'ready') return null;
    const group = mv.groups[groupIndex];
    if (!group || !group.hasMore || !group.nextCursor || group.loadingMore) return null;
    const { seq, ledgerId, answerData, baseLabel } = mv;
    group.loadingMore = true;
    this.#emit('matches-change');

    let nextPage;
    try {
      nextPage = await this.#db('listAnswerMatches', ledgerId, answerData.query, {
        groupIndex, limit: this.pageSize, cursor: group.nextCursor, includeTotal: false,
      });
    } catch (error) {
      if (this.matchesView?.seq === seq) {
        group.loadingMore = false;
        this.#emit('matches-change');
      }
      throw error;
    }
    if (this.matchesView?.seq !== seq || ledgerId !== this.activeId) return null;

    group.rows = [...group.rows, ...nextPage.rows];
    group.hasMore = Boolean(nextPage.hasMore && nextPage.nextCursor);
    group.nextCursor = group.hasMore ? nextPage.nextCursor : null;
    group.loadingMore = false;
    if (nextPage.opSeq !== answerData.answeredAtOpRowid) {
      mv.staleLedger = true;
      mv.headerText = `${baseLabel} · Ledger updated since this answer`;
    }
    this.#emit('matches-change');
    return nextPage;
  }

  closeAnswerMatches() {
    this.#matchesSeq += 1;
    if (!this.matchesView) return;
    this.matchesView = null;
    this.#emit('matches-change');
  }

  async loadDataPanelState() {
    const id = this.activeId;
    const { status, history, checkpoints, ledgers } = await this.#db('dataPanelSnapshot', id);
    const otherLedgers = ledgers
      .filter((item) => item.id !== 'sample' && item.id !== 'personal')
      .map((item) => ({
        ...item,
        isActive: item.id === id,
        canOpen: item.id !== id,
        canDelete: Boolean(item.isRecovered),
      }));
    const historyItems = history.changes.map((change) => {
      const decoded = formatOperationChange(change);
      const currentAmount = history.currentAmounts?.[change.recordId];
      const canReapplyAmount = currentAmount !== undefined
        && Boolean(change.fields?.amountCents)
        && currentAmount !== change.fields.amountCents;
      return {
        title: `${decoded.actionLabel} · ${decoded.details || change.recordId}`,
        sourceLabel: change.deviceId === status.deviceId
          ? 'This device'
          : change.deviceId === CSV_IMPORT_DEVICE_ID
            ? 'CSV import'
            : `Device ${change.deviceId.slice(0, 8)}`,
        timestampMs: decoded.timestampMs,
        canReapplyAmount,
        recordId: change.recordId,
        reapplyAmountCents: canReapplyAmount ? change.fields.amountCents : null,
      };
    });
    return {
      id,
      status,
      canReturnToLocal: Boolean(status.isRecovered),
      otherLedgers,
      checkpoints,
      deleted: history.deleted,
      historyItems,
    };
  }

  async checkIntegrity() {
    const check = await this.#db('integrityCheck');
    this.#emitNotice(`Database integrity OK (${check.pages} SQLite pages verified).`);
    return check;
  }

  exportFile(options = {}, id = this.activeId) {
    return this.#db('exportFile', id, options);
  }

  async #syncImportTarget(targetId, { switchedInDb = false, notice = null } = {}) {
    if (switchedInDb) {
      await this.#switchLedger({ mode: 'personal', personalId: targetId, emitDataChange: true, selectRecordedIfEmpty: true });
      if (notice) this.#emitNotice(notice);
      return;
    }
    if (this.mode === 'sample' || this.activeId !== targetId) {
      await this.selectPersonal(targetId, { selectRecordedIfEmpty: true });
      if (notice) this.#emitNotice(notice);
      return;
    }
    await this.#afterMutation({ selectRecordedIfEmpty: true, notice });
  }

  async inspectImportFile(buffer, { fileName = '', fileSize = buffer?.byteLength ?? 0, passphrase = '' } = {}) {
    this.importState = { status: 'idle' };
    try {
      const staged = await this.database.call(
        'stageImport',
        [buffer, { passphrase, targetId: this.activeId, fileName, fileSize }],
        { transfer: [buffer] },
      );
      this.importState = staged;
      return this.importState;
    } catch (error) {
      this.importState = { status: 'idle' };
      throw error;
    }
  }

  async unlockImport(passphrase) {
    if (this.importState.status !== 'locked') throw new Error('Choose a file to import first.');
    const staged = await this.#db('unlockImport', this.importState.stageId, passphrase);
    this.importState = staged;
    return this.importState;
  }

  /** Returns a uniform step view-model (`select` | `unlock` | `review`) for the import dialog. */
  getImportStep(staged = this.importState) {
    if (!staged || staged.status === 'idle') {
      return { step: 'select', submitLabel: 'Open file', lockMessage: '' };
    }
    if (staged.status === 'locked') {
      return { step: 'unlock', submitLabel: 'Unlock file', lockMessage: staged.lockMessage || '' };
    }

    const { kind, preview, mergeError, switchesFromSample, fileSize, sourceName, exportedAt, totalOps } = staged;

    if (kind === 'csv') {
      return {
        step: 'review',
        kind: 'csv',
        title: 'Review CSV import',
        subtitle: 'Confirm adding these rows without duplicating transactions already on this device.',
        stats: [
          {
            label: 'Source',
            value: sourceName,
            detail: exportedAt ? `Exported ${new Date(exportedAt).toLocaleString()}` : formatByteSize(fileSize),
          },
          {
            label: 'Parsed rows',
            value: formatCount(preview.totalRows),
            detail: preview.skipped ? `${formatCount(preview.skipped)} invalid rows skipped` : 'All rows valid',
          },
          {
            label: 'New transactions',
            value: formatCount(preview.newRows),
            detail: `Target: ${preview.targetName}`,
          },
          {
            label: 'Already on device',
            value: formatCount(preview.alreadyImported),
            detail: 'Skipped automatically',
          },
        ],
        warnings: switchesFromSample
          ? [`Sample ledger stays untouched. Importing adds these transactions to ${preview.targetName} and switches you there.`]
          : [],
        notes: preview.newRows === 0
          ? ['No new CSV transactions to import — all rows are already on this device.']
          : [],
        actions: {
          secondary: null,
          primary: {
            mode: 'csv',
            label: `Import into ${preview.targetName}`,
            busyText: 'Importing…',
            disabled: preview.newRows === 0,
            tracksProgress: true,
            initialProgressText: this.formatImportProgress({ phase: 'starting' }),
          },
        },
      };
    }

    const stats = [
      {
        label: 'Source ledger',
        value: sourceName,
        detail: exportedAt ? `Exported ${new Date(exportedAt).toLocaleString()}` : '',
      },
      {
        label: 'Backup file',
        value: formatByteSize(fileSize),
        detail: `${totalOps} recorded changes`,
      },
    ];
    if (preview) {
      stats.push(
        {
          label: 'New changes to apply',
          value: String(preview.newOps),
          detail: `${preview.newRecords} added · ${preview.updatedRecords} updated`,
        },
        {
          label: 'Already on this device',
          value: String(preview.duplicateOps),
          detail: 'Skipped automatically',
        },
      );
    }

    const warnings = [];
    if (switchesFromSample && !mergeError && preview) {
      warnings.push(`Sample ledger stays untouched. Merging applies changes to ${preview.targetName} and switches you there.`);
    }
    if (mergeError) warnings.push(mergeError);
    else if (preview && !preview.sharesHistory) {
      warnings.push('No shared edit history with this ledger — merging combines transactions from both without deleting existing entries.');
    }

    return {
      step: 'review',
      kind: 'backup',
      title: 'Review backup',
      subtitle: 'Merge new changes into your personal ledger or open this backup as a separate ledger.',
      stats,
      warnings,
      notes: preview && preview.newOps === 0 ? ['Already up to date — no new changes to merge.'] : [],
      actions: {
        secondary: { mode: 'separate', label: 'Open as separate ledger' },
        primary: preview
          ? {
            mode: 'merge',
            label: `Merge into ${preview.targetName}`,
            busyText: 'Merging…',
            disabled: preview.newOps === 0,
            tracksProgress: false,
            initialProgressText: '',
          }
          : null,
      },
    };
  }

  formatImportProgress(progress) {
    if (progress?.phase === 'starting') return 'Importing CSV…';
    return progress?.phase === 'importing'
      ? `Importing CSV… ${formatCount(progress.done)} of ${formatCount(progress.total)}`
      : 'Reading CSV…';
  }

  async commitImport(mode = 'auto', { onProgress } = {}) {
    if (this.importState.status !== 'ready') throw new Error('Open the file again before importing.');
    const { stageId, kind, preview, mergeError } = this.importState;
    if (kind === 'backup' && mode === 'merge' && !preview) {
      throw new Error(mergeError || 'Merge preview is unavailable.');
    }
    const targetId = preview?.targetId ?? null;
    const result = await this.database.call('commitImport', [stageId, { mode, targetId }], { onProgress });

    if (result.status === 'partial') {
      if (result.preview) {
        this.importState = { ...this.importState, preview: result.preview };
      }
      if (result.applied > 0) {
        await this.#syncImportTarget(result.targetLedgerId || targetId, { switchedInDb: false }).catch(() => {});
      }
      const error = new Error(result.error);
      error.partialImport = result.partialImport;
      throw error;
    }

    this.importState = { status: 'idle' };
    if (result.dataChanged) {
      await this.#syncImportTarget(result.targetLedgerId, { switchedInDb: Boolean(result.switchedInDb), notice: result.notice });
    } else if (result.notice) {
      this.#emitNotice(result.notice);
    }
    return result;
  }

  resetImport() {
    const stageId = this.importState.stageId || null;
    this.importState = { status: 'idle' };
    return stageId ? this.#db('clearImport', stageId) : Promise.resolve(true);
  }

  useLocalLedger() {
    return this.selectPersonal('personal');
  }

  async deleteRecoveredLedger(id) {
    const res = await this.#db('deleteLedger', id);
    if (this.personalId === id) {
      if (this.mode === 'personal') this.closeAnswerMatches();
      this.personalId = res.activePersonal;
      if (res.activePersonalName) this.personalLedgerName = res.activePersonalName;
      if (this.mode === 'personal') { await this.#loadWorkspace({ reselect: true }); this.#emit('chat-reset'); }
      else this.#emitChange();
    }
    this.#emit('data-change');
    this.#emitNotice('Recovered ledger deleted.');
    return res;
  }

  statusLabel() {
    if (!this.ready) return 'Opening database…';
    return this.mode === 'sample' ? 'Sample ledger · stays on this device' : 'Saved locally on this device';
  }

  statusDetailText() {
    if (this.activeId === 'sample') return 'Demo entries are separate from your money.';
    if (!this.status) return '';
    return countLabel(this.status.visible ?? this.status.records, 'transaction', 'transactions');
  }
}
