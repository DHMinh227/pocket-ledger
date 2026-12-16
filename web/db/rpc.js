import { LedgerEngine } from './engine.js';
import { LedgerTransfer } from './transfer.js';

const WORKER_COMMANDS = {
  bootState: ({ engine }) => () => engine.bootState(),
  initialize: ({ engine, loadSampleLedger }) => async (legacy = {}) => {
    const current = engine.bootState();
    if (current.initialized) return current;
    const data = legacy && typeof legacy === 'object' ? legacy : {};
    if (data.migrationError) return engine.initialize(data);
    let { sample } = data;
    if (sample == null) {
      sample = Array.isArray(data.sampleV2)
        ? data.sampleV2
        : (await loadSampleLedger()).expandSampleLedger(data.legacySample ?? null);
    }
    return engine.initialize({ ...data, sample, personal: data.personal ?? [] });
  },
  preloadChat: ({ ensureChat }) => async () => {
    await ensureChat();
    return true;
  },
  integrityCheck: ({ engine }) => () => engine.integrityCheck(),
  workspaceSnapshot: ({ engine }) => (...args) => engine.workspaceSnapshot(...args),
  dataPanelSnapshot: ({ engine }) => (...args) => engine.dataPanelSnapshot(...args),
  exportFile: ({ transfer }) => (...args) => transfer.exportFile(...args),
  stageImport: ({ transfer }) => (...args) => transfer.stageImport(...args),
  unlockImport: ({ transfer }) => (...args) => transfer.unlockImport(...args),
  commitImport: ({ transfer }) => (...args) => transfer.commitImport(...args),
  clearImport: ({ transfer }) => (...args) => transfer.clearImport(...args),
  listTransactionsPage: ({ engine }) => (...args) => engine.listTransactionsPage(...args),
  getTransaction: ({ engine }) => (...args) => engine.getTransaction(...args),
  answer: ({ engine, ensureChat }) => async (id, input, period, today) => {
    const chat = await ensureChat();
    return engine.answer(id, input, period, today, chat);
  },
  listAnswerMatches: ({ engine }) => (...args) => engine.listAnswerMatches(...args),
  save: ({ engine }) => (...args) => engine.save(...args),
  remove: ({ engine }) => (...args) => engine.remove(...args),
  restore: ({ engine }) => (...args) => engine.restore(...args),
  checkpoint: ({ engine }) => (...args) => engine.checkpoint(...args),
  reapplyAmount: ({ engine }) => (...args) => engine.reapplyAmount(...args),
  setMode: ({ engine }) => (...args) => engine.setMode(...args),
  selectPersonal: ({ engine }) => (...args) => engine.selectPersonal(...args),
  deleteLedger: ({ engine }) => (...args) => engine.deleteLedger(...args),
  createGoal: ({ engine }) => (...args) => engine.createGoal(...args),
  contributeGoal: ({ engine }) => (...args) => engine.contributeGoal(...args),
  deleteGoal: ({ engine }) => (...args) => engine.deleteGoal(...args),
  setAlertThreshold: ({ engine }) => (...args) => engine.setAlertThreshold(...args),
};

export const ALLOWED_METHODS = new Set(Object.keys(WORKER_COMMANDS));
const MUTATING_COMMANDS = new Set([
  'initialize',
  'commitImport',
  'save',
  'remove',
  'restore',
  'checkpoint',
  'reapplyAmount',
  'setMode',
  'selectPersonal',
  'deleteLedger',
  'createGoal',
  'contributeGoal',
  'deleteGoal',
  'setAlertThreshold',
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function extractTransferables(result) {
  if (result?.bytes instanceof Uint8Array && result.bytes.byteOffset === 0 && result.bytes.byteLength === result.bytes.buffer.byteLength) {
    return [result.bytes.buffer];
  }
  if (result?.bytes instanceof ArrayBuffer) return [result.bytes];
  return [];
}

/** Composes engine, transfer, and lazy worker loaders into one declarative allowlisted command map. */
export function createWorkerHandlers(
  engine,
  {
    transfer = new LedgerTransfer(engine),
    loadSampleLedger = () => import('../sample-ledger.js'),
    loadChat = () => import('../chat.js'),
    onMutate = null,
  } = {},
) {
  let chatModule = null;
  let chatPromise = null;

  function ensureChat() {
    if (chatModule) return Promise.resolve(chatModule);
    if (!chatPromise) {
      chatPromise = Promise.resolve().then(() => loadChat())
        .then((mod) => { chatModule = mod; return mod; })
        .catch((err) => { chatPromise = null; throw err; });
    }
    return chatPromise;
  }

  const deps = { engine, transfer, loadSampleLedger, ensureChat };
  return Object.fromEntries(Object.entries(WORKER_COMMANDS).map(([name, make]) => {
    const handler = make(deps);
    if (typeof onMutate === 'function' && (MUTATING_COMMANDS.has(name) || name === 'answer')) {
      return [name, async (...args) => {
        const result = await handler(...args);
        if (MUTATING_COMMANDS.has(name) || result?.dataChanged) {
          await onMutate(name, result);
        }
        return result;
      }];
    }
    return [name, handler];
  }));
}

/** Creates a serialized, allowlisted, domain-agnostic RPC command dispatcher. */
export function createRpcDispatcher(getHandlers) {
  let queue = Promise.resolve();

  function dispatch(method, args = [], { onProgress = null } = {}) {
    const run = async () => {
      const handlers = typeof getHandlers === 'function' ? await getHandlers() : await getHandlers;
      if (!ALLOWED_METHODS.has(method) || typeof handlers?.[method] !== 'function') {
        throw new Error('Unsupported database command.');
      }
      let callArgs = args;
      if (typeof onProgress === 'function') {
        callArgs = callArgs.length && isPlainObject(callArgs.at(-1))
          ? [...callArgs.slice(0, -1), { ...callArgs.at(-1), onProgress }]
          : [...callArgs, { onProgress }];
      }
      return handlers[method](...callArgs);
    };
    const task = queue.then(run, run);
    queue = task.catch(() => {});
    return task;
  }

  return { dispatch };
}

/** Acquires an exclusive Web Lock (`ifAvailable: true`), runs `init()`, and releases the lock immediately if `init()` throws. */
export async function withExclusiveLock(locks, name, init) {
  if (!locks?.request) {
    throw new Error('This browser cannot safely coordinate database tabs. Use a current Chrome, Edge, Firefox, or Safari.');
  }
  let resolveAcquired;
  let releaseLock = () => {};
  const acquired = new Promise((resolve) => { resolveAcquired = resolve; });
  locks.request(name, { ifAvailable: true }, async (lock) => {
    if (!lock) {
      resolveAcquired(false);
      return;
    }
    const hold = new Promise((resolve) => { releaseLock = resolve; });
    resolveAcquired(true);
    await hold;
  }).catch(() => resolveAcquired(false));

  if (!await acquired) {
    throw new Error('Pocket Ledger is already open in another tab. Close that tab, then retry here.');
  }
  try {
    return await init();
  } catch (error) {
    releaseLock();
    throw error;
  }
}

/**
 * Coordinates Web Lock acquisition, OPFS SAH pool open, SQLite handle open, and worker handler setup.
 * On any failure, closes SQLite then non-destructively pauses the VFS (`pauseVfs`, never `removeVfs`)
 * before releasing the Web Lock.
 */
export async function bootstrapLockedWorker({
  locks,
  lockName = 'pocket-ledger-database',
  openPool,
  openDb,
  createHandlers,
}) {
  return withExclusiveLock(locks, lockName, async () => {
    let pool = null;
    let sqlite = null;
    try {
      pool = await openPool();
      sqlite = await openDb(pool);
      return await createHandlers(sqlite);
    } catch (error) {
      try { sqlite?.close?.(); } catch {}
      try { pool?.pauseVfs?.(); } catch {}
      throw error;
    }
  });
}

/** Binds Worker/MessagePort `onmessage` traffic to the shared sequential RPC dispatcher. */
export function bindWorkerRpc(port, getHandlers) {
  const dispatcher = createRpcDispatcher(getHandlers);
  port.onmessage = ({ data: { id, method, args = [], hasProgress = false } }) => {
    const onProgress = hasProgress ? (progress) => port.postMessage({ id, progress }) : null;
    dispatcher.dispatch(method, args, { onProgress })
      .then((result) => port.postMessage({ id, result }, extractTransferables(result)))
      .catch((error) => port.postMessage({ id, error: error?.message || 'Database error.' }));
  };
  return dispatcher;
}

/** In-process `database.call(...)` adapter for Node tests routed through the same RPC allowlist & queue. */
export function createInProcessDatabase(engineOrHandlers, handlerOptions) {
  const handlers = engineOrHandlers instanceof LedgerEngine
    ? createWorkerHandlers(engineOrHandlers, handlerOptions)
    : engineOrHandlers;
  const dispatcher = createRpcDispatcher(handlers);
  return {
    call(method, args = [], { onProgress = null } = {}) {
      return dispatcher.dispatch(method, args, { onProgress });
    },
    close() {},
  };
}
