import test from 'node:test';
import assert from 'node:assert/strict';
import { GoogleAccount } from '../web/auth/google.js';

function makeMockSdkUrl(handlers) {
  const registry = globalThis.__mockFirebaseRegistry ??= new Map();
  const key = `sdk_${Math.random().toString(36).slice(2)}`;
  registry.set(key, handlers);
  const code = `
    const h = globalThis.__mockFirebaseRegistry.get(${JSON.stringify(key)});
    export function initializeApp(cfg) { return h.initializeApp(cfg); }
    export function getAuth(app) { return h.getAuth(app); }
    export function onAuthStateChanged(auth, next, err) { return h.onAuthStateChanged(auth, next, err); }
    export class GoogleAuthProvider {}
    export function signInWithPopup(auth, provider) { return h.signInWithPopup(auth, provider); }
    export function signOut(auth) { return h.signOut(auth); }
  `;
  return {
    url: `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`,
    cleanup: () => registry.delete(key),
  };
}

test('GoogleAccount.initialize safely ignores missing, partial, or whitespace-only firebase config', async () => {
  let sdkImported = false;
  const mock = makeMockSdkUrl({
    initializeApp: () => { sdkImported = true; return {}; },
    getAuth: () => ({}),
    onAuthStateChanged: (_a, next) => { next(null); return () => {}; },
    signInWithPopup: async () => {},
    signOut: async () => {},
  });
  try {
    for (const cfg of [
      null,
      undefined,
      {},
      { firebase: null },
      { firebase: {} },
      { firebase: { apiKey: '   ', projectId: 'proj' } },
      { firebase: { apiKey: 'key', projectId: '   ' } },
      { firebase: { apiKey: 123, projectId: 'proj' } },
    ]) {
      const account = new GoogleAccount(cfg, mock.url);
      await account.initialize();
      assert.equal(account.user, null);
    }
    assert.equal(sdkImported, false);
  } finally {
    mock.cleanup();
  }
});

test('GoogleAccount.initialize deduplicates concurrent calls cleanly', async () => {
  let initCount = 0;
  let listenerCount = 0;
  let triggerAuth;
  const mock = makeMockSdkUrl({
    initializeApp: () => { initCount++; return { name: 'app' }; },
    getAuth: () => ({ app: 'app' }),
    onAuthStateChanged: (_auth, next) => {
      listenerCount++;
      triggerAuth = next;
      return () => {};
    },
    signInWithPopup: async () => {},
    signOut: async () => {},
  });
  try {
    const account = new GoogleAccount({ firebase: { apiKey: 'k', projectId: 'p' } }, mock.url);
    const p1 = account.initialize();
    const p2 = account.initialize();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(initCount, 1);
    assert.equal(listenerCount, 1);
    const user = { uid: 'u-1', getIdToken: async () => 'tok-1' };
    triggerAuth(user);
    await Promise.all([p1, p2]);
    assert.equal(account.user, user);
  } finally {
    mock.cleanup();
  }
});

test('GoogleAccount.initialize clears partial state on failure and allows clean retry', async () => {
  let failInit = true;
  const mock = makeMockSdkUrl({
    initializeApp: () => {
      if (failInit) throw new Error('sdk init boom');
      return { ok: true };
    },
    getAuth: () => ({ ok: true }),
    onAuthStateChanged: (_auth, next) => {
      next({ uid: 'recovered', getIdToken: async () => 'tok-rec' });
      return () => {};
    },
    signInWithPopup: async () => {},
    signOut: async () => {},
  });
  try {
    const brokenUrl = new GoogleAccount({ firebase: { apiKey: 'k', projectId: 'p' } }, 'data:text/javascript,throw%20new%20Error(%22bad%20module%22)');
    await assert.rejects(() => brokenUrl.initialize(), /bad module/);
    await assert.rejects(() => brokenUrl.signIn(), /Firebase project configuration/);

    const account = new GoogleAccount({ firebase: { apiKey: 'k', projectId: 'p' } }, mock.url);
    await assert.rejects(() => account.initialize(), /sdk init boom/);
    await assert.rejects(() => account.signIn(), /Firebase project configuration/);

    failInit = false;
    await account.initialize();
    assert.equal(account.user?.uid, 'recovered');
    assert.equal(await account.token(), 'tok-rec');
  } finally {
    mock.cleanup();
  }
});

test('GoogleAccount.initialize rejects instead of hanging if onAuthStateChanged reports an error', async () => {
  const mock = makeMockSdkUrl({
    initializeApp: () => ({}),
    getAuth: () => ({}),
    onAuthStateChanged: (_auth, _next, onError) => {
      queueMicrotask(() => onError?.(new Error('auth listener failed')));
      return () => {};
    },
    signInWithPopup: async () => {},
    signOut: async () => {},
  });
  try {
    const account = new GoogleAccount({ firebase: { apiKey: 'k', projectId: 'p' } }, mock.url);
    const result = await Promise.race([
      account.initialize().then(() => 'resolved', (err) => `rejected:${err.message}`),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 150)),
    ]);
    assert.equal(result, 'rejected:auth listener failed');
  } finally {
    mock.cleanup();
  }
});

test('GoogleAccount.signOut clears cached user immediately even before async listener fires', async () => {
  let signOutCalls = 0;
  let changeEvents = 0;
  const user = { uid: 'alice', getIdToken: async () => 'stale-token' };
  const mock = makeMockSdkUrl({
    initializeApp: () => ({}),
    getAuth: () => ({}),
    onAuthStateChanged: (_auth, next) => {
      next(user);
      return () => {};
    },
    signInWithPopup: async () => {},
    signOut: async () => { signOutCalls++; }, // intentionally does NOT invoke next(null) synchronously
  });
  try {
    const account = new GoogleAccount({ firebase: { apiKey: 'k', projectId: 'p' } }, mock.url);
    account.addEventListener('change', () => { changeEvents++; });
    await account.initialize();
    assert.equal(await account.token(), 'stale-token');

    await account.signOut();
    assert.equal(signOutCalls, 1);
    assert.equal(account.user, null);
    assert.equal(changeEvents, 2);
    await assert.rejects(() => account.token(), /Sign in to resume sync/);
  } finally {
    mock.cleanup();
  }
});

test('GoogleAccount enforces boundaries before initialize and unsubscribes on close', async () => {
  let unsubscribed = 0;
  let emitAuth;
  const events = [];
  const mock = makeMockSdkUrl({
    initializeApp: () => ({}),
    getAuth: () => ({}),
    onAuthStateChanged: (_auth, next) => {
      emitAuth = next;
      next(null);
      return () => { unsubscribed++; };
    },
    signInWithPopup: async () => {},
    signOut: async () => {},
  });
  try {
    const account = new GoogleAccount({ firebase: { apiKey: 'k', projectId: 'p' } }, mock.url);
    account.addEventListener('change', () => events.push(account.user?.uid ?? null));

    await assert.rejects(() => account.token(), /Sign in to resume sync/);
    await assert.rejects(() => account.signIn(), /Firebase project configuration/);
    await account.signOut(); // should be a safe no-op before init

    await account.initialize();
    emitAuth({ uid: 'alice', getIdToken: async () => 't-a' });
    emitAuth({ uid: 'bob', getIdToken: async () => 't-b' });
    emitAuth(null);
    assert.deepEqual(events, [null, 'alice', 'bob', null]);

    account.close();
    assert.equal(unsubscribed, 1);
  } finally {
    mock.cleanup();
  }
});
