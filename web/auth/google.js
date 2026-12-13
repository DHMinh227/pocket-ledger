export class GoogleAccount extends EventTarget {
  constructor(config, firebaseUrl = '../vendor/firebase.mjs') {
    super();
    this.config = config;
    this.firebaseUrl = firebaseUrl;
    this.user = null;
    this.sdk = null;
    this.auth = null;
    this._initPromise = null;
    this._unsubscribe = null;
  }
  async initialize() {
    const fb = this.config?.firebase;
    if (!fb || typeof fb.apiKey !== 'string' || !fb.apiKey.trim() || typeof fb.projectId !== 'string' || !fb.projectId.trim()) {
      return;
    }
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      try {
        const firebase = await import(this.firebaseUrl);
        const app = firebase.initializeApp(fb);
        const auth = firebase.getAuth(app);
        this.sdk = firebase;
        this.auth = auth;
        await new Promise((resolve, reject) => {
          let settled = false;
          const unsubscribe = firebase.onAuthStateChanged(
            auth,
            (user) => {
              this.user = user;
              this.dispatchEvent(new Event('change'));
              if (!settled) { settled = true; resolve(); }
            },
            (error) => {
              if (!settled) {
                settled = true;
                reject(error instanceof Error ? error : new Error(String(error)));
              }
            },
          );
          if (typeof unsubscribe === 'function') this._unsubscribe = unsubscribe;
        });
      } catch (error) {
        this.close();
        this.sdk = null;
        this.auth = null;
        this._initPromise = null;
        throw error;
      }
    })();
    return this._initPromise;
  }
  async signIn() {
    if (!this.auth || !this.sdk) throw new Error('Google sign-in needs your Firebase project configuration. See the setup guide.');
    await this.sdk.signInWithPopup(this.auth, new this.sdk.GoogleAuthProvider());
  }
  async token() {
    if (!this.user) throw new Error('Sign in to resume sync.');
    return this.user.getIdToken();
  }
  async signOut() {
    if (!this.auth || !this.sdk) return;
    await this.sdk.signOut(this.auth);
    if (this.user !== null) {
      this.user = null;
      this.dispatchEvent(new Event('change'));
    }
  }
  close() {
    if (this._unsubscribe) {
      this._unsubscribe();
      this._unsubscribe = null;
    }
  }
}
