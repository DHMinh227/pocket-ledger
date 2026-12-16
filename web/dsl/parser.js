import { SyntaxErrorBot } from './errors.js';
import { tokenize } from './lexer.js';
import { normalizeInput } from './normalizer.js';

/**
 * Stage 2 & 3: Formal Recursive-Descent Parser + Unresolved AST Builder.
 *
 * Implements the full upgraded 6-feature PPL DSL grammar:
 *   - Data entry: `income` / `expense` with syntax-level category/type separation
 *   - Feature 1: `total (income|expense|cashflow)` including custom `from D1 to D2` ranges
 *   - Feature 2: `compare [income|expense|cashflow] <period> vs <period>` (any granularity)
 *   - Feature 3: `max|highest (income|expense) [category|all] [period]`
 *   - Feature 4: `goal`, `contribute` / `save`, `goals`, `delete goal`
 *   - Feature 5: `feasible <amount> ["note"]`
 *   - Feature 6: `alert [period]`, `set alert <percent>`
 *   - Help: `help` / `commands`
 *
 * IMPORTANT: No calendar validation or `new Date()` runs here. All date strings
 * and raw amounts remain unresolved in the AST for Stage 4 (Semantic Analysis).
 */

export const INCOME_CATEGORY_TOKENS = new Set([
  'salary', 'paycheck', 'wages', 'payroll',
  'freelance', 'bonus', 'side', 'contract', 'investment', 'interest', 'dividend',
  'other_income', 'gift', 'refund', 'other',
]);

export const EXPENSE_CATEGORY_TOKENS = new Set([
  'housing', 'rent',
  'food', 'groceries', 'dining', 'coffee', 'restaurant',
  'transport', 'transportation', 'commute', 'gas', 'fuel', 'transit',
  'shopping', 'clothes', 'electronics',
  'bills', 'utilities', 'electricity', 'water', 'internet', 'phone',
  'entertainment', 'movies', 'games', 'subscriptions', 'travel', 'education',
  'health', 'healthcare', 'medical', 'pharmacy', 'gym',
  'other',
]);

const DURATION_UNITS = new Set([
  'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years',
]);

const COMPARE_SEPARATORS = new Set(['vs', 'versus', 'and', 'to', 'with', 'than']);

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.i = 0;
  }

  peek(offset = 0) {
    return this.tokens[this.i + offset] ?? this.tokens.at(-1);
  }

  next() {
    const tok = this.peek();
    if (tok.type !== 'EOF') this.i += 1;
    return tok;
  }

  isWord(word, offset = 0) {
    const tok = this.peek(offset);
    return tok.type === 'WORD' && tok.value === word;
  }

  isAnyWord(words, offset = 0) {
    const tok = this.peek(offset);
    return tok.type === 'WORD' && words.includes(tok.value);
  }

  matchWord(word) {
    if (this.isWord(word)) return this.next();
    return null;
  }

  matchAnyWord(words) {
    if (this.isAnyWord(words)) return this.next();
    return null;
  }

  consumeTrailingPunctuation() {
    while (this.peek().type === 'QUESTION' || this.peek().type === 'DOT') {
      const p = this.next();
      // Reject repeated punctuation like "???" to stay strict.
      if (this.peek().type === 'QUESTION' || this.peek().type === 'DOT') {
        throw new SyntaxErrorBot(`I couldn’t read that: unexpected "${this.peek().raw}".`);
      }
      return p;
    }
    return null;
  }

  expectEof() {
    this.consumeTrailingPunctuation();
    if (this.peek().type !== 'EOF') {
      throw new SyntaxErrorBot(`I couldn’t read that: unexpected "${this.peek().raw}". Type "help" to see valid commands.`);
    }
  }

  parseAmount() {
    const tok = this.peek();
    if (tok.type === 'MONEY' || tok.type === 'INT') {
      this.next();
      return tok.raw;
    }
    throw new SyntaxErrorBot(`I couldn’t read that: expected a dollar amount (e.g. $45.50), found "${tok.raw || 'end of input'}".`);
  }

  parseCategoryForType(txType) {
    const tok = this.peek();
    if (tok.type !== 'WORD') {
      throw new SyntaxErrorBot(
        `I couldn’t read that: expected a ${txType} category (e.g. ${txType === 'income' ? 'salary, freelance' : 'food, housing, transport'}).`,
      );
    }
    const word = tok.value;
    if (txType === 'income') {
      if (INCOME_CATEGORY_TOKENS.has(word)) {
        this.next();
        return word;
      }
      if (EXPENSE_CATEGORY_TOKENS.has(word)) {
        throw new SyntaxErrorBot(`Category mismatch: "${word}" is an expense category, not an income category (use salary, freelance, or other_income).`);
      }
      throw new SyntaxErrorBot(`Unknown income category "${word}". Try salary, freelance, or other_income.`);
    }
    if (EXPENSE_CATEGORY_TOKENS.has(word)) {
      this.next();
      return word;
    }
    if (INCOME_CATEGORY_TOKENS.has(word)) {
      throw new SyntaxErrorBot(`Category mismatch: "${word}" is an income category, not an expense category (use food, housing, transport, shopping, bills, entertainment, health, or other).`);
    }
    throw new SyntaxErrorBot(`Unknown expense category "${word}". Try food, housing, transport, shopping, bills, entertainment, health, or other.`);
  }

  parseDateToken() {
    const tok = this.peek();
    if (tok.type === 'ISO_DATE') {
      this.next();
      const [year, month, day] = tok.value.split('-').map(Number);
      return { type: 'DatePeriod', year, month, day };
    }
    if (this.isWord('today') || this.isWord('yesterday')) {
      return { type: 'RelativePeriod', value: this.next().value };
    }
    if (tok.type === 'MONTH' || tok.type === 'ORDINAL_DAY' || (tok.type === 'INT' && Number(tok.value) <= 31 && this.peek(1).type === 'MONTH')) {
      return this.parseNamedDate();
    }
    throw new SyntaxErrorBot(`I couldn’t read that: expected a date such as 2026-12-13, found "${tok.raw || 'end of input'}".`);
  }

  parseNamedDate() {
    const first = this.peek();
    if (first.type === 'MONTH') {
      const month = this.next().value;
      let day = null;
      let year = null;
      if (this.peek().type === 'ORDINAL_DAY') {
        day = Number(this.next().value);
        if (this.peek().type === 'COMMA') this.next();
        if (this.peek().type === 'INT' && this.peek().raw.length === 4) {
          year = Number(this.next().value);
        }
      } else if (this.peek().type === 'INT') {
        const num = this.next();
        if (num.raw.length === 4) {
          year = Number(num.value);
        } else {
          day = Number(num.value);
          if (this.peek().type === 'COMMA') this.next();
          if (this.peek().type === 'INT' && this.peek().raw.length === 4) {
            year = Number(this.next().value);
          }
        }
      }
      return { type: 'NamedPeriod', month, year, day };
    }
    if (first.type === 'ORDINAL_DAY' || first.type === 'INT') {
      const day = Number(this.next().value);
      if (this.peek().type !== 'MONTH') {
        throw new SyntaxErrorBot(`I couldn’t read that: expected a month name after "${first.raw}".`);
      }
      const month = this.next().value;
      let year = null;
      if (this.peek().type === 'INT' && this.peek().raw.length === 4) {
        year = Number(this.next().value);
      }
      return { type: 'NamedPeriod', month, year, day };
    }
    throw new SyntaxErrorBot(`I couldn’t read that: invalid date near "${first.raw}".`);
  }

  /** Parses any time period: range, single day, month, year, named date, or relative period. */
  parsePeriod({ optional = false } = {}) {
    const startIdx = this.i;
    this.matchAnyWord(['on', 'in', 'for', 'during', 'of']);

    // Custom date range: `from <date> to <date>`
    if (this.matchWord('from')) {
      const start = this.parseDateToken();
      if (!this.matchWord('to') && !this.matchWord('through') && !this.matchWord('until')) {
        throw new SyntaxErrorBot('I couldn’t read that: expected "to" in date range (e.g. from 2026-10-01 to 2026-11-30).');
      }
      const end = this.parseDateToken();
      return { type: 'RangePeriod', start, end };
    }

    // Explicit `month MM/YYYY` or `month YYYY-MM` or `month November 2026`
    if (this.matchWord('month')) {
      const tok = this.peek();
      if (tok.type === 'SLASH_MONTH') {
        this.next();
        const [month, year] = tok.value.split('/').map(Number);
        return { type: 'MonthPeriod', year, month };
      }
      if (tok.type === 'ISO_MONTH') {
        this.next();
        const [year, month] = tok.value.split('-').map(Number);
        return { type: 'MonthPeriod', year, month };
      }
      if (tok.type === 'MONTH') return this.parseNamedDate();
      throw new SyntaxErrorBot('I couldn’t read that: expected a month such as 12/2026 or 2026-12 after "month".');
    }

    // Explicit `year 2026`
    if (this.matchWord('year')) {
      const tok = this.peek();
      if (tok.type === 'INT' && tok.raw.length === 4) {
        this.next();
        return { type: 'YearPeriod', year: Number(tok.value) };
      }
      throw new SyntaxErrorBot('I couldn’t read that: expected a 4-digit year such as 2026 after "year".');
    }

    // Explicit `day YYYY-MM-DD`
    if (this.matchWord('day')) {
      return this.parseDateToken();
    }

    // Relative periods
    if (this.isWord('today') || this.isWord('yesterday')) {
      return { type: 'RelativePeriod', value: this.next().value };
    }
    if (this.isAnyWord(['this', 'last']) && this.isAnyWord(['month', 'year'], 1)) {
      const mod = this.next().value;
      const unit = this.next().value;
      return { type: 'RelativePeriod', value: `${mod}${unit}` };
    }
    if (this.isWord('all') && this.isWord('time', 1)) {
      this.next();
      this.next();
      return { type: 'RelativePeriod', value: 'alltime' };
    }

    const tok = this.peek();
    if (tok.type === 'ISO_DATE') {
      this.next();
      const [year, month, day] = tok.value.split('-').map(Number);
      return { type: 'DatePeriod', year, month, day };
    }
    if (tok.type === 'ISO_MONTH') {
      this.next();
      const [year, month] = tok.value.split('-').map(Number);
      return { type: 'MonthPeriod', year, month };
    }
    if (tok.type === 'SLASH_MONTH') {
      this.next();
      const [month, year] = tok.value.split('/').map(Number);
      return { type: 'MonthPeriod', year, month };
    }
    if (tok.type === 'INT' && tok.raw.length === 4) {
      this.next();
      return { type: 'YearPeriod', year: Number(tok.value) };
    }
    if (tok.type === 'MONTH' || tok.type === 'ORDINAL_DAY' || (tok.type === 'INT' && Number(tok.value) <= 31 && this.peek(1).type === 'MONTH')) {
      return this.parseNamedDate();
    }

    this.i = startIdx;
    if (optional) return null;
    throw new SyntaxErrorBot(`I couldn’t read that: expected a time period (e.g. 2026-11, month 11/2026, year 2026, or from 2026-10-01 to 2026-11-30).`);
  }

  parseAddTransaction(txType) {
    const amountRaw = this.parseAmount();
    this.matchAnyWord(['on', 'for', 'in', 'from']);
    const categoryRaw = this.parseCategoryForType(txType);

    let note = null;
    let period = null;

    while (this.peek().type !== 'EOF' && this.peek().type !== 'QUESTION' && this.peek().type !== 'DOT') {
      if (this.peek().type === 'STRING' && note === null) {
        note = this.next().value;
      } else if (this.isWord('on') || this.peek().type === 'ISO_DATE' || this.isWord('today') || this.isWord('yesterday') || this.peek().type === 'MONTH') {
        this.matchWord('on');
        period = this.parseDateToken();
      } else {
        break;
      }
    }

    this.expectEof();
    return {
      type: 'AddTransactionCommand',
      txType,
      amountRaw,
      categoryRaw,
      note,
      period,
    };
  }

  parseTotalQuery() {
    let metric = 'cashflow';
    if (this.matchAnyWord(['income', 'earnings'])) metric = 'income';
    else if (this.matchAnyWord(['expense', 'expenses', 'spending', 'spend'])) metric = 'expense';
    else if (this.matchWord('cashflow')) metric = 'cashflow';

    let category = null;
    let period = null;

    for (let pass = 0; pass < 2; pass += 1) {
      if (category === null && (this.isWord('on') || this.isWord('for') || this.isWord('in'))) {
        const nextTok = this.peek(1);
        if (nextTok.type === 'WORD' && (
          (metric === 'income' && INCOME_CATEGORY_TOKENS.has(nextTok.value))
          || (metric === 'expense' && EXPENSE_CATEGORY_TOKENS.has(nextTok.value))
        )) {
          this.next();
          category = this.next().value;
          continue;
        }
      }
      if (category === null && this.peek().type === 'WORD' && (
        (metric === 'income' && INCOME_CATEGORY_TOKENS.has(this.peek().value) && !['other'].includes(this.peek().value))
        || (metric === 'expense' && EXPENSE_CATEGORY_TOKENS.has(this.peek().value) && !['other'].includes(this.peek().value))
      )) {
        category = this.next().value;
        continue;
      }
      if (period === null) {
        const parsed = this.parsePeriod({ optional: true });
        if (parsed) {
          period = parsed;
          continue;
        }
      }
      break;
    }

    this.expectEof();
    return { type: 'TotalQuery', metric, category, period };
  }

  parseCompareQuery() {
    this.matchWord('my');
    let metric = 'cashflow';
    if (this.matchAnyWord(['income', 'earnings'])) metric = 'income';
    else if (this.matchAnyWord(['expense', 'expenses', 'spending', 'spend'])) metric = 'expense';
    else if (this.matchWord('cashflow')) metric = 'cashflow';

    const left = this.parsePeriod();

    // Separator: vs[.] | versus | and | to | with | compared to
    if (this.matchWord('compared')) {
      if (!this.matchWord('to') && !this.matchWord('with')) {
        throw new SyntaxErrorBot('I couldn’t read that: expected "to" or "with" after "compared".');
      }
    } else if (this.peek().type === 'WORD' && COMPARE_SEPARATORS.has(this.peek().value)) {
      const sep = this.next().value;
      if (sep === 'vs' && this.peek().type === 'DOT') this.next();
    } else {
      throw new SyntaxErrorBot('I couldn’t read that: expected "vs", "to", or "and" between the two periods.');
    }

    const right = this.parsePeriod();
    this.expectEof();
    return { type: 'ComparePeriodsQuery', metric, left, right };
  }

  parseMaxQuery() {
    this.matchWord('my');
    let txType = null;
    if (this.matchAnyWord(['expense', 'expenses', 'spending', 'spend'])) txType = 'expense';
    else if (this.matchAnyWord(['income', 'earning', 'earnings'])) txType = 'income';
    else {
      throw new SyntaxErrorBot('I couldn’t read that: specify "expense" or "income" (e.g. "max expense" or "highest income").');
    }

    // Optional category or `all` (careful not to eat `all time`!)
    let category = null;
    if (this.isWord('all') && !this.isWord('time', 1)) {
      this.next();
      category = null;
    } else if (this.isAnyWord(['in', 'on', 'for']) && this.peek(1).type === 'WORD') {
      const candidate = this.peek(1).value;
      const isCat = txType === 'income' ? INCOME_CATEGORY_TOKENS.has(candidate) : EXPENSE_CATEGORY_TOKENS.has(candidate);
      if (isCat) {
        this.next();
        category = this.next().value;
      } else if ((txType === 'income' && EXPENSE_CATEGORY_TOKENS.has(candidate)) || (txType === 'expense' && INCOME_CATEGORY_TOKENS.has(candidate))) {
        this.next();
        this.parseCategoryForType(txType);
      }
    } else if (this.peek().type === 'WORD') {
      const candidate = this.peek().value;
      if (txType === 'income' && INCOME_CATEGORY_TOKENS.has(candidate)) {
        category = this.next().value;
      } else if (txType === 'expense' && EXPENSE_CATEGORY_TOKENS.has(candidate)) {
        category = this.next().value;
      } else if (
        (txType === 'income' && EXPENSE_CATEGORY_TOKENS.has(candidate))
        || (txType === 'expense' && INCOME_CATEGORY_TOKENS.has(candidate))
      ) {
        this.parseCategoryForType(txType);
      }
    }

    const period = this.parsePeriod({ optional: true });
    this.expectEof();
    return {
      type: 'MaxEntryQuery',
      txType,
      category,
      period,
    };
  }

  parseGoalName() {
    if (this.peek().type === 'STRING') return this.next().value;
    // Allow unquoted single/multi-word goal title up to a money token or keyword (`by`, `in`, `$`, `to`).
    const parts = [];
    while (
      this.peek().type === 'WORD'
      && !['by', 'in', 'for', 'to', 'on', 'before', 'until'].includes(this.peek().value)
    ) {
      parts.push(this.next().raw);
    }
    if (!parts.length) {
      throw new SyntaxErrorBot('I couldn’t read that: include a goal name in quotes (e.g. goal "Emergency Fund" $3000 by 2027-06-01).');
    }
    return parts.join(' ');
  }

  parseCreateGoal() {
    const name = this.parseGoalName();
    this.matchAnyWord(['target', 'of', 'for']);
    const targetRaw = this.parseAmount();

    let deadline = null;
    let duration = null;

    if (this.matchAnyWord(['by', 'before', 'until', 'on'])) {
      deadline = this.parseDateToken();
    } else if (this.matchAnyWord(['in', 'within', 'for'])) {
      const countTok = this.peek();
      if (countTok.type !== 'INT') {
        throw new SyntaxErrorBot('I couldn’t read that: expected a whole number of days, weeks, months, or years (e.g. "in 6 months").');
      }
      this.next();
      const unitTok = this.peek();
      if (unitTok.type !== 'WORD' || !DURATION_UNITS.has(unitTok.value)) {
        throw new SyntaxErrorBot('I couldn’t read that: expected a duration unit (days, weeks, months, or years).');
      }
      this.next();
      duration = { value: Number(countTok.value), unit: unitTok.value };
    } else {
      throw new SyntaxErrorBot('I couldn’t read that: specify a deadline ("by 2027-06-01") or duration ("in 6 months").');
    }

    this.expectEof();
    return {
      type: 'CreateGoalCommand',
      name,
      targetRaw,
      deadline,
      duration,
    };
  }

  parseContributeGoal(firstWord) {
    // Supports:
    //   `contribute "Laptop" $200`
    //   `contribute $200 to "Laptop"`
    //   `save $200 to "Laptop"` / `save $200 for "Laptop"`
    let name = null;
    let amountRaw = null;

    if (this.peek().type === 'MONEY' || this.peek().type === 'INT') {
      amountRaw = this.parseAmount();
      this.matchAnyWord(['to', 'for', 'toward', 'towards', 'into']);
      this.matchWord('goal');
      name = this.parseGoalName();
    } else if (firstWord === 'contribute') {
      this.matchWord('to');
      this.matchWord('goal');
      name = this.parseGoalName();
      amountRaw = this.parseAmount();
    } else {
      throw new SyntaxErrorBot('I couldn’t read that: try `contribute "Laptop" $200` or `save $200 to "Laptop"`.');
    }

    this.expectEof();
    return { type: 'ContributeGoalCommand', name, amountRaw };
  }

  parseDeleteGoal() {
    const name = this.parseGoalName();
    this.expectEof();
    return { type: 'DeleteGoalCommand', name };
  }

  parseFeasibility() {
    this.matchAnyWord(['to', 'spend', 'spending', 'buy', 'buying', 'a', 'an', 'for']);
    const amountRaw = this.parseAmount();
    let note = null;
    if (this.matchAnyWord(['on', 'for'])) {
      if (this.peek().type === 'STRING') note = this.next().value;
      else if (this.peek().type === 'WORD') note = this.next().raw;
    } else if (this.peek().type === 'STRING') {
      note = this.next().value;
    }
    this.expectEof();
    return { type: 'FeasibilityQuery', amountRaw, note };
  }

  parseAlert() {
    const period = this.parsePeriod({ optional: true });
    this.expectEof();
    return { type: 'AlertQuery', period };
  }

  parseSetAlert() {
    this.matchAnyWord(['to', 'at']);
    const tok = this.peek();
    if (tok.type === 'PERCENT' || tok.type === 'INT' || tok.type === 'MONEY') {
      this.next();
      this.expectEof();
      return { type: 'SetAlertThresholdCommand', thresholdRaw: tok.raw };
    }
    throw new SyntaxErrorBot('I couldn’t read that: expected a percentage such as "set alert 80%".');
  }

  parseCommand() {
    if (this.peek().type === 'EOF') {
      throw new SyntaxErrorBot('I couldn’t read that: enter a command or question.');
    }

    if (this.matchAnyWord(['help', 'commands'])) {
      this.expectEof();
      return { type: 'HelpQuery' };
    }

    if (this.matchWord('income')) {
      if (this.peek().type === 'MONEY' || this.peek().type === 'INT') {
        // Distinguish `income $600 salary` from `income 2026`
        const isYearOnly = this.peek().type === 'INT' && this.peek().raw.length === 4 && (this.peek(1).type === 'EOF' || this.peek(1).type === 'QUESTION' || this.peek(1).type === 'DOT');
        if (!isYearOnly) return this.parseAddTransaction('income');
      }
      // Otherwise treat as income query (`income in 2026-11`, `income from ... to ...`)
      this.i -= 1;
      return this.parseTotalQuery();
    }

    if (this.matchWord('expense')) {
      if (this.peek().type === 'MONEY' || this.peek().type === 'INT') {
        const isYearOnly = this.peek().type === 'INT' && this.peek().raw.length === 4 && (this.peek(1).type === 'EOF' || this.peek(1).type === 'QUESTION' || this.peek(1).type === 'DOT');
        if (!isYearOnly) return this.parseAddTransaction('expense');
      }
      this.i -= 1;
      return this.parseTotalQuery();
    }

    if (this.matchWord('total')) return this.parseTotalQuery();
    if (this.matchWord('compare')) return this.parseCompareQuery();
    if (this.matchAnyWord(['max', 'highest', 'largest', 'biggest'])) return this.parseMaxQuery();
    if (this.matchWord('goal')) return this.parseCreateGoal();
    if (this.matchWord('goals')) {
      this.expectEof();
      return { type: 'ListGoalsQuery' };
    }
    if (this.matchWord('contribute')) return this.parseContributeGoal('contribute');
    if (this.matchWord('save')) return this.parseContributeGoal('save');
    if (this.matchWord('delete') && this.matchWord('goal')) return this.parseDeleteGoal();
    if (this.matchWord('feasible')) return this.parseFeasibility();
    if (this.matchWord('set') && this.matchWord('alert')) return this.parseSetAlert();
    if (this.matchWord('alert')) return this.parseAlert();

    throw new SyntaxErrorBot('I couldn’t read that question. Try "help" to see all commands, or use a date such as 2026-11-13.');
  }
}

/**
 * Runs Stages 0–3 (Normalizer → Lexer → Parser → Unresolved AST) for the
 * extended 6-feature DSL. Throws typed `LexicalError` or `SyntaxErrorBot`.
 */
export function parseExtendedDsl(rawInput) {
  const normalized = normalizeInput(rawInput);
  const tokens = tokenize(normalized);
  const parser = new Parser(tokens);
  const ast = parser.parseCommand();
  return { normalized, tokens, ast };
}
