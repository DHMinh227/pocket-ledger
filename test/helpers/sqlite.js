import { DatabaseSync } from 'node:sqlite';
import { LedgerEngine } from '../../web/db/engine.js';
import { LedgerTransfer } from '../../web/db/transfer.js';
import * as chat from '../../web/chat.js';
import sample from '../../web/sample-transactions.json' with { type: 'json' };

export function createSqliteDb(path = ':memory:') {
  const sqlite = new DatabaseSync(path);
  const db = {
    exec: (sql) => sqlite.exec(sql),
    run: (sql, params = []) => sqlite.prepare(sql).run(...params),
    all: (sql, params = []) => sqlite.prepare(sql).all(...params),
  };
  return {
    db,
    sqlite,
    close: () => sqlite.close(),
  };
}

export function createTestEngine({
  path = ':memory:',
  withChat = false,
  initialize = true,
  initOptions = { sample, personal: [], mode: 'personal' },
  ...engineOptions
} = {}) {
  const { db, sqlite, close } = createSqliteDb(path);
  const engine = new LedgerEngine(db, {
    ...(withChat ? { chat } : {}),
    ...engineOptions,
  });
  const transfer = new LedgerTransfer(engine);
  if (initialize) {
    engine.initialize(initOptions);
  }
  return { engine, transfer, db, sqlite, close };
}

export function createSpyEngine({
  path = ':memory:',
  withChat = false,
  initialize = true,
  initOptions = { sample, personal: [], mode: 'personal' },
  ...engineOptions
} = {}) {
  const queries = [];
  const sqlite = new DatabaseSync(path);
  const db = {
    exec: (sql) => sqlite.exec(sql),
    run: (sql, params = []) => sqlite.prepare(sql).run(...params),
    all: (sql, params = []) => {
      queries.push(sql);
      return sqlite.prepare(sql).all(...params);
    },
  };
  const engine = new LedgerEngine(db, {
    ...(withChat ? { chat } : {}),
    ...engineOptions,
  });
  const transfer = new LedgerTransfer(engine);
  if (initialize) {
    engine.initialize(initOptions);
  }
  return {
    engine,
    transfer,
    db,
    sqlite,
    queries,
    close: () => sqlite.close(),
  };
}
