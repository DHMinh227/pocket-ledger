/**
 * Layered PPL exception hierarchy for the Pocket Ledger DSL interpreter.
 * Separating lexical, syntactic, and semantic errors guarantees accurate user
 * guidance at each compiler phase without crashing the chat worker.
 */
export class BotError extends Error {
  constructor(phase, message) {
    super(message);
    this.name = this.constructor.name;
    this.phase = phase;
  }
}

export class LexicalError extends BotError {
  constructor(message) {
    super('lexical', message);
  }
}

export class SyntaxErrorBot extends BotError {
  constructor(message) {
    super('syntax', message);
  }
}

export class SemanticError extends BotError {
  constructor(message) {
    super('semantic', message);
  }
}
