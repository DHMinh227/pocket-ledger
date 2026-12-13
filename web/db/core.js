import { summarize } from '../ledger.js';
import { buildCsvImportBackup, withoutKnownOperations } from '../sync/csv-import.js';
import { assert, entryFields, groups, isDeleted, materialize, MAX_RECORDS, mergeOperation,
  nextClock, PROTOCOL, validateEntry, validateOperation } from '../sync/protocol.js';

function canonicalOperation(op, ledgerId = op.ledgerId) {
  const fields = {};
  for (const key of groups) {
    if (!(key in op.fields)) continue;
    if (key === 'classification') {
      fields.classification = { type: op.fields.classification.type, category: op.fields.classification.category };
    } else {
      fields[key] = op.fields[key];
    }
  }
  return JSON.stringify({
    protocol: op.protocol,
    id: op.id,
    ledgerId,
    deviceId: op.deviceId,
    recordId: op.recordId,
    clock: op.clock,
    kind: op.kind,
    fields,
    restores: [...op.restores].sort(),
  });
}

function sameStringList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, index) => value === right[index]);
}

function sameRecordState(a, b) {
  if (!a || !b || a.id !== b.id || !a.values || !b.values || typeof b.values !== 'object') return false;
  for (const key of Object.keys(b.values)) if (!groups.includes(key)) return false;
  for (const key of groups) {
    const hasA = key in a.values;
    const hasB = key in b.values;
    if (hasA !== hasB) return false;
    if (!hasA) continue;
    if (key === 'classification') {
      if (!b.values.classification || a.values.classification.type !== b.values.classification.type ||
        a.values.classification.category !== b.values.classification.category) return false;
    } else if (a.values[key] !== b.values[key]) {
      return false;
    }
  }
  return sameStringList(a.deletes, b.deletes) && sameStringList(a.restored, b.restored);
}

function validateBackupPayload(backup, now) {
  assert(
    backup?.format === 'pocket-ledger' &&
      backup.version === 1 &&
      backup.currency === 'USD' &&
      Array.isArray(backup.records) &&
      backup.records.length <= MAX_RECORDS &&
      Array.isArray(backup.operations),
    'Unsupported Pocket Ledger backup.',
  );
  const seenOps = new Map();
  const operations = [];
  const records = new Map();
  for (const item of backup.operations) {
    assert(item && typeof item === 'object' && item.operation, 'Unsupported Pocket Ledger backup.');
    const op = item.operation;
    validateOperation(op, now);
    const canonical = canonicalOperation(op);
    if (seenOps.has(op.id)) {
      assert(seenOps.get(op.id) === canonical, 'An operation ID was reused with different contents.');
      continue;
    }
    seenOps.set(op.id, canonical);
    operations.push(op);
    records.set(op.recordId, mergeOperation(records.get(op.recordId), op));
  }
  assert(records.size === backup.records.length, 'Incomplete backup history.');
  const seenRecordIds = new Set();
  for (const record of backup.records) {
    assert(record && typeof record.id === 'string' && !seenRecordIds.has(record.id), 'Incomplete backup history.');
    seenRecordIds.add(record.id);
    const rebuilt = records.get(record.id);
    assert(sameRecordState(rebuilt, record), 'Backup state does not match its history.');
    const entry = materialize(rebuilt);
    if (entry) validateEntry(entry);
  }
  return { operations, records };
}

function dateFilter(prefix = '') {
  if (!prefix) return { sql: '', params: [] };
  if (prefix.length === 4) return { sql: ' AND date >= ? AND date <= ?', params: [`${prefix}-01-01`, `${prefix}-12-31`] };
  if (prefix.length === 7) return { sql: ' AND date >= ? AND date <= ?', params: [`${prefix}-01`, `${prefix}-31`] };
  return { sql: ' AND date = ?', params: [prefix] };
}

function summarizeRows(rows) {
  let income = 0;
  let spending = 0;
  let incomeCount = 0;
  let expenseCount = 0;
  const byCategory = new Map();
  for (const row of rows) {
    const amount = Number(row.amount);
    const count = Number(row.count);
    if (row.type === 'income') {
      income += amount;
      incomeCount += count;
    } else {
      spending += amount;
      expenseCount += count;
      if (row.category) {
        const current = byCategory.get(row.category) ?? { amount: 0, count: 0 };
        current.amount += amount;
        current.count += count;
        byCategory.set(row.category, current);
      }
    }
  }
  const ranked = [...byCategory.entries()].sort(
    ([firstName, first], [secondName, second]) =>
      second.amount - first.amount || firstName.localeCompare(secondName),
  );
  return { income, spending, savings: income - spending, incomeCount, expenseCount, byCategory, ranked };
}

function rowToEntry(row) {
  return {
    id: row.id,
    date: row.date,
    description: row.description,
    type: row.type,
    category: row.category,
    amountCents: row.amountCents,
  };
}

// The adapter supplies exec(sql), run(sql, parameters), and all(sql, parameters).
// Browser production uses SQLite WASM; tests use Node's SQLite with the same SQL.
export class LedgerEngine {
  constructor(db, { uuid = () => crypto.randomUUID(), now = () => Date.now(), chat = null } = {}) {
    this.db = db; this.uuid = uuid; this.now = now; this._chat = chat;
    this._txCounts = null; this._txClock = null; this._txClockDirty = false;
    if (db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='migrations'").length) {
      assert(db.all('SELECT version FROM migrations').every(({ version }) => version <= 3), 'This database needs a newer Pocket Ledger version.');
    }
    db.exec('PRAGMA foreign_keys=ON');
    this.atomic(() => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS migrations(version INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ledgers(id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT,
        cursor TEXT NOT NULL DEFAULT '0', last_sync TEXT, ready INTEGER NOT NULL DEFAULT 1,
        record_count INTEGER NOT NULL DEFAULT 0, visible_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS records(ledger_id TEXT NOT NULL REFERENCES ledgers(id),
        id TEXT NOT NULL, state TEXT NOT NULL,
        date TEXT, type TEXT, category TEXT, description TEXT, amount_cents INTEGER,
        deleted INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(ledger_id,id));
      CREATE TABLE IF NOT EXISTS operations(ledger_id TEXT NOT NULL REFERENCES ledgers(id),
        id TEXT NOT NULL, body TEXT NOT NULL, pending INTEGER NOT NULL,
        received_at TEXT NOT NULL, PRIMARY KEY(ledger_id,id));
      CREATE INDEX IF NOT EXISTS pending_operations ON operations(ledger_id,pending);
      CREATE TABLE IF NOT EXISTS checkpoints(id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL,
        created_at TEXT NOT NULL, body TEXT NOT NULL);
      INSERT OR IGNORE INTO migrations VALUES(1);`);
      const versions = db.all('SELECT version FROM migrations');
      assert(versions.every(({ version }) => version <= 3), 'This database needs a newer Pocket Ledger version.');
      const ledgerCols = new Set(db.all('PRAGMA table_info(ledgers)').map(({ name }) => name));
      if (!ledgerCols.has('ready')) db.exec('ALTER TABLE ledgers ADD COLUMN ready INTEGER NOT NULL DEFAULT 1');
      if (!ledgerCols.has('record_count')) db.exec('ALTER TABLE ledgers ADD COLUMN record_count INTEGER NOT NULL DEFAULT 0');
      if (!ledgerCols.has('visible_count')) db.exec('ALTER TABLE ledgers ADD COLUMN visible_count INTEGER NOT NULL DEFAULT 0');
      db.exec('INSERT OR IGNORE INTO migrations VALUES(2)');

      const recordCols = new Set(db.all('PRAGMA table_info(records)').map(({ name }) => name));
      if (!recordCols.has('date')) db.exec('ALTER TABLE records ADD COLUMN date TEXT');
      if (!recordCols.has('type')) db.exec('ALTER TABLE records ADD COLUMN type TEXT');
      if (!recordCols.has('category')) db.exec('ALTER TABLE records ADD COLUMN category TEXT');
      if (!recordCols.has('description')) db.exec('ALTER TABLE records ADD COLUMN description TEXT');
      if (!recordCols.has('amount_cents')) db.exec('ALTER TABLE records ADD COLUMN amount_cents INTEGER');
      if (!recordCols.has('deleted')) db.exec('ALTER TABLE records ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
      if (!recordCols.has('complete')) db.exec('ALTER TABLE records ADD COLUMN complete INTEGER NOT NULL DEFAULT 0');

      if (!versions.some(({ version }) => version === 3)) {
        for (const row of db.all('SELECT ledger_id, id, state FROM records')) {
          const parsed = JSON.parse(row.state);
          const entry = materialize(parsed);
          const deleted = isDeleted(parsed) ? 1 : 0;
          const complete = entry ? 1 : 0;
          db.run(
            'UPDATE records SET date=?, type=?, category=?, description=?, amount_cents=?, deleted=?, complete=? WHERE ledger_id=? AND id=?',
            [
              entry?.date ?? null,
              entry?.type ?? null,
              entry?.category ?? null,
              entry?.description ?? null,
              entry?.amountCents ?? null,
              deleted,
              complete,
              row.ledger_id,
              row.id,
            ],
          );
        }
        db.exec(`
          UPDATE ledgers SET
            record_count = (SELECT COUNT(*) FROM records WHERE records.ledger_id = ledgers.id),
            visible_count = (SELECT COUNT(*) FROM records WHERE records.ledger_id = ledgers.id AND deleted = 0 AND complete = 1);
        `);
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS records_visible_date_order
          ON records(ledger_id, date)
          WHERE deleted = 0 AND complete = 1;
        CREATE INDEX IF NOT EXISTS records_visible_type_date
          ON records(ledger_id, type, date)
          WHERE deleted = 0 AND complete = 1;
        CREATE INDEX IF NOT EXISTS records_visible_summary
          ON records(ledger_id, date, type, category, amount_cents)
          WHERE deleted = 0 AND complete = 1;
        CREATE INDEX IF NOT EXISTS records_deleted
          ON records(ledger_id)
          WHERE deleted = 1;
        CREATE INDEX IF NOT EXISTS operations_ledger_order
          ON operations(ledger_id);
        INSERT OR IGNORE INTO migrations VALUES(3);
      `);
    });
    if (!this.meta('device')) this.setMeta('device', this.uuid());
    this.deviceId = this.meta('device');
  }
  hasChat() { return Boolean(this._chat); }
  setChat(chat) { this._chat = chat; }
  meta(key) { return this.db.all('SELECT value FROM metadata WHERE key=?', [key])[0]?.value; }
  setMeta(key, value) { this.db.run('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, String(value)]); }
  _flushTxState() {
    if (this._txCounts) {
      for (const [ledgerId, counts] of this._txCounts) {
        if (counts.recordDelta || counts.visibleDelta) {
          this.db.run(
            'UPDATE ledgers SET record_count=record_count+?, visible_count=visible_count+? WHERE id=?',
            [counts.recordDelta, counts.visibleDelta, ledgerId],
          );
          counts.recordDelta = 0;
          counts.visibleDelta = 0;
        }
      }
    }
    if (this._txClockDirty) {
      this.setMeta('clock', this._txClock);
      this._txClockDirty = false;
    }
  }
  atomic(fn) {
    const outer = !this._txCounts;
    if (outer) {
      this._txCounts = new Map();
      this._txClock = null;
      this._txClockDirty = false;
      this.db.exec('BEGIN IMMEDIATE');
    }
    try {
      const result = fn();
      if (outer) {
        this._flushTxState();
        this.db.exec('COMMIT');
      }
      return result;
    } catch (error) {
      if (outer) this.db.exec('ROLLBACK');
      throw error;
    } finally {
      if (outer) {
        this._txCounts = null;
        this._txClock = null;
        this._txClockDirty = false;
      }
    }
  }
  ensureLedger(id, name = 'My ledger', owner = null) {
    this.db.run('INSERT OR IGNORE INTO ledgers(id,name,owner) VALUES(?,?,?)', [id, name, owner]);
  }
  initialize({ sample, personal, mode, migrationError }) {
    if (!this.meta('legacy-imported')) this.atomic(() => {
      this.ensureLedger('sample', 'Sample ledger'); this.ensureLedger('personal');
      assert(!migrationError, migrationError);
      for (const [id, entries] of [['sample', sample], ['personal', personal]]) {
        assert(Array.isArray(entries) && entries.length <= MAX_RECORDS, 'The old ledger is too large or damaged. Export the original browser data before continuing.');
        const ids = new Set();
        for (const entry of entries) {
          validateEntry(entry);
          assert(!ids.has(entry.id), 'Duplicate IDs in the old ledger. Original data has been kept.');
          ids.add(entry.id); this.writeEntry(id, entry);
        }
      }
      this.setMeta('legacy-imported', '1');
      this.setMeta('active-personal', 'personal');
      this.setMeta('mode', mode === 'personal' ? 'personal' : 'sample');
    });
    return { mode: this.meta('mode'), personalId: this.meta('active-personal') || 'personal', deviceId: this.deviceId };
  }
  ledger(id) { const ledger = this.db.all('SELECT * FROM ledgers WHERE id=?', [id])[0]; assert(ledger, 'Ledger not found.'); return ledger; }
  states(id) { this.ledger(id); return this.db.all('SELECT state FROM records WHERE ledger_id=? ORDER BY rowid', [id]).map(({ state }) => JSON.parse(state)); }
  listTransactions(id, filters = {}) {
    this.ledger(id);
    const params = [id];
    let sql = 'SELECT id, date, description, type, category, amount_cents AS amountCents FROM records WHERE ledger_id=? AND deleted=0 AND complete=1';
    if (filters.prefix) {
      const range = dateFilter(filters.prefix);
      sql += range.sql;
      params.push(...range.params);
    }
    if (filters.type && filters.type !== 'all') {
      sql += ' AND type=?';
      params.push(filters.type);
    }
    if (filters.category) {
      sql += ' AND category=?';
      params.push(filters.category);
    }
    sql += ' ORDER BY rowid';
    return this.db.all(sql, params).map(rowToEntry);
  }
  listTransactionsPage(id, { prefix = '', type = 'all', category = '', limit = 100, cursor = null, includeTotal = false } = {}) {
    if (this._txCounts) this._flushTxState();
    const ledger = this.ledger(id);
    const pageSize = Math.max(1, Math.min(500, Number(limit) || 100));
    const params = [id];
    let where = 'ledger_id=? AND deleted=0 AND complete=1';
    if (prefix) {
      const range = dateFilter(prefix);
      where += range.sql;
      params.push(...range.params);
    }
    if (type && type !== 'all') {
      where += ' AND type=?';
      params.push(type);
    }
    if (category) {
      where += ' AND category=?';
      params.push(category);
    }
    let total;
    if (!cursor || includeTotal) {
      if (!prefix && (!type || type === 'all') && !category) {
        total = ledger.visible_count;
      } else {
        total = this.db.all(`SELECT COUNT(*) AS n FROM records WHERE ${where}`, params)[0].n;
      }
    }
    const queryParams = [...params];
    let seekSql = where;
    if (cursor && typeof cursor.date === 'string' && Number.isInteger(cursor.rowid)) {
      seekSql += ' AND (date, rowid) < (?, ?)';
      queryParams.push(cursor.date, cursor.rowid);
    }
    queryParams.push(pageSize + 1);
    const fetched = this.db.all(
      `SELECT rowid, id, date, description, type, category, amount_cents AS amountCents FROM records WHERE ${seekSql} ORDER BY date DESC, rowid DESC LIMIT ?`,
      queryParams,
    );
    const hasMore = fetched.length > pageSize;
    const pageRows = hasMore ? fetched.slice(0, pageSize) : fetched;
    const last = pageRows.at(-1);
    const nextCursor = hasMore && last ? { date: last.date, rowid: last.rowid } : null;
    return {
      rows: pageRows.map(rowToEntry),
      total,
      hasMore,
      nextCursor,
    };
  }
  getTransaction(id, recordId) {
    this.ledger(id);
    const row = this.db.all(
      'SELECT id, date, description, type, category, amount_cents AS amountCents FROM records WHERE ledger_id=? AND id=? AND deleted=0 AND complete=1',
      [id, recordId],
    )[0];
    return row ? rowToEntry(row) : null;
  }
  distinctMonths(id) {
    this.ledger(id);
    return this.db.all(
      `WITH RECURSIVE months(m) AS (
         SELECT substr(MAX(date), 1, 7) FROM records WHERE ledger_id=? AND deleted=0 AND complete=1
         UNION ALL
         SELECT (
           SELECT substr(MAX(date), 1, 7)
           FROM records
           WHERE ledger_id=? AND deleted=0 AND complete=1 AND date < months.m || '-01'
         )
         FROM months
         WHERE months.m IS NOT NULL
       )
       SELECT m AS month FROM months WHERE m IS NOT NULL`,
      [id, id],
    ).map(({ month }) => month);
  }
  latestExpenseDate(id, prefix = '') {
    this.ledger(id);
    const range = dateFilter(prefix);
    const row = this.db.all(
      `SELECT date FROM records WHERE ledger_id=? AND deleted=0 AND complete=1 AND type='expense'${range.sql} ORDER BY rowid DESC LIMIT 1`,
      [id, ...range.params],
    )[0];
    return row ? row.date : null;
  }
  summary(id, period = '') {
    this.ledger(id);
    const range = dateFilter(period);
    const rows = this.db.all(
      `SELECT type, category, COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS amount
       FROM records
       WHERE ledger_id=? AND deleted=0 AND complete=1${range.sql}
       GROUP BY type, category`,
      [id, ...range.params],
    );
    return summarizeRows(rows);
  }
  answer(id, input, period, today) {
    this.ledger(id);
    assert(this._chat, 'Chat engine is not loaded.');
    const { parseQuestion, formatComparison, formatAnswerResult } = this._chat;
    const query = parseQuestion(input, period, new Date(today));
    if (query.error) return { text: query.error };
    if (query.intent === 'comparison') {
      const periods = query.months.map((month) => {
        const entries = this.listTransactions(id, { prefix: month, type: 'expense' });
        return { month, entries, total: entries.reduce((sum, entry) => sum + entry.amountCents, 0), count: entries.length };
      });
      return formatComparison({ intent: 'comparison', periods, difference: periods[0].total - periods[1].total });
    }
    const entries = this.listTransactions(id, {
      prefix: query.prefix,
      type: query.intent === 'savings' ? 'all' : 'expense',
      category: query.category || '',
    });
    const summary = summarize(entries);
    const topAmount = summary.ranked[0]?.[1].amount;
    const topCategories = query.intent === 'topSpending'
      ? summary.ranked.filter(([, category]) => category.amount === topAmount).map(([name]) => name)
      : [];
    return formatAnswerResult(query, summary, entries, topCategories);
  }
  answerLight(id, input, period, today) {
    this.ledger(id);
    assert(this._chat, 'Chat engine is not loaded.');
    const { parseQuestion, formatComparison, formatAnswerResult } = this._chat;
    const query = parseQuestion(input, period, new Date(today));
    if (query.error) return { text: query.error };
    const answeredAtOpRowid = this.db.all('SELECT COALESCE(MAX(rowid), 0) AS seq FROM operations WHERE ledger_id=?', [id])[0].seq;
    if (query.intent === 'comparison') {
      const periods = query.months.map((month) => {
        const range = dateFilter(month);
        const row = this.db.all(
          `SELECT COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS total
           FROM records
           WHERE ledger_id=? AND deleted=0 AND complete=1 AND type='expense'${range.sql}`,
          [id, ...range.params],
        )[0];
        return { month, total: Number(row.total), count: Number(row.count), entries: [] };
      });
      const formatted = formatComparison({ intent: 'comparison', periods, difference: periods[0].total - periods[1].total });
      const groups = (formatted.matches || []).map((item, index) => ({ label: item.label, count: periods[index].count }));
      const matchCount = periods[0].count + periods[1].count;
      return {
        text: formatted.text,
        detail: formatted.detail,
        query,
        groups,
        matchCount,
        answeredAtOpRowid,
      };
    }
    const range = dateFilter(query.prefix);
    const savings = query.intent === 'savings';
    const params = [id, ...range.params];
    let sql = `SELECT type, category, COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS amount
      FROM records WHERE ledger_id=? AND deleted=0 AND complete=1${range.sql}`;
    if (!savings) sql += " AND type='expense'";
    if (query.category) {
      sql += ' AND category=?';
      params.push(query.category);
    }
    sql += ' GROUP BY type, category';
    const summary = summarizeRows(this.db.all(sql, params));
    const topAmount = summary.ranked[0]?.[1].amount;
    const topCategories = query.intent === 'topSpending'
      ? summary.ranked.filter(([, category]) => category.amount === topAmount).map(([name]) => name)
      : [];
    const formatted = formatAnswerResult(query, summary, [], topCategories);
    const matchCount = savings ? summary.incomeCount + summary.expenseCount : summary.expenseCount;
    const groups = formatted.matches ? formatted.matches.map(({ label }) => ({ label, count: matchCount })) : [];
    return {
      text: formatted.text,
      detail: formatted.detail,
      query,
      groups,
      matchCount,
      answeredAtOpRowid,
    };
  }
  listAnswerMatches(id, query, { groupIndex = 0, limit = 100, cursor = null, includeTotal = false } = {}) {
    this.ledger(id);
    const opSeq = this.db.all('SELECT COALESCE(MAX(rowid), 0) AS seq FROM operations WHERE ledger_id=?', [id])[0].seq;
    let filters;
    if (query.intent === 'comparison') {
      filters = { prefix: query.months[groupIndex] || '', type: 'expense', category: '' };
    } else if (query.intent === 'savings') {
      filters = { prefix: query.prefix || '', type: 'all', category: query.category || '' };
    } else {
      filters = { prefix: query.prefix || '', type: 'expense', category: query.category || '' };
    }
    return {
      ...this.listTransactionsPage(id, { ...filters, limit, cursor, includeTotal }),
      opSeq,
    };
  }
  record(id, recordId) { const row = this.db.all('SELECT state FROM records WHERE ledger_id=? AND id=?', [id, recordId])[0]; return row && JSON.parse(row.state); }
  clock() {
    if (this._txCounts) {
      if (this._txClock === null) this._txClock = this.meta('clock') || '';
      this._txClock = nextClock(this._txClock, this.deviceId, this.now());
      this._txClockDirty = true;
      return this._txClock;
    }
    const value = nextClock(this.meta('clock'), this.deviceId, this.now());
    this.setMeta('clock', value);
    return value;
  }
  apply(id, op, pending = false) {
    validateOperation(op, this.now());
    assert(op.ledgerId === (id === 'sample' ? 'sample' : 'main'), 'Operation belongs to a different ledger.');
    if (this.db.all('SELECT 1 FROM operations WHERE ledger_id=? AND id=?', [id, op.id]).length) return;
    const oldRow = this.db.all('SELECT state, deleted, complete FROM records WHERE ledger_id=? AND id=?', [id, op.recordId])[0];
    const old = oldRow ? JSON.parse(oldRow.state) : undefined;
    let counts = this._txCounts?.get(id);
    if (!counts) {
      const ledgerRow = this.ledger(id);
      counts = { recordCount: ledgerRow.record_count, visibleCount: ledgerRow.visible_count, recordDelta: 0, visibleDelta: 0 };
      if (this._txCounts) this._txCounts.set(id, counts);
    }
    if (!old) assert(counts.recordCount < MAX_RECORDS, 'Ledger has reached 200,000 records.');
    const state = mergeOperation(old, op);
    const entry = materialize(state);
    const deleted = isDeleted(state) ? 1 : 0;
    const complete = entry ? 1 : 0;
    const wasVisible = oldRow ? (oldRow.deleted === 0 && oldRow.complete === 1) : false;
    const nowVisible = deleted === 0 && complete === 1;
    this.db.run(
      `INSERT INTO records(ledger_id,id,state,date,type,category,description,amount_cents,deleted,complete)
       VALUES(?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(ledger_id,id) DO UPDATE SET
         state=excluded.state,
         date=excluded.date,
         type=excluded.type,
         category=excluded.category,
         description=excluded.description,
         amount_cents=excluded.amount_cents,
         deleted=excluded.deleted,
         complete=excluded.complete`,
      [
        id,
        op.recordId,
        JSON.stringify(state),
        entry?.date ?? null,
        entry?.type ?? null,
        entry?.category ?? null,
        entry?.description ?? null,
        entry?.amountCents ?? null,
        deleted,
        complete,
      ],
    );
    const recordDelta = old ? 0 : 1;
    const visibleDelta = (nowVisible ? 1 : 0) - (wasVisible ? 1 : 0);
    if (recordDelta || visibleDelta) {
      counts.recordCount += recordDelta;
      counts.visibleCount += visibleDelta;
      if (this._txCounts) {
        counts.recordDelta += recordDelta;
        counts.visibleDelta += visibleDelta;
      } else {
        this.db.run(
          'UPDATE ledgers SET record_count=record_count+?, visible_count=visible_count+? WHERE id=?',
          [recordDelta, visibleDelta, id],
        );
      }
    }
    this.db.run('INSERT INTO operations VALUES(?,?,?,?,?)', [id, op.id, JSON.stringify(op), pending ? 1 : 0, new Date(this.now()).toISOString()]);
    if (this._txCounts) {
      if (this._txClock === null) this._txClock = this.meta('clock') || '';
      if (!this._txClock || op.clock > this._txClock) {
        this._txClock = op.clock;
        this._txClockDirty = true;
      }
    } else if (!this.meta('clock') || op.clock > this.meta('clock')) {
      this.setMeta('clock', op.clock);
    }
  }
  makeOperation(id, recordId, kind, fields = {}, restores = []) {
    return { protocol: PROTOCOL, id: this.uuid(), ledgerId: id === 'sample' ? 'sample' : 'main',
      deviceId: this.deviceId, recordId, clock: this.clock(), kind, fields, restores };
  }
  writeEntry(id, entry, editing = false, baseline = null) {
    validateEntry(entry); this.ledger(id);
    const old = this.record(id, entry.id);
    assert(!old || !isDeleted(old), 'This entry was deleted. Restore it from Data & sync before editing.');
    assert(!editing || old, 'This transaction no longer exists.');
    const fields = entryFields(entry);
    if (baseline) { validateEntry(baseline); assert(baseline.id === entry.id, 'Invalid edit baseline.'); }
    const previous = baseline ? entryFields(baseline) : old?.values;
    if (previous) for (const key of groups) if (JSON.stringify(fields[key]) === JSON.stringify(previous[key])) delete fields[key];
    if (Object.keys(fields).length) this.apply(id, this.makeOperation(id, entry.id, 'put', fields), id !== 'sample');
  }
  save(id, entry, editing, baseline) { return this.atomic(() => { this.writeEntry(id, entry, editing, baseline); return { id: entry.id }; }); }
  remove(id, recordId) {
    return this.atomic(() => {
      assert(this.record(id, recordId), 'Transaction not found.');
      this.apply(id, this.makeOperation(id, recordId, 'delete'), id !== 'sample');
      return { id: recordId };
    });
  }
  restore(id, recordId) {
    return this.atomic(() => {
      const record = this.record(id, recordId); assert(record && isDeleted(record), 'This entry is not deleted.');
      this.apply(id, this.makeOperation(id, recordId, 'restore', {}, record.deletes.filter((deletion) => !record.restored.includes(deletion))), id !== 'sample');
      return { id: recordId };
    });
  }
  status(id) {
    if (this._txCounts) this._flushTxState();
    const ledger = this.ledger(id);
    return { ...ledger, pending: this.db.all('SELECT COUNT(*) AS n FROM operations WHERE ledger_id=? AND pending=1', [id])[0].n,
      deviceId: this.deviceId, records: ledger.record_count, visible: ledger.visible_count };
  }
  pending(id) { return this.db.all('SELECT body FROM operations WHERE ledger_id=? AND pending=1 ORDER BY rowid LIMIT 100', [id]).map(({ body }) => JSON.parse(body)); }
  receive(id, response, uploadedIds, initialComplete = false) {
    assert(response.protocol === PROTOCOL && Array.isArray(response.changes) && response.changes.length <= 500 && Array.isArray(response.acknowledged), 'Invalid sync response.');
    assert(typeof response.cursor === 'string' && /^\d{1,19}$/.test(response.cursor) && BigInt(response.cursor) >= BigInt(this.ledger(id).cursor), 'Invalid sync cursor.');
    assert(response.acknowledged.every((ack) => uploadedIds.includes(ack)), 'Server acknowledged an unsent operation.');
    return this.atomic(() => {
      for (const op of response.changes) this.apply(id, op);
      for (const ack of response.acknowledged) this.db.run('UPDATE operations SET pending=0 WHERE ledger_id=? AND id=?', [id, ack]);
      this.db.run('UPDATE ledgers SET cursor=?,last_sync=?,ready=CASE WHEN ? THEN 1 ELSE ready END WHERE id=?', [response.cursor, new Date(this.now()).toISOString(), initialComplete ? 1 : 0, id]);
      return this.status(id);
    });
  }
  connectAccount(uid, importLocal = false, sourceId = 'personal') {
    assert(typeof uid === 'string' && uid.length > 0 && uid.length <= 128, 'Invalid account.');
    return this.atomic(() => {
      const id = `account:${uid}`;
      this.db.run('INSERT OR IGNORE INTO ledgers(id,name,owner,ready) VALUES(?,?,?,0)', [id, 'Google ledger', uid]);
      if (importLocal) {
        assert(sourceId !== 'sample' && !this.ledger(sourceId).owner, 'Only an unconnected personal ledger can be copied.');
        assert(!this.meta(`linked:${uid}:${sourceId}`), 'Local entries have already been copied to this account.');
        for (const entry of this.listTransactions(sourceId)) this.writeEntry(id, { ...entry, id: this.uuid() });
        this.setMeta(`linked:${uid}:${sourceId}`, '1');
      }
      this.setMeta('active-personal', id); this.setMeta('mode', 'personal'); return id;
    });
  }
  useLocal() { this.setMeta('active-personal', 'personal'); return 'personal'; }
  listLedgers() { return this.db.all('SELECT id,name,owner FROM ledgers ORDER BY rowid'); }
  selectPersonal(id) {
    assert(id !== 'sample', 'Choose a personal ledger.'); this.ledger(id);
    this.atomic(() => { this.setMeta('active-personal', id); this.setMeta('mode', 'personal'); });
    return id;
  }
  setMode(mode) { assert(['sample', 'personal'].includes(mode), 'Invalid ledger selection.'); this.setMeta('mode', mode); }
  reapplyAmount(id, recordId, amountCents) {
    const state = this.record(id, recordId);
    assert(state && !isDeleted(state), 'Restore this entry before editing.');
    return this.save(id, { ...materialize(state), amountCents }, true);
  }
  forgetLedger(id) {
    assert(this.ledger(id).owner, 'Only an account copy can be removed.');
    return this.atomic(() => {
      for (const table of ['records', 'operations', 'checkpoints']) this.db.run(`DELETE FROM ${table} WHERE ledger_id=?`, [id]);
      this.db.run('DELETE FROM ledgers WHERE id=?', [id]);
      this.setMeta('active-personal', 'personal');
    });
  }
  history(id) {
    this.ledger(id);
    const deleted = this.db.all('SELECT state FROM records WHERE ledger_id=? AND deleted=1 ORDER BY rowid', [id])
      .map(({ state }) => JSON.parse(state))
      .map((record) => materialize(record) || { id: record.id, description: 'Deleted entry awaiting its creation' });
    const changes = this.db.all('SELECT body,pending,received_at FROM operations WHERE ledger_id=? ORDER BY rowid DESC LIMIT 60', [id])
      .map(({ body, ...rest }) => ({ ...rest, ...JSON.parse(body) }));
    const currentAmounts = {};
    const checked = new Set();
    for (const change of changes) {
      if (!change.fields?.amountCents || checked.has(change.recordId)) continue;
      checked.add(change.recordId);
      const row = this.db.all(
        'SELECT amount_cents AS amountCents FROM records WHERE ledger_id=? AND id=? AND deleted=0 AND complete=1',
        [id, change.recordId],
      )[0];
      if (row) currentAmounts[change.recordId] = row.amountCents;
    }
    return { deleted, changes, currentAmounts };
  }
  exportBackup(id, exportedAt = new Date(this.now()).toISOString()) {
    if (this._txCounts) this._flushTxState();
    return { format: 'pocket-ledger', version: 1, currency: 'USD', exportedAt,
      ledger: this.ledger(id), records: this.states(id),
      operations: this.db.all('SELECT body,pending,received_at FROM operations WHERE ledger_id=? ORDER BY rowid', [id]).map(({ body, ...rest }) => ({ ...rest, operation: JSON.parse(body) })) };
  }
  writeCheckpoint(id, force = false) {
    if (this._txCounts) this._flushTxState();
    const ledger = this.ledger(id);
    const stamp = new Date(this.now()).toISOString();
    const last = this.db.all('SELECT created_at, body FROM checkpoints WHERE ledger_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1', [id])[0];
    if (!force && last && stamp.slice(0, 10) === last.created_at.slice(0, 10)) return false;

    const maxOpRowid = this.opSeq(id);
    const totalOps = this.db.all('SELECT COUNT(*) AS n FROM operations WHERE ledger_id=? AND rowid <= ?', [id, maxOpRowid])[0].n;
    const pendingCount = this.db.all('SELECT COUNT(*) AS n FROM operations WHERE ledger_id=? AND pending=1 AND rowid <= ?', [id, maxOpRowid])[0].n;
    let pendingSpec;
    if (pendingCount === 0) {
      pendingSpec = { pendingMode: 'none' };
    } else if (pendingCount === totalOps) {
      pendingSpec = { pendingMode: 'all' };
    } else if (pendingCount <= totalOps / 2) {
      pendingSpec = {
        pendingMode: 'list',
        pendingIds: this.db.all('SELECT id FROM operations WHERE ledger_id=? AND pending=1 AND rowid <= ? ORDER BY rowid', [id, maxOpRowid]).map((r) => r.id),
      };
    } else {
      pendingSpec = {
        pendingMode: 'except',
        ackedIds: this.db.all('SELECT id FROM operations WHERE ledger_id=? AND pending=0 AND rowid <= ? ORDER BY rowid', [id, maxOpRowid]).map((r) => r.id),
      };
    }

    if (!force && last) {
      const prev = JSON.parse(last.body);
      if (
        prev.format === 'pocket-ledger-watermark' &&
        prev.maxOpRowid === maxOpRowid &&
        prev.pendingMode === pendingSpec.pendingMode &&
        sameStringList(prev.pendingIds || [], pendingSpec.pendingIds || []) &&
        sameStringList(prev.ackedIds || [], pendingSpec.ackedIds || [])
      ) {
        return false;
      }
    }

    const watermark = {
      format: 'pocket-ledger-watermark',
      version: 1,
      exportedAt: stamp,
      ledger,
      maxOpRowid,
      ...pendingSpec,
    };
    this.db.run('INSERT INTO checkpoints VALUES(?,?,?,?)', [this.uuid(), id, stamp, JSON.stringify(watermark)]);
    this.db.run('DELETE FROM checkpoints WHERE ledger_id=? AND id NOT IN (SELECT id FROM checkpoints WHERE ledger_id=? ORDER BY created_at DESC, rowid DESC LIMIT 5)', [id, id]);
    return true;
  }
  checkpoint(id, force = false) {
    return this.atomic(() => this.writeCheckpoint(id, force));
  }
  checkpoints(id) { return this.db.all('SELECT id,created_at FROM checkpoints WHERE ledger_id=? ORDER BY created_at DESC, rowid DESC', [id]); }
  exportCheckpoint(id, checkpointId) {
    const row = this.db.all('SELECT created_at, body FROM checkpoints WHERE ledger_id=? AND id=?', [id, checkpointId])[0];
    assert(row, 'Checkpoint not found.');
    const parsed = JSON.parse(row.body);
    if (parsed.format === 'pocket-ledger') return parsed;
    assert(parsed.format === 'pocket-ledger-watermark' && parsed.version === 1, 'Unsupported checkpoint format.');

    const pendingSet = parsed.pendingMode === 'list' ? new Set(parsed.pendingIds || []) : null;
    const ackedSet = parsed.pendingMode === 'except' ? new Set(parsed.ackedIds || []) : null;
    const opRows = this.db.all('SELECT body, received_at FROM operations WHERE ledger_id=? AND rowid <= ? ORDER BY rowid', [id, parsed.maxOpRowid]);
    const recordMap = new Map();
    const operations = [];
    for (const { body, received_at } of opRows) {
      const operation = JSON.parse(body);
      let pending = 0;
      if (parsed.pendingMode === 'all') pending = 1;
      else if (pendingSet) pending = pendingSet.has(operation.id) ? 1 : 0;
      else if (ackedSet) pending = ackedSet.has(operation.id) ? 0 : 1;
      recordMap.set(operation.recordId, mergeOperation(recordMap.get(operation.recordId), operation));
      operations.push({ pending, received_at, operation });
    }
    return {
      format: 'pocket-ledger',
      version: 1,
      currency: 'USD',
      exportedAt: parsed.exportedAt || row.created_at,
      ledger: parsed.ledger,
      records: [...recordMap.values()],
      operations,
    };
  }
  opSeq(id) {
    return this.db.all('SELECT COALESCE(MAX(rowid), 0) AS seq FROM operations WHERE ledger_id=?', [id])[0].seq;
  }
  importBackup(backup) {
    const { operations } = validateBackupPayload(backup, this.now());
    return this.atomic(() => {
      const id = `recovery:${this.uuid()}`; this.ensureLedger(id, 'Recovered ledger');
      for (const old of operations) this.apply(id, { ...old, ledgerId: 'main' });
      // A recovered ledger is local and unassociated with the original account.
      // Its existing history is retained; account linking imports visible entries explicitly.
      this.setMeta('active-personal', id); this.setMeta('mode', 'personal'); return id;
    });
  }
  knownOperationIds(targetId, ids) {
    this.ledger(targetId);
    if (this._txCounts) this._flushTxState();
    assert(Array.isArray(ids) && ids.length <= MAX_RECORDS && ids.every((id) => typeof id === 'string'), 'Invalid operation IDs.');
    const known = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      if (!chunk.length) continue;
      const placeholders = chunk.map(() => '?').join(',');
      for (const row of this.db.all(`SELECT id FROM operations WHERE ledger_id=? AND id IN (${placeholders})`, [targetId, ...chunk])) known.push(row.id);
    }
    return known;
  }
  analyzeMerge(targetId, backup) {
    assert(targetId !== 'sample', 'Switch to a personal ledger before merging a sync pack.');
    if (this._txCounts) this._flushTxState();
    const target = this.ledger(targetId);
    assert(!target.owner || target.ready, 'Finish the initial account download before merging a sync pack.');
    const { operations } = validateBackupPayload(backup, this.now());
    assert(backup.ledger?.id !== 'sample' && operations.every((op) => op.ledgerId !== 'sample'), 'Sample ledger data cannot be merged into a personal ledger.');

    const localOps = this.db.all('SELECT COUNT(*) AS n FROM operations WHERE ledger_id=?', [targetId])[0].n;
    const existingOps = new Map();
    for (let i = 0; i < operations.length; i += 500) {
      const chunk = operations.slice(i, i + 500).map((op) => op.id);
      const placeholders = chunk.map(() => '?').join(',');
      for (const row of this.db.all(`SELECT id, body FROM operations WHERE ledger_id=? AND id IN (${placeholders})`, [targetId, ...chunk])) {
        existingOps.set(row.id, canonicalOperation(JSON.parse(row.body), 'main'));
      }
    }

    const unseenOps = [];
    let duplicateOps = 0;
    for (const op of operations) {
      const normalized = { ...op, ledgerId: 'main' };
      const canonical = canonicalOperation(normalized, 'main');
      if (existingOps.has(op.id)) {
        assert(existingOps.get(op.id) === canonical, 'An operation ID was reused with different contents.');
        duplicateOps += 1;
        continue;
      }
      unseenOps.push(normalized);
    }

    const candidateRecordIds = [...new Set(unseenOps.map((op) => op.recordId))];
    const existingRecordIds = new Set();
    for (let i = 0; i < candidateRecordIds.length; i += 500) {
      const chunk = candidateRecordIds.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      for (const row of this.db.all(`SELECT id FROM records WHERE ledger_id=? AND id IN (${placeholders})`, [targetId, ...chunk])) {
        existingRecordIds.add(row.id);
      }
    }

    const newRecordIds = new Set();
    const updatedRecordIds = new Set();
    for (const op of unseenOps) {
      if (existingRecordIds.has(op.recordId)) updatedRecordIds.add(op.recordId);
      else newRecordIds.add(op.recordId);
    }
    assert(target.record_count + newRecordIds.size <= MAX_RECORDS, 'Merging would exceed the 200,000 record limit.');
    return {
      preview: {
        targetId,
        targetName: target.name,
        sourceName: typeof backup.ledger?.name === 'string' && backup.ledger.name ? backup.ledger.name : 'Ledger',
        exportedAt: typeof backup.exportedAt === 'string' ? backup.exportedAt : null,
        totalOps: operations.length,
        newOps: unseenOps.length,
        duplicateOps,
        newRecords: newRecordIds.size,
        updatedRecords: updatedRecordIds.size,
        localOps,
        sharesHistory: localOps === 0 || duplicateOps > 0,
        willQueueForSync: !!target.owner,
      },
      unseenOps,
    };
  }
  previewMerge(targetId, backup) {
    return this.analyzeMerge(targetId, backup).preview;
  }
  applyPreparedMerge(targetId, preview, unseenOps) {
    if (!unseenOps.length) return { ...preview, applied: 0, checkpointCreated: false };
    this.atomic(() => {
      this.writeCheckpoint(targetId, true);
      const touched = new Set();
      for (const op of unseenOps) {
        this.apply(targetId, op, true);
        touched.add(op.recordId);
      }
      for (const recordId of touched) {
        const entry = materialize(this.record(targetId, recordId));
        if (entry) validateEntry(entry);
      }
    });
    return { ...preview, applied: unseenOps.length, checkpointCreated: true };
  }
  mergeBackup(targetId, backup) {
    const { preview, unseenOps } = this.analyzeMerge(targetId, backup);
    return this.applyPreparedMerge(targetId, preview, unseenOps);
  }
  importCsv(targetId, csvText, { batchSize = 5000, onProgress } = {}) {
    assert(targetId !== 'sample', 'Switch to a personal ledger before importing CSV transactions.');
    assert(Number.isInteger(batchSize) && batchSize > 0, 'Invalid batch size.');
    onProgress?.({ phase: 'reading', done: 0, total: 0 });
    const { backup, skipped } = buildCsvImportBackup(csvText, { deviceId: this.deviceId });
    const known = this.knownOperationIds(targetId, backup.operations.map((item) => item.operation.id));
    const { backup: fresh, alreadyImported } = withoutKnownOperations(backup, known);
    if (!fresh.operations.length) return { applied: 0, alreadyImported, skipped, total: 0 };
    const { unseenOps } = this.analyzeMerge(targetId, fresh);
    const total = unseenOps.length;
    this.atomic(() => this.writeCheckpoint(targetId, true));
    let applied = 0;
    onProgress?.({ phase: 'importing', done: 0, total });
    for (let i = 0; i < total; i += batchSize) {
      const batch = unseenOps.slice(i, i + batchSize);
      try {
        this.atomic(() => {
          const touched = new Set();
          for (const op of batch) {
            this.apply(targetId, op, true);
            touched.add(op.recordId);
          }
          for (const recordId of touched) {
            const entry = materialize(this.record(targetId, recordId));
            if (entry) validateEntry(entry);
          }
        });
      } catch (error) {
        if (!applied) throw error;
        throw new Error(`${error.message} ${applied.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} transactions were imported. Import the same file again to continue.`);
      }
      applied += batch.length;
      onProgress?.({ phase: 'importing', done: applied, total });
    }
    return { applied, alreadyImported, skipped, total };
  }
}
