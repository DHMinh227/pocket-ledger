import { getAnswerMatchFilters, summarizeBuckets } from '../query.js';
import { displayMonth, localDateKey, validDate } from '../ledger.js';
import { computeGoalProgress, evaluateOverspendingAlert } from '../dsl/rules.js';
import {
  assert, buildBackupEnvelope, canonicalOperation, entryFields, groups, isDeleted,
  materialize, MAX_RECORDS, mergeOperation, nextClock, PROTOCOL, validateBackupPayload,
  validateEntry, validateOperation,
} from '../data/protocol.js';

const INTEGRITY_INTERVAL_MS = 7 * 86400 * 1000;
const SMALL_DB_PAGE_LIMIT = 2048;

function dateFilter(prefix = '', startDate = '', endDate = '') {
  if (startDate || endDate) {
    let sql = '';
    const params = [];
    if (startDate) { sql += ' AND date >= ?'; params.push(startDate); }
    if (endDate) { sql += ' AND date <= ?'; params.push(endDate); }
    return { sql, params };
  }
  if (!prefix) return { sql: '', params: [] };
  if (prefix.length === 4) return { sql: ' AND date >= ? AND date <= ?', params: [`${prefix}-01-01`, `${prefix}-12-31`] };
  if (prefix.length === 7) return { sql: ' AND date >= ? AND date <= ?', params: [`${prefix}-01`, `${prefix}-31`] };
  return { sql: ' AND date = ?', params: [prefix] };
}

function buildWhere(id, { prefix = '', startDate = '', endDate = '', type = 'all', category = '', amountCents = null } = {}) {
  const range = dateFilter(prefix, startDate, endDate);
  const params = [id, ...range.params];
  let where = `ledger_id=? AND deleted=0 AND complete=1${range.sql}`;
  if (type && type !== 'all') { where += ' AND type=?'; params.push(type); }
  if (category) { where += ' AND category=?'; params.push(category); }
  if (amountCents !== null && amountCents !== undefined) { where += ' AND amount_cents=?'; params.push(amountCents); }
  return { where, params };
}

const rowToEntry = (r) => ({ id: r.id, date: r.date, description: r.description, type: r.type, category: r.category, amountCents: r.amountCents });

function recordCols(state) {
  const entry = materialize(state);
  const deleted = isDeleted(state) ? 1 : 0;
  const complete = entry ? 1 : 0;
  return {
    entry, deleted, complete,
    cols: [entry?.date ?? null, entry?.type ?? null, entry?.category ?? null, entry?.description ?? null, entry?.amountCents ?? null, deleted, complete],
  };
}

function ensureColumns(db, table, specs) {
  const existing = new Set(db.all(`PRAGMA table_info(${table})`).map(({ name }) => name));
  for (const [col, def] of specs) {
    if (!existing.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  }
}

function resolveSnapshotPeriod(id, recordedMonths, { currentMonth = '', period = '', reselect = false, selectRecordedIfEmpty = false } = {}) {
  const months = currentMonth
    ? [...new Set([currentMonth, ...recordedMonths])].sort().reverse()
    : [...recordedMonths];
  let nextPeriod = period;
  if (reselect || (nextPeriod && !months.includes(nextPeriod))) {
    const fallback = id === 'sample' && recordedMonths.length ? recordedMonths[0] : currentMonth;
    nextPeriod = selectRecordedIfEmpty && !recordedMonths.includes(fallback) && recordedMonths.length > 0
      ? recordedMonths[0]
      : fallback;
  } else if (selectRecordedIfEmpty && nextPeriod && !recordedMonths.includes(nextPeriod) && recordedMonths.length > 0) {
    nextPeriod = recordedMonths[0];
  }
  return { months, period: nextPeriod };
}

/** Wraps a SQLite WASM database handle with an LRU prepared-statement cache matching `LedgerEngine`'s SQL adapter interface. */
export function createCachedSqliteAdapter(sqlite, { maxStatements = 64 } = {}) {
  const stmtCache = new Map();

  function clearCache() {
    for (const { stmt } of stmtCache.values()) stmt.finalize();
    stmtCache.clear();
  }

  function getCachedStmt(sql) {
    let entry = stmtCache.get(sql);
    if (entry) {
      stmtCache.delete(sql);
      stmtCache.set(sql, entry);
      return entry;
    }
    if (stmtCache.size >= maxStatements) {
      const oldestKey = stmtCache.keys().next().value;
      stmtCache.get(oldestKey).stmt.finalize();
      stmtCache.delete(oldestKey);
    }
    entry = { stmt: sqlite.prepare(sql), columnNames: null };
    stmtCache.set(sql, entry);
    return entry;
  }

  return {
    clearCache,
    exec(sql) {
      if (!/^(?:BEGIN|COMMIT|ROLLBACK)\b/i.test(sql.trim())) clearCache();
      return sqlite.exec(sql);
    },
    run(sql, bind = []) {
      const { stmt } = getCachedStmt(sql);
      try {
        if (bind.length) stmt.bind(bind);
        stmt.step();
      } finally {
        stmt.resetNoThrow(true);
      }
    },
    all(sql, bind = []) {
      if (sql.includes(' IN (')) {
        return sqlite.exec({ sql, bind, rowMode: 'object', returnValue: 'resultRows' });
      }
      const entry = getCachedStmt(sql);
      const { stmt } = entry;
      try {
        if (bind.length) stmt.bind(bind);
        const rows = [];
        while (stmt.step()) {
          if (!entry.columnNames) entry.columnNames = stmt.getColumnNames([]);
          const values = stmt.get([]);
          const row = Object.create(null);
          for (let i = 0; i < entry.columnNames.length; i += 1) row[entry.columnNames[i]] = values[i];
          rows.push(row);
        }
        return rows;
      } finally {
        stmt.resetNoThrow(true);
      }
    },
  };
}

// The adapter supplies exec(sql), run(sql, parameters), and all(sql, parameters).
// Browser production uses SQLite WASM; tests use Node's SQLite with the same SQL.
export class LedgerEngine {
  #chat = null;
  #txCounts = null;
  #txClock = null;
  #txClockDirty = false;

  constructor(
    db,
    {
      uuid = () => crypto.randomUUID(),
      now = () => Date.now(),
      chat = null,
      checkIntegrityOnOpen = false,
    } = {},
  ) {
    this.db = db;
    this.uuid = uuid;
    this.now = now;
    this.#chat = chat;

    let checkedAt = null;
    if (checkIntegrityOnOpen) {
      const pages = db.all('PRAGMA page_count')[0]?.page_count ?? 0;
      const hasMeta = db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='metadata'").length > 0;
      const lastCheck = hasMeta ? Number(db.all("SELECT value FROM metadata WHERE key='last-integrity-check'")[0]?.value || 0) : 0;
      if (pages <= SMALL_DB_PAGE_LIMIT || !lastCheck || (this.now() - lastCheck > INTEGRITY_INTERVAL_MS)) {
        checkedAt = this.#runQuickCheck().checkedAt;
      }
    }

    db.exec('PRAGMA foreign_keys=ON');
    this.#atomic(() => {
      const hasMigrations = db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='migrations'").length > 0;
      const existingVersions = hasMigrations ? db.all('SELECT version FROM migrations') : [];
      assert(existingVersions.every(({ version }) => version <= 3), 'This database needs a newer Pocket Ledger version.');

      db.exec(`
        CREATE TABLE IF NOT EXISTS migrations(version INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ledgers(id TEXT PRIMARY KEY, name TEXT NOT NULL,
          record_count INTEGER NOT NULL DEFAULT 0, visible_count INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS records(ledger_id TEXT NOT NULL REFERENCES ledgers(id),
          id TEXT NOT NULL, state TEXT NOT NULL, date TEXT, type TEXT, category TEXT,
          description TEXT, amount_cents INTEGER, deleted INTEGER NOT NULL DEFAULT 0,
          complete INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(ledger_id,id));
        CREATE TABLE IF NOT EXISTS operations(ledger_id TEXT NOT NULL REFERENCES ledgers(id),
          id TEXT NOT NULL, body TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 0,
          received_at TEXT NOT NULL, PRIMARY KEY(ledger_id,id));
        DROP INDEX IF EXISTS pending_operations;
        CREATE TABLE IF NOT EXISTS checkpoints(id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL,
          created_at TEXT NOT NULL, body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS goals(ledger_id TEXT NOT NULL REFERENCES ledgers(id),
          id TEXT NOT NULL, name TEXT NOT NULL, target_cents INTEGER NOT NULL,
          saved_cents INTEGER NOT NULL DEFAULT 0, deadline TEXT NOT NULL,
          created_at TEXT NOT NULL, PRIMARY KEY(ledger_id, id));
        CREATE TABLE IF NOT EXISTS ledger_settings(ledger_id TEXT NOT NULL REFERENCES ledgers(id),
          key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(ledger_id, key));
        INSERT OR IGNORE INTO migrations VALUES(1),(2);`);
      ensureColumns(db, 'ledgers', [
        ['record_count', 'INTEGER NOT NULL DEFAULT 0'],
        ['visible_count', 'INTEGER NOT NULL DEFAULT 0'],
      ]);
      ensureColumns(db, 'records', [
        ['date', 'TEXT'], ['type', 'TEXT'], ['category', 'TEXT'], ['description', 'TEXT'],
        ['amount_cents', 'INTEGER'], ['deleted', 'INTEGER NOT NULL DEFAULT 0'], ['complete', 'INTEGER NOT NULL DEFAULT 0'],
      ]);

      if (hasMigrations && !existingVersions.some(({ version }) => version === 3)) {
        for (const row of db.all('SELECT ledger_id, id, state FROM records')) {
          const { cols } = recordCols(JSON.parse(row.state));
          db.run('UPDATE records SET date=?, type=?, category=?, description=?, amount_cents=?, deleted=?, complete=? WHERE ledger_id=? AND id=?',
            [...cols, row.ledger_id, row.id]);
        }
        db.exec(`UPDATE ledgers SET
          record_count = (SELECT COUNT(*) FROM records WHERE records.ledger_id = ledgers.id),
          visible_count = (SELECT COUNT(*) FROM records WHERE records.ledger_id = ledgers.id AND deleted = 0 AND complete = 1);`);
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS records_visible_date_order ON records(ledger_id, date) WHERE deleted = 0 AND complete = 1;
        CREATE INDEX IF NOT EXISTS records_visible_type_date ON records(ledger_id, type, date) WHERE deleted = 0 AND complete = 1;
        CREATE INDEX IF NOT EXISTS records_visible_summary ON records(ledger_id, date, type, category, amount_cents) WHERE deleted = 0 AND complete = 1;
        CREATE INDEX IF NOT EXISTS records_deleted ON records(ledger_id) WHERE deleted = 1;
        CREATE INDEX IF NOT EXISTS operations_ledger_order ON operations(ledger_id);
        INSERT OR IGNORE INTO migrations VALUES(3);`);

      if (checkedAt !== null) this.#setMeta('last-integrity-check', String(checkedAt));
      if (!this.#meta('device')) this.#setMeta('device', this.uuid());
    });
    this.deviceId = this.#meta('device');
  }

  #runQuickCheck() {
    const result = this.db.all('PRAGMA quick_check(1)');
    if (result[0]?.quick_check !== 'ok') {
      throw new Error('The local database needs recovery. Your files were kept. Export site storage before replacing them.');
    }
    return { ok: true, checkedAt: this.now(), pages: this.db.all('PRAGMA page_count')[0]?.page_count ?? 0 };
  }

  integrityCheck() {
    const result = this.#runQuickCheck();
    this.#atomic(() => this.#setMeta('last-integrity-check', String(result.checkedAt)));
    return result;
  }

  #flushTxCounts(id = null) {
    if (!this.#txCounts) return;
    if (id !== null) {
      const c = this.#txCounts.get(id);
      if (c && (c.recordDelta || c.visibleDelta)) {
        this.db.run('UPDATE ledgers SET record_count=record_count+?, visible_count=visible_count+? WHERE id=?',
          [c.recordDelta, c.visibleDelta, id]);
        c.recordDelta = 0; c.visibleDelta = 0;
      }
      return;
    }
    for (const [ledgerId, c] of this.#txCounts) {
      if (c.recordDelta || c.visibleDelta) {
        this.db.run('UPDATE ledgers SET record_count=record_count+?, visible_count=visible_count+? WHERE id=?',
          [c.recordDelta, c.visibleDelta, ledgerId]);
        c.recordDelta = 0; c.visibleDelta = 0;
      }
    }
  }

  #flushTxClock() {
    if (this.#txClockDirty) {
      this.db.run('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['clock', String(this.#txClock)]);
      this.#txClockDirty = false;
    }
  }

  #flushTxState() {
    this.#flushTxCounts();
    this.#flushTxClock();
  }

  #meta(key) {
    if (key === 'clock') this.#flushTxClock();
    return this.db.all('SELECT value FROM metadata WHERE key=?', [key])[0]?.value;
  }

  #setMeta(key, value) {
    if (key === 'clock' && this.#txCounts) {
      this.#txClock = String(value);
      this.#txClockDirty = false;
    }
    this.db.run('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, String(value)]);
  }

  #atomic(fn) {
    const outer = !this.#txCounts;
    if (outer) {
      this.db.exec('BEGIN IMMEDIATE');
      this.#txCounts = new Map();
      this.#txClock = null;
      this.#txClockDirty = false;
    }
    try {
      const result = fn();
      if (outer) { this.#flushTxState(); this.db.exec('COMMIT'); }
      return result;
    } catch (error) {
      if (outer) {
        try { this.db.exec('ROLLBACK'); } catch { /* SQLite may have already auto-rolled back */ }
      }
      throw error;
    } finally {
      if (outer) { this.#txCounts = null; this.#txClock = null; this.#txClockDirty = false; }
    }
  }

  #ensureLedger(id, name = 'My ledger') {
    this.db.run('INSERT OR IGNORE INTO ledgers(id,name) VALUES(?,?)', [id, name]);
  }

  #ledger(id) {
    this.#flushTxCounts(id);
    const l = this.db.all('SELECT id, name, record_count, visible_count FROM ledgers WHERE id=?', [id])[0];
    assert(l, 'Ledger not found.');
    return l;
  }

  #isRecoveredId(id) {
    return typeof id === 'string' && id.startsWith('recovery:');
  }

  #states(id) {
    this.#ledger(id);
    return this.db.all('SELECT state FROM records WHERE ledger_id=? ORDER BY rowid', [id]).map(({ state }) => JSON.parse(state));
  }

  #record(id, recordId) {
    const row = this.db.all('SELECT state FROM records WHERE ledger_id=? AND id=?', [id, recordId])[0];
    return row && JSON.parse(row.state);
  }

  #clock() {
    if (this.#txCounts) {
      if (this.#txClock === null) this.#txClock = this.#meta('clock') || '';
      this.#txClock = nextClock(this.#txClock, this.deviceId, this.now());
      this.#txClockDirty = true;
      return this.#txClock;
    }
    const value = nextClock(this.#meta('clock'), this.deviceId, this.now());
    this.#setMeta('clock', value);
    return value;
  }

  #apply(id, op) {
    validateOperation(op, this.now());
    assert(op.ledgerId === (id === 'sample' ? 'sample' : 'main'), 'Operation belongs to a different ledger.');
    if (this.db.all('SELECT 1 FROM operations WHERE ledger_id=? AND id=?', [id, op.id]).length) return;
    const oldRow = this.db.all('SELECT state, deleted, complete FROM records WHERE ledger_id=? AND id=?', [id, op.recordId])[0];
    const old = oldRow ? JSON.parse(oldRow.state) : undefined;
    let counts = this.#txCounts?.get(id);
    if (!counts) {
      const ledgerRow = this.#ledger(id);
      counts = { recordCount: ledgerRow.record_count, visibleCount: ledgerRow.visible_count, recordDelta: 0, visibleDelta: 0 };
      if (this.#txCounts) this.#txCounts.set(id, counts);
    }
    if (!old) assert(counts.recordCount < MAX_RECORDS, 'Ledger has reached 200,000 records.');
    const state = mergeOperation(old, op);
    const { deleted, complete, cols } = recordCols(state);
    this.db.run(
      `INSERT INTO records(ledger_id,id,state,date,type,category,description,amount_cents,deleted,complete)
       VALUES(?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(ledger_id,id) DO UPDATE SET
         state=excluded.state, date=excluded.date, type=excluded.type, category=excluded.category,
         description=excluded.description, amount_cents=excluded.amount_cents, deleted=excluded.deleted, complete=excluded.complete`,
      [id, op.recordId, JSON.stringify(state), ...cols],
    );
    const recordDelta = old ? 0 : 1;
    const visibleDelta = (deleted === 0 && complete === 1 ? 1 : 0) - (oldRow && oldRow.deleted === 0 && oldRow.complete === 1 ? 1 : 0);
    if (recordDelta || visibleDelta) {
      counts.recordCount += recordDelta; counts.visibleCount += visibleDelta;
      if (this.#txCounts) { counts.recordDelta += recordDelta; counts.visibleDelta += visibleDelta; }
      else this.db.run('UPDATE ledgers SET record_count=record_count+?, visible_count=visible_count+? WHERE id=?', [recordDelta, visibleDelta, id]);
    }
    this.db.run('INSERT INTO operations(ledger_id,id,body,pending,received_at) VALUES(?,?,?,0,?)', [id, op.id, JSON.stringify(op), new Date(this.now()).toISOString()]);
    if (this.#txCounts) {
      if (this.#txClock === null) this.#txClock = this.#meta('clock') || '';
      if (!this.#txClock || op.clock > this.#txClock) { this.#txClock = op.clock; this.#txClockDirty = true; }
    } else if (!this.#meta('clock') || op.clock > this.#meta('clock')) {
      this.#setMeta('clock', op.clock);
    }
  }

  #makeOperation(id, recordId, kind, fields = {}, restores = []) {
    return { protocol: PROTOCOL, id: this.uuid(), ledgerId: id === 'sample' ? 'sample' : 'main', deviceId: this.deviceId, recordId, clock: this.#clock(), kind, fields, restores };
  }

  #writeEntry(id, entry, editing = false, baseline = null) {
    validateEntry(entry);
    this.#ledger(id);
    const old = this.#record(id, entry.id);
    assert(!old || !isDeleted(old), 'This entry was deleted. Restore it from Data & backups before editing.');
    assert(!editing || old, 'This transaction no longer exists.');
    const fields = entryFields(entry);
    if (baseline) { validateEntry(baseline); assert(baseline.id === entry.id, 'Invalid edit baseline.'); }
    const previous = baseline ? entryFields(baseline) : old?.values;
    if (previous) for (const key of groups) if (JSON.stringify(fields[key]) === JSON.stringify(previous[key])) delete fields[key];
    if (Object.keys(fields).length) this.#apply(id, this.#makeOperation(id, entry.id, 'put', fields));
  }

  #distinctMonths(id) {
    return this.db.all(
      `WITH RECURSIVE months(m) AS (
         SELECT substr(MAX(date), 1, 7) FROM records WHERE ledger_id=? AND deleted=0 AND complete=1
         UNION ALL
         SELECT (SELECT substr(MAX(date), 1, 7) FROM records WHERE ledger_id=? AND deleted=0 AND complete=1 AND date < months.m || '-01')
         FROM months WHERE months.m IS NOT NULL
       )
       SELECT m AS month FROM months WHERE m IS NOT NULL`,
      [id, id],
    ).map(({ month }) => month);
  }

  #latestExpenseDate(id, prefix = '') {
    const range = dateFilter(prefix);
    return this.db.all(
      `SELECT date FROM records WHERE ledger_id=? AND deleted=0 AND complete=1 AND type='expense'${range.sql} ORDER BY date DESC, rowid DESC LIMIT 1`,
      [id, ...range.params],
    )[0]?.date ?? null;
  }

  #createQuerySource(id) {
    return {
      summarize: (filters = {}) => {
        const { where, params } = buildWhere(id, filters);
        return {
          summary: summarizeBuckets(this.db.all(
            `SELECT type, category, COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS amount FROM records WHERE ${where} GROUP BY type, category`,
            params,
          )),
          entries: [],
        };
      },
      comparisonPeriod: (month) => {
        const range = dateFilter(month);
        const row = this.db.all(
          `SELECT COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS total FROM records WHERE ledger_id=? AND deleted=0 AND complete=1 AND type='expense'${range.sql}`,
          [id, ...range.params],
        )[0];
        return { month, total: Number(row.total), count: Number(row.count), entries: [] };
      },
      maxEntries: (filters = {}) => {
        const { where, params } = buildWhere(id, { ...filters, amountCents: null });
        const stats = this.db.all(
          `SELECT COUNT(*) AS count, COALESCE(MAX(amount_cents), 0) AS maxCents FROM records WHERE ${where}`,
          params,
        )[0];
        const totalScanned = Number(stats?.count ?? 0);
        const maxCents = Number(stats?.maxCents ?? 0);
        if (!totalScanned || !maxCents) return { maxCents: 0, entries: [], totalScanned };
        const rows = this.db.all(
          `SELECT id, date, description, type, category, amount_cents AS amountCents FROM records WHERE ${where} AND amount_cents=? ORDER BY date DESC, description ASC`,
          [...params, maxCents],
        );
        return { maxCents, entries: rows.map(rowToEntry), totalScanned };
      },
      listGoals: () => this.listGoals(id),
      getAlertThreshold: () => this.getAlertThreshold(id),
      addTransaction: (entry) => this.save(id, { id: this.uuid(), ...entry }, false, null),
      createGoal: (spec) => this.createGoal(id, spec),
      contributeGoal: (name, amountCents) => this.contributeGoal(id, name, amountCents),
      deleteGoal: (name) => this.deleteGoal(id, name),
      setAlertThreshold: (pct) => this.setAlertThreshold(id, pct),
    };
  }

  #statusFromRow(l) {
    return {
      id: l.id,
      name: l.name,
      deviceId: this.deviceId,
      records: l.record_count,
      visible: l.visible_count,
      isRecovered: this.#isRecoveredId(l.id),
    };
  }

  #history(id) {
    const deleted = this.db.all('SELECT state FROM records WHERE ledger_id=? AND deleted=1 ORDER BY rowid', [id])
      .map(({ state }) => materialize(JSON.parse(state)) || { id: JSON.parse(state).id, description: 'Deleted entry awaiting its creation' });
    const changes = this.db.all('SELECT body, received_at FROM operations WHERE ledger_id=? ORDER BY rowid DESC LIMIT 60', [id])
      .map(({ body, received_at }) => ({ received_at, ...JSON.parse(body) }));
    const currentAmounts = {};
    for (const change of changes) {
      if (!change.fields?.amountCents || change.recordId in currentAmounts) continue;
      const row = this.db.all('SELECT amount_cents AS amountCents FROM records WHERE ledger_id=? AND id=? AND deleted=0 AND complete=1', [id, change.recordId])[0];
      if (row) currentAmounts[change.recordId] = row.amountCents;
    }
    return { deleted, changes, currentAmounts };
  }

  #checkpoints(id) {
    return this.db.all('SELECT id,created_at FROM checkpoints WHERE ledger_id=? ORDER BY created_at DESC, rowid DESC', [id]);
  }

  #listLedgers() {
    return this.db.all('SELECT id, name FROM ledgers ORDER BY rowid')
      .map((l) => ({ ...l, isRecovered: this.#isRecoveredId(l.id) }));
  }

  #writeCheckpoint(id, force = false) {
    const ledger = this.#ledger(id);
    const stamp = new Date(this.now()).toISOString();
    const last = this.db.all('SELECT created_at, body FROM checkpoints WHERE ledger_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1', [id])[0];
    if (!force && last && stamp.slice(0, 10) === last.created_at.slice(0, 10)) return false;
    const maxOpRowid = this.#opSeq(id);
    if (!force && last) {
      const prev = JSON.parse(last.body);
      if (prev.format === 'pocket-ledger-watermark' && prev.maxOpRowid === maxOpRowid) return false;
    }
    const watermark = {
      format: 'pocket-ledger-watermark',
      version: 1,
      exportedAt: stamp,
      ledger: { id: ledger.id, name: ledger.name },
      maxOpRowid,
    };
    this.db.run('INSERT INTO checkpoints VALUES(?,?,?,?)', [this.uuid(), id, stamp, JSON.stringify(watermark)]);
    this.db.run('DELETE FROM checkpoints WHERE ledger_id=? AND id NOT IN (SELECT id FROM checkpoints WHERE ledger_id=? ORDER BY created_at DESC, rowid DESC LIMIT 5)', [id, id]);
    return true;
  }

  #opSeq(id) { return this.db.all('SELECT COALESCE(MAX(rowid), 0) AS seq FROM operations WHERE ledger_id=?', [id])[0].seq; }

  activePersonalId() {
    return this.#meta('active-personal') || 'personal';
  }

  bootState() {
    if (!this.#meta('legacy-imported')) return { initialized: false };
    const personalId = this.activePersonalId();
    return {
      initialized: true,
      mode: this.#meta('mode') === 'personal' ? 'personal' : 'sample',
      personalId,
      personalLedgerName: this.#ledger(personalId).name,
      deviceId: this.deviceId,
    };
  }

  initialize({ sample, personal, mode, migrationError }) {
    if (!this.#meta('legacy-imported')) this.#atomic(() => {
      this.#ensureLedger('sample', 'Sample ledger'); this.#ensureLedger('personal');
      assert(!migrationError, migrationError);
      for (const [id, entries] of [['sample', sample], ['personal', personal]]) {
        assert(Array.isArray(entries) && entries.length <= MAX_RECORDS, 'The old ledger is too large or damaged. Export the original browser data before continuing.');
        const ids = new Set();
        for (const entry of entries) {
          validateEntry(entry);
          assert(!ids.has(entry.id), 'Duplicate IDs in the old ledger. Original data has been kept.');
          ids.add(entry.id); this.#writeEntry(id, entry);
        }
      }
      this.#setMeta('legacy-imported', '1');
      this.#setMeta('active-personal', 'personal');
      this.#setMeta('mode', mode === 'personal' ? 'personal' : 'sample');
    });
    return this.bootState();
  }

  status(id) {
    return this.#statusFromRow(this.#ledger(id));
  }

  summary(id, period = '') {
    this.#ledger(id);
    return this.#createQuerySource(id).summarize({ prefix: period }).summary;
  }

  /** Returns a consistent single-read snapshot of status, resolved period, page, latest expense date, summary, goals, and alert state. */
  workspaceSnapshot(
    id,
    { currentMonth = '', period = '', reselect = false, selectRecordedIfEmpty = false, view = 'overview', typeFilter = 'all', pageSize = 100, todayIso = '' } = {},
  ) {
    const ledgerRow = this.#ledger(id);
    const status = this.#statusFromRow(ledgerRow);
    const recordedMonths = this.#distinctMonths(id);
    const { months, period: resolvedPeriod } = resolveSnapshotPeriod(id, recordedMonths, {
      currentMonth, period, reselect, selectRecordedIfEmpty,
    });
    const overview = view === 'overview';
    const transactionsPage = this.listTransactionsPage(id, {
      prefix: resolvedPeriod,
      type: overview ? 'all' : typeFilter,
      limit: overview ? 5 : pageSize,
      cursor: null,
      includeTotal: true,
    });
    const latestExpenseDate = this.#latestExpenseDate(id, resolvedPeriod);
    const summary = overview ? this.#createQuerySource(id).summarize({ prefix: resolvedPeriod }).summary : null;
    const alertThresholdPct = this.getAlertThreshold(id);
    const resolvedToday = validDate(todayIso) ? todayIso : localDateKey(new Date(this.now()));
    const goals = this.listGoals(id).map((g) => computeGoalProgress(g, resolvedToday));
    const overviewAlert = summary
      ? evaluateOverspendingAlert({
        income: summary.income,
        spending: summary.spending,
        thresholdPct: alertThresholdPct,
        periodLabel: resolvedPeriod ? `in ${displayMonth(resolvedPeriod)}` : 'across all dates',
      })
      : null;
    return {
      status,
      months,
      recordedMonths,
      period: resolvedPeriod,
      transactionsPage,
      latestExpenseDate,
      summary,
      goals,
      alertThresholdPct,
      overviewAlert,
    };
  }

  /** Returns a consistent single-read snapshot for the Data & backups dialog. */
  dataPanelSnapshot(id) {
    const status = this.status(id);
    return {
      status,
      history: this.#history(id),
      checkpoints: this.#checkpoints(id),
      ledgers: this.#listLedgers(),
    };
  }

  listTransactions(id, filters = {}) {
    this.#ledger(id);
    const { where, params } = buildWhere(id, filters);
    return this.db.all(
      `SELECT id, date, description, type, category, amount_cents AS amountCents FROM records WHERE ${where} ORDER BY rowid`,
      params,
    ).map(rowToEntry);
  }

  listTransactionsPage(id, { prefix = '', startDate = '', endDate = '', type = 'all', category = '', amountCents = null, limit = 100, cursor = null, includeTotal = false } = {}) {
    const ledger = this.#ledger(id);
    const pageSize = Math.max(1, Math.min(500, Number(limit) || 100));
    const { where, params } = buildWhere(id, { prefix, startDate, endDate, type, category, amountCents });
    const total = (!cursor || includeTotal)
      ? (!prefix && !startDate && !endDate && (!type || type === 'all') && !category && amountCents === null ? ledger.visible_count : this.db.all(`SELECT COUNT(*) AS n FROM records WHERE ${where}`, params)[0].n)
      : undefined;
    const seekParams = [...params];
    let seekSql = where;
    if (cursor && typeof cursor.date === 'string' && Number.isInteger(cursor.rowid)) {
      seekSql += ' AND (date, rowid) < (?, ?)';
      seekParams.push(cursor.date, cursor.rowid);
    }
    seekParams.push(pageSize + 1);
    const fetched = this.db.all(
      `SELECT rowid, id, date, description, type, category, amount_cents AS amountCents FROM records WHERE ${seekSql} ORDER BY date DESC, rowid DESC LIMIT ?`,
      seekParams,
    );
    const hasMore = fetched.length > pageSize;
    const pageRows = hasMore ? fetched.slice(0, pageSize) : fetched;
    const last = pageRows.at(-1);
    return { rows: pageRows.map(rowToEntry), total, hasMore, nextCursor: hasMore && last ? { date: last.date, rowid: last.rowid } : null };
  }

  getTransaction(id, recordId) {
    this.#ledger(id);
    const row = this.db.all(
      'SELECT id, date, description, type, category, amount_cents AS amountCents FROM records WHERE ledger_id=? AND id=? AND deleted=0 AND complete=1',
      [id, recordId],
    )[0];
    return row ? rowToEntry(row) : null;
  }

  answer(id, input, period, today, chatMod = this.#chat) {
    this.#ledger(id);
    assert(chatMod, 'Chat engine is not loaded.');
    const result = chatMod.answerQuestion(input, this.#createQuerySource(id), period, new Date(today), { includeEntries: false });
    return result.query ? { ...result, answeredAtOpRowid: this.#opSeq(id) } : result;
  }

  listAnswerMatches(id, query, { groupIndex = 0, limit = 100, cursor = null, includeTotal = false } = {}) {
    this.#ledger(id);
    const opSeq = this.#opSeq(id);
    return { ...this.listTransactionsPage(id, { ...getAnswerMatchFilters(query, groupIndex), limit, cursor, includeTotal }), opSeq };
  }

  listGoals(id) {
    this.#ledger(id);
    return this.db.all(
      'SELECT id, name, target_cents AS targetCents, saved_cents AS savedCents, deadline, created_at AS createdAt FROM goals WHERE ledger_id=? ORDER BY deadline ASC, name ASC',
      [id],
    );
  }

  createGoal(id, { name, targetCents, savedCents = 0, deadline }) {
    this.#ledger(id);
    const cleanName = String(name ?? '').trim();
    assert(cleanName.length >= 1 && cleanName.length <= 80, 'Enter a goal name between 1 and 80 characters.');
    const target = Math.trunc(Number(targetCents));
    const saved = Math.trunc(Number(savedCents) || 0);
    assert(Number.isSafeInteger(target) && target > 0 && target <= 999_999_999, 'Enter a positive target amount.');
    assert(Number.isSafeInteger(saved) && saved >= 0 && saved <= 999_999_999, 'Saved amount must be zero or positive.');
    assert(validDate(String(deadline ?? '')), 'Enter a valid calendar deadline date.');

    return this.#atomic(() => {
      const existing = this.db.all(
        'SELECT id FROM goals WHERE ledger_id=? AND lower(name)=lower(?)',
        [id, cleanName],
      )[0];
      assert(!existing, `A savings goal named "${cleanName}" already exists. Contribute to it or delete it first.`);
      const goalId = this.uuid();
      const createdAt = new Date(this.now()).toISOString();
      this.db.run(
        'INSERT INTO goals(ledger_id, id, name, target_cents, saved_cents, deadline, created_at) VALUES(?,?,?,?,?,?,?)',
        [id, goalId, cleanName, target, saved, deadline, createdAt],
      );
      return { id: goalId, name: cleanName, targetCents: target, savedCents: saved, deadline, createdAt };
    });
  }

  contributeGoal(id, idOrName, amountCents) {
    this.#ledger(id);
    const delta = Math.trunc(Number(amountCents));
    assert(Number.isSafeInteger(delta) && delta > 0 && delta <= 999_999_999, 'Contribution must be greater than $0.00.');
    const key = String(idOrName ?? '').trim();
    return this.#atomic(() => {
      const row = this.db.all(
        'SELECT id, name, target_cents AS targetCents, saved_cents AS savedCents, deadline, created_at AS createdAt FROM goals WHERE ledger_id=? AND (id=? OR lower(name)=lower(?)) LIMIT 1',
        [id, key, key],
      )[0];
      if (!row) return null;
      const nextSaved = Math.min(999_999_999, Number(row.savedCents) + delta);
      this.db.run('UPDATE goals SET saved_cents=? WHERE ledger_id=? AND id=?', [nextSaved, id, row.id]);
      return { ...row, savedCents: nextSaved };
    });
  }

  deleteGoal(id, idOrName) {
    this.#ledger(id);
    const key = String(idOrName ?? '').trim();
    return this.#atomic(() => {
      const row = this.db.all(
        'SELECT id, name, target_cents AS targetCents, saved_cents AS savedCents, deadline, created_at AS createdAt FROM goals WHERE ledger_id=? AND (id=? OR lower(name)=lower(?)) LIMIT 1',
        [id, key, key],
      )[0];
      if (!row) return null;
      this.db.run('DELETE FROM goals WHERE ledger_id=? AND id=?', [id, row.id]);
      return row;
    });
  }

  getAlertThreshold(id) {
    this.#ledger(id);
    const row = this.db.all(
      "SELECT value FROM ledger_settings WHERE ledger_id=? AND key='alert_threshold_pct'",
      [id],
    )[0];
    const parsed = Number(row?.value);
    return Number.isFinite(parsed) && parsed >= 1 && parsed <= 100 ? Math.round(parsed) : 80;
  }

  setAlertThreshold(id, thresholdPct) {
    this.#ledger(id);
    const pct = Math.round(Number(thresholdPct));
    assert(Number.isFinite(pct) && pct >= 1 && pct <= 100, 'Alert threshold must be between 1% and 100%.');
    this.#atomic(() => {
      this.db.run(
        "INSERT INTO ledger_settings(ledger_id, key, value) VALUES(?, 'alert_threshold_pct', ?) ON CONFLICT(ledger_id, key) DO UPDATE SET value=excluded.value",
        [id, String(pct)],
      );
    });
    return pct;
  }

  save(id, entry, editing, baseline) {
    return this.#atomic(() => {
      this.#writeEntry(id, entry, editing, baseline);
      return { id: entry.id };
    });
  }

  remove(id, recordId) {
    return this.#atomic(() => {
      assert(this.#record(id, recordId), 'Transaction not found.');
      this.#apply(id, this.#makeOperation(id, recordId, 'delete'));
      return { id: recordId };
    });
  }

  restore(id, recordId) {
    return this.#atomic(() => {
      const record = this.#record(id, recordId);
      assert(record && isDeleted(record), 'This entry is not deleted.');
      this.#apply(id, this.#makeOperation(id, recordId, 'restore', {}, record.deletes.filter((d) => !record.restored.includes(d))));
      return { id: recordId };
    });
  }

  selectPersonal(id) {
    assert(id !== 'sample', 'Choose a personal ledger.');
    this.#ledger(id);
    this.#atomic(() => { this.#setMeta('active-personal', id); this.#setMeta('mode', 'personal'); });
    return id;
  }

  deleteLedger(id) {
    assert(this.#isRecoveredId(id), 'Only recovered ledgers can be deleted.');
    this.#ledger(id);
    this.#atomic(() => {
      for (const table of ['goals', 'ledger_settings', 'checkpoints', 'operations', 'records']) {
        this.db.run(`DELETE FROM ${table} WHERE ledger_id=?`, [id]);
      }
      this.db.run('DELETE FROM ledgers WHERE id=?', [id]);
      if (this.#meta('active-personal') === id) this.#setMeta('active-personal', 'personal');
    });
    const activePersonal = this.activePersonalId();
    return { deletedId: id, activePersonal, activePersonalName: this.#ledger(activePersonal).name };
  }

  setMode(mode) {
    assert(['sample', 'personal'].includes(mode), 'Invalid ledger selection.');
    this.#atomic(() => this.#setMeta('mode', mode));
  }

  reapplyAmount(id, recordId, amountCents) {
    const state = this.#record(id, recordId);
    assert(state && !isDeleted(state), 'Restore this entry before editing.');
    return this.save(id, { ...materialize(state), amountCents }, true);
  }

  exportBackup(id, exportedAt = new Date(this.now()).toISOString()) {
    const ledger = this.#ledger(id);
    return buildBackupEnvelope({
      exportedAt,
      ledger: { id: ledger.id, name: ledger.name },
      records: this.#states(id),
      operations: this.db.all('SELECT body, received_at FROM operations WHERE ledger_id=? ORDER BY rowid', [id])
        .map(({ body, received_at }) => ({ received_at, operation: JSON.parse(body) })),
    });
  }

  checkpoint(id, force = false) { return this.#atomic(() => this.#writeCheckpoint(id, force)); }

  exportCheckpoint(id, checkpointId) {
    const row = this.db.all('SELECT created_at, body FROM checkpoints WHERE ledger_id=? AND id=?', [id, checkpointId])[0];
    assert(row, 'Checkpoint not found.');
    const parsed = JSON.parse(row.body);
    if (parsed.format === 'pocket-ledger') return parsed;
    assert(parsed.format === 'pocket-ledger-watermark' && parsed.version === 1, 'Unsupported checkpoint format.');

    const recordMap = new Map();
    const operations = this.db.all('SELECT body, received_at FROM operations WHERE ledger_id=? AND rowid <= ? ORDER BY rowid', [id, parsed.maxOpRowid])
      .map(({ body, received_at }) => {
        const operation = JSON.parse(body);
        recordMap.set(operation.recordId, mergeOperation(recordMap.get(operation.recordId), operation));
        return { received_at, operation };
      });
    const ledgerMeta = parsed.ledger?.id && parsed.ledger?.name
      ? { id: parsed.ledger.id, name: parsed.ledger.name }
      : { id, name: this.#ledger(id).name };
    return buildBackupEnvelope({
      exportedAt: parsed.exportedAt || row.created_at,
      ledger: ledgerMeta,
      records: [...recordMap.values()],
      operations,
    });
  }

  #importOperations(operations) {
    return this.#atomic(() => {
      const id = `recovery:${this.uuid()}`;
      this.#ensureLedger(id, 'Recovered ledger');
      for (const old of operations) this.#apply(id, { ...old, ledgerId: 'main' });
      this.#setMeta('active-personal', id);
      this.#setMeta('mode', 'personal');
      return id;
    });
  }

  importBackup(backup) {
    const { operations } = validateBackupPayload(backup, this.now());
    return this.#importOperations(operations);
  }

  #queryChunks(sqlPrefix, id, keys, onRow) {
    for (let i = 0; i < keys.length; i += 500) {
      const chunk = keys.slice(i, i + 500);
      if (!chunk.length) continue;
      const placeholders = chunk.map(() => '?').join(',');
      for (const row of this.db.all(`${sqlPrefix} IN (${placeholders})`, [id, ...chunk])) onRow(row);
    }
  }

  #knownOperationIds(targetId, ids) {
    this.#ledger(targetId);
    assert(Array.isArray(ids) && ids.length <= MAX_RECORDS && ids.every((id) => typeof id === 'string'), 'Invalid operation IDs.');
    const known = new Set();
    this.#queryChunks('SELECT id FROM operations WHERE ledger_id=? AND id', targetId, ids, (r) => known.add(r.id));
    return known;
  }

  #partitionCandidateRecords(target, unseenOps) {
    const candidateRecordIds = [...new Set(unseenOps.map((op) => op.recordId))];
    const existingRecordIds = new Set();
    this.#queryChunks('SELECT id FROM records WHERE ledger_id=? AND id', target.id, candidateRecordIds, (r) => existingRecordIds.add(r.id));
    let newRecords = 0;
    let updatedRecords = 0;
    for (const id of candidateRecordIds) {
      if (existingRecordIds.has(id)) updatedRecords += 1;
      else newRecords += 1;
    }
    assert(target.record_count + newRecords <= MAX_RECORDS, 'Merging would exceed the 200,000 record limit.');
    return { newRecords, updatedRecords };
  }

  #extractValidatedBackup(backup) {
    const { operations } = validateBackupPayload(backup, this.now());
    const sourceLedgerId = typeof backup?.ledger?.id === 'string' ? backup.ledger.id : null;
    return { operations, sourceLedgerId };
  }

  #analyzeMerge(targetId, { operations, sourceLedgerId }) {
    assert(targetId !== 'sample', 'Switch to a personal ledger before merging a backup pack.');
    const target = this.#ledger(targetId);
    assert(sourceLedgerId !== 'sample' && operations.every((op) => op.ledgerId !== 'sample'), 'Sample ledger data cannot be merged into a personal ledger.');

    const localOps = this.db.all('SELECT COUNT(*) AS n FROM operations WHERE ledger_id=?', [targetId])[0].n;
    const existingOps = new Map();
    this.#queryChunks('SELECT id, body FROM operations WHERE ledger_id=? AND id', targetId, operations.map((op) => op.id),
      (row) => existingOps.set(row.id, canonicalOperation(JSON.parse(row.body), 'main')));

    const unseenOps = [];
    let duplicateOps = 0;
    for (const op of operations) {
      const normalized = { ...op, ledgerId: 'main' };
      if (existingOps.has(op.id)) {
        assert(existingOps.get(op.id) === canonicalOperation(normalized, 'main'), 'An operation ID was reused with different contents.');
        duplicateOps += 1;
      } else unseenOps.push(normalized);
    }

    const { newRecords, updatedRecords } = this.#partitionCandidateRecords(target, unseenOps);
    return {
      preview: {
        targetId, targetName: target.name,
        totalOps: operations.length, newOps: unseenOps.length, duplicateOps,
        newRecords, updatedRecords,
        localOps, sharesHistory: localOps === 0 || duplicateOps > 0,
      },
      unseenOps,
      opSeq: this.#opSeq(targetId),
    };
  }

  #applyPreparedMerge(targetId, preview, unseenOps) {
    if (!unseenOps.length) return { ...preview, applied: 0, checkpointCreated: false };
    this.#atomic(() => {
      this.#writeCheckpoint(targetId, true);
      const touched = new Set();
      for (const op of unseenOps) { this.#apply(targetId, op); touched.add(op.recordId); }
      for (const recordId of touched) {
        const entry = materialize(this.#record(targetId, recordId));
        if (entry) validateEntry(entry);
      }
    });
    return { ...preview, applied: unseenOps.length, checkpointCreated: true };
  }

  /** Validates a backup once, discards duplicate record copies, and returns an opaque merge + separate-ledger plan. */
  prepareBackupImport(targetId, backup) {
    const normalized = this.#extractValidatedBackup(backup);
    let analyzed = null;
    let mergeError = '';
    try {
      analyzed = this.#analyzeMerge(targetId, normalized);
    } catch (error) {
      mergeError = error.message;
    }
    return {
      totalOps: normalized.operations.length,
      preview: analyzed?.preview ?? null,
      mergeError,
      commitMerge: (resolvedTarget = targetId) => {
        if (analyzed && resolvedTarget === targetId && this.#opSeq(resolvedTarget) === analyzed.opSeq) {
          return this.#applyPreparedMerge(resolvedTarget, analyzed.preview, analyzed.unseenOps);
        }
        const fresh = this.#analyzeMerge(resolvedTarget, normalized);
        return this.#applyPreparedMerge(resolvedTarget, fresh.preview, fresh.unseenOps);
      },
      commitSeparate: () => this.#importOperations(normalized.operations),
    };
  }

  /** Builds an opaque merge plan that hides `unseenOps`, `opSeq` staleness checks, and fallback recomputation. */
  prepareMerge(targetId, backup) {
    const normalized = this.#extractValidatedBackup(backup);
    const { preview, unseenOps, opSeq } = this.#analyzeMerge(targetId, normalized);
    return {
      preview,
      commit: (resolvedTarget = targetId) => {
        if (resolvedTarget === targetId && this.#opSeq(resolvedTarget) === opSeq) {
          return this.#applyPreparedMerge(resolvedTarget, preview, unseenOps);
        }
        const fresh = this.#analyzeMerge(resolvedTarget, normalized);
        return this.#applyPreparedMerge(resolvedTarget, fresh.preview, fresh.unseenOps);
      },
    };
  }

  mergeBackup(targetId, backup) {
    const normalized = this.#extractValidatedBackup(backup);
    const { preview, unseenOps } = this.#analyzeMerge(targetId, normalized);
    return this.#applyPreparedMerge(targetId, preview, unseenOps);
  }

  #applyOperationsBatch(targetId, unseenOps, { batchSize = 5000, onProgress, alreadyImported = 0 } = {}) {
    assert(targetId !== 'sample', 'Switch to a personal ledger before importing CSV transactions.');
    assert(Number.isInteger(batchSize) && batchSize > 0, 'Invalid batch size.');
    if (!unseenOps.length) return { status: 'committed', applied: 0, alreadyImported, total: 0 };
    const total = unseenOps.length;
    this.#atomic(() => this.#writeCheckpoint(targetId, true));
    let applied = 0;
    onProgress?.({ phase: 'importing', done: 0, total });
    for (let i = 0; i < total; i += batchSize) {
      const batch = unseenOps.slice(i, i + batchSize);
      try {
        this.#atomic(() => { for (const op of batch) this.#apply(targetId, op); });
      } catch (error) {
        if (!applied) throw error;
        return {
          status: 'partial',
          applied,
          alreadyImported,
          total,
          error: `${error.message} ${applied.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} transactions were imported. Import the same file again to continue.`,
          partialImport: { applied, total },
        };
      }
      applied += batch.length;
      onProgress?.({ phase: 'importing', done: applied, total });
    }
    return { status: 'committed', applied, alreadyImported, total };
  }

  #analyzeOperationsImport(targetId, operations) {
    assert(targetId !== 'sample', 'Switch to a personal ledger before importing CSV transactions.');
    const target = this.#ledger(targetId);
    const known = this.#knownOperationIds(target.id, operations.map((op) => op.id));
    const unseenOps = operations.filter((op) => !known.has(op.id));
    const alreadyImported = operations.length - unseenOps.length;
    const newRecords = unseenOps.length ? this.#partitionCandidateRecords(target, unseenOps).newRecords : 0;
    return {
      opSeq: this.#opSeq(target.id),
      unseenOps,
      preview: {
        targetId: target.id,
        targetName: target.name,
        totalRows: operations.length,
        newRows: unseenOps.length,
        newRecords,
        alreadyImported,
      },
    };
  }

  /** Builds an opaque batch-import plan encapsulating deduplication, sample/batch guards, staleness refresh, and partial envelopes. */
  prepareOperationsImport(targetId, operations) {
    let snapshot = this.#analyzeOperationsImport(targetId, operations);
    const refresh = (resolvedTarget = snapshot.preview.targetId) => {
      snapshot = this.#analyzeOperationsImport(resolvedTarget, operations);
      return snapshot.preview;
    };

    return {
      get preview() { return snapshot.preview; },
      commit: (resolvedTarget = snapshot.preview.targetId, { batchSize = 5000, onProgress } = {}) => {
        assert(resolvedTarget !== 'sample', 'Switch to a personal ledger before importing CSV transactions.');
        assert(Number.isInteger(batchSize) && batchSize > 0, 'Invalid batch size.');
        if (resolvedTarget !== snapshot.preview.targetId || this.#opSeq(resolvedTarget) !== snapshot.opSeq) {
          refresh(resolvedTarget);
        }
        const result = this.#applyOperationsBatch(resolvedTarget, snapshot.unseenOps, {
          batchSize,
          onProgress,
          alreadyImported: snapshot.preview.alreadyImported,
        });
        if (result.status === 'partial') {
          let refreshedPreview = null;
          try { refreshedPreview = refresh(resolvedTarget); } catch { /* preserve partial recovery envelope */ }
          return { ...result, preview: refreshedPreview };
        }
        return result;
      },
    };
  }
}
