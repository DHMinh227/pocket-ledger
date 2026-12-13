import * as chat from '../chat.js';
import { LedgerEngine as CoreLedgerEngine } from './core.js';

export class LedgerEngine extends CoreLedgerEngine {
  constructor(db, options = {}) {
    super(db, { chat, ...options });
  }
}
