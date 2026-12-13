export class LedgerClient {
  constructor(workerUrl = new URL('./worker.js', import.meta.url)) {
    this.worker = new Worker(workerUrl, { type: 'module' });
    this.requests = new Map(); this.sequence = 0; this.failure = null;
    this.worker.onmessage = ({ data }) => {
      const request = this.requests.get(data.id); if (!request) return;
      if (data.progress) { request.onProgress?.(data.progress); return; }
      this.requests.delete(data.id);
      if (data.error) request.reject(new Error(data.error)); else request.resolve(data.result);
    };
    this.worker.onerror = (event) => {
      console.error('Database worker failed:', event.message);
      this.failure = new Error('The database worker could not start. Check browser storage and reload.');
      for (const request of this.requests.values()) request.reject(this.failure);
      this.requests.clear();
    };
  }
  call(method, ...args) {
    return this.callTransfer(method, args);
  }
  callTransfer(method, args = [], transfer = []) {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const id = ++this.sequence; this.requests.set(id, { resolve, reject });
      this.worker.postMessage({ id, method, args }, transfer);
    });
  }
  callWithProgress(method, args = [], onProgress) {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const id = ++this.sequence; this.requests.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ id, method, args });
    });
  }
  close() {
    this.failure = new Error('The database connection is closed.');
    for (const request of this.requests.values()) request.reject(this.failure);
    this.requests.clear();
    this.worker.terminate();
  }
}
