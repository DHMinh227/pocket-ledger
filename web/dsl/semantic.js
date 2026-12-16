import {
  dateKey, displayDate, displayMonth, localDateKey, monthKey, previousMonthKey, validDate,
} from '../ledger.js';
import { SemanticError } from './errors.js';

/**
 * Stage 4: Semantic Analyzer & Domain Validator.
 *
 * Strictly validates calendar dates, date-range order, positive integer-cent
 * money amounts, canonical category mapping, goal deadlines, and alert
 * thresholds. Never mutates the input AST.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MAX_AMOUNT_CENTS = 999_999_999; // Matches protocol.js entry limit ($9,999,999.99)

export const EXPENSE_CATEGORY_MAP = new Map([
  ['housing', 'Housing'], ['rent', 'Housing'],
  ['food', 'Food & drink'], ['groceries', 'Food & drink'], ['dining', 'Food & drink'],
  ['coffee', 'Food & drink'], ['restaurant', 'Food & drink'],
  ['transport', 'Transport'], ['transportation', 'Transport'], ['commute', 'Transport'],
  ['gas', 'Transport'], ['fuel', 'Transport'], ['transit', 'Transport'],
  ['shopping', 'Shopping'], ['clothes', 'Shopping'], ['electronics', 'Shopping'],
  ['bills', 'Bills'], ['utilities', 'Bills'], ['electricity', 'Bills'],
  ['water', 'Bills'], ['internet', 'Bills'], ['phone', 'Bills'],
  ['entertainment', 'Entertainment'], ['movies', 'Entertainment'], ['games', 'Entertainment'],
  ['subscriptions', 'Entertainment'], ['travel', 'Entertainment'], ['education', 'Entertainment'],
  ['health', 'Health'], ['healthcare', 'Health'], ['medical', 'Health'],
  ['pharmacy', 'Health'], ['gym', 'Health'],
  ['other', 'Other'],
]);

export const INCOME_CATEGORY_MAP = new Map([
  ['salary', 'Salary'], ['paycheck', 'Salary'], ['wages', 'Salary'], ['payroll', 'Salary'],
  ['freelance', 'Freelance'], ['bonus', 'Freelance'], ['side', 'Freelance'],
  ['contract', 'Freelance'], ['investment', 'Freelance'], ['interest', 'Freelance'], ['dividend', 'Freelance'],
  ['other_income', 'Other income'], ['gift', 'Other income'], ['refund', 'Other income'], ['other', 'Other income'],
]);

/** Parses dollar shorthand (`$600`, `$1,250.50`, `1.5k`, `2m`) into exact integer cents. */
export function parseMoneyToCents(raw) {
  const cleaned = String(raw ?? '').trim().toLowerCase().replace(/^\$/, '').replace(/,/g, '');
  const match = /^(\d+)(?:\.(\d+))?([km])?$/.exec(cleaned);
  if (!match) {
    throw new SemanticError(`Invalid money amount "${raw}". Use a positive USD amount such as $45.50 or $1,200.`);
  }
  const [, whole, frac = '', suffix = ''] = match;
  const multiplier = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;

  let cents;
  if (multiplier === 1) {
    if (frac.length > 2) {
      throw new SemanticError(`Amount "${raw}" has more than two decimal places.`);
    }
    cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  } else {
    const scale = multiplier * 100;
    const digits = frac.length;
    const rawInt = Number(whole + frac);
    const divisor = 10 ** digits;
    const exact = (rawInt * scale) / divisor;
    if (!Number.isFinite(exact) || !Number.isInteger(exact)) {
      throw new SemanticError(`Amount "${raw}" cannot be represented in exact cents.`);
    }
    cents = exact;
  }

  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new SemanticError('Amount must be greater than $0.00.');
  }
  if (cents > MAX_AMOUNT_CENTS) {
    throw new SemanticError('Amount exceeds the maximum supported transaction value ($9,999,999.99).');
  }
  return cents;
}

/** Exact UTC calendar arithmetic with end-of-month clamping (handles leap years cleanly). */
export function addCalendarDuration(isoDate, value, unit) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const normalizedUnit = unit.replace(/s$/, '');
  if (normalizedUnit === 'day') {
    const dt = new Date(Date.UTC(y, m - 1, d + value));
    return dt.toISOString().slice(0, 10);
  }
  if (normalizedUnit === 'week') {
    const dt = new Date(Date.UTC(y, m - 1, d + value * 7));
    return dt.toISOString().slice(0, 10);
  }
  if (normalizedUnit === 'month' || normalizedUnit === 'year') {
    const totalMonths = (y * 12 + (m - 1)) + (normalizedUnit === 'year' ? value * 12 : value);
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
    const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
    const targetDay = Math.min(d, lastDay);
    return dateKey(targetYear, targetMonth, targetDay);
  }
  throw new SemanticError(`Unsupported duration unit "${unit}".`);
}

export function daysBetweenIso(startIso, endIso) {
  const a = Date.parse(`${startIso}T00:00:00Z`);
  const b = Date.parse(`${endIso}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

function lastDayOfMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function makeRangeFromPrefix(prefix) {
  if (!prefix) {
    return { kind: 'all', start: '', end: '', prefix: '', label: 'across all dates', shortLabel: 'All dates' };
  }
  if (prefix.length === 4) {
    if (!validDate(`${prefix}-01-01`)) {
      throw new SemanticError(`"${prefix}" isn’t a valid calendar year.`);
    }
    return {
      kind: 'year',
      start: `${prefix}-01-01`,
      end: `${prefix}-12-31`,
      prefix,
      label: `in ${prefix}`,
      shortLabel: prefix,
    };
  }
  if (prefix.length === 7) {
    if (!validDate(`${prefix}-01`)) {
      throw new SemanticError('That month isn’t on the calendar. Try a month such as 2026-11 or 11/2026.');
    }
    const [y, m] = prefix.split('-').map(Number);
    const endDay = String(lastDayOfMonth(y, m)).padStart(2, '0');
    const disp = displayMonth(prefix);
    return {
      kind: 'month',
      start: `${prefix}-01`,
      end: `${prefix}-${endDay}`,
      prefix,
      label: `in ${disp}`,
      shortLabel: disp,
    };
  }
  if (!validDate(prefix)) {
    throw new SemanticError('That date isn’t on the calendar. Try a date such as 2026-11-13.');
  }
  const disp = displayDate(prefix);
  return {
    kind: 'day',
    start: prefix,
    end: prefix,
    prefix,
    label: `on ${disp}`,
    shortLabel: disp,
  };
}

export function resolvePeriodRange(period, selectedMonth = '', today = new Date(), yearHint = null) {
  const todayIso = localDateKey(today);
  const year = Number(todayIso.slice(0, 4));
  const month = Number(todayIso.slice(5, 7));

  switch (period.type) {
    case 'RelativePeriod': {
      switch (period.value) {
        case 'alltime': return makeRangeFromPrefix('');
        case 'today': return makeRangeFromPrefix(todayIso);
        case 'yesterday': return makeRangeFromPrefix(addCalendarDuration(todayIso, -1, 'day'));
        case 'thismonth': return makeRangeFromPrefix(monthKey(year, month));
        case 'lastmonth': return makeRangeFromPrefix(previousMonthKey(monthKey(year, month)));
        case 'thisyear': return makeRangeFromPrefix(String(year));
        case 'lastyear': return makeRangeFromPrefix(String(year - 1));
        default:
          throw new SemanticError(`Unknown relative period "${period.value}".`);
      }
    }
    case 'NamedPeriod': {
      const namedMonth = MONTHS.indexOf(period.month.slice(0, 3)) + 1;
      if (namedMonth < 1) throw new SemanticError(`Unknown month "${period.month}".`);
      const namedYear = Number(period.year ?? yearHint ?? (selectedMonth.slice(0, 4) || year));
      if (period.day === null) return makeRangeFromPrefix(monthKey(namedYear, namedMonth));
      return makeRangeFromPrefix(dateKey(namedYear, namedMonth, period.day));
    }
    case 'DatePeriod':
      return makeRangeFromPrefix(dateKey(period.year, period.month, period.day));
    case 'MonthPeriod':
      return makeRangeFromPrefix(monthKey(period.year, period.month));
    case 'YearPeriod':
      return makeRangeFromPrefix(String(period.year).padStart(4, '0'));
    case 'RangePeriod': {
      const startRange = resolvePeriodRange(period.start, selectedMonth, today, yearHint);
      const endRange = resolvePeriodRange(period.end, selectedMonth, today, yearHint);
      const start = startRange.start;
      const end = endRange.end;
      if (!start || !end || !validDate(start) || !validDate(end)) {
        throw new SemanticError('That date range contains an invalid calendar date.');
      }
      if (start > end) {
        throw new SemanticError(`Start date (${start}) must be on or before end date (${end}).`);
      }
      const disp = `${displayDate(start)} to ${displayDate(end)}`;
      return {
        kind: 'range',
        start,
        end,
        prefix: start === end ? start : '',
        label: `from ${disp}`,
        shortLabel: disp,
      };
    }
    default:
      throw new SemanticError(`Unsupported period type "${period.type}".`);
  }
}

function resolveCategory(txType, raw) {
  if (!raw) return '';
  const map = txType === 'income' ? INCOME_CATEGORY_MAP : EXPENSE_CATEGORY_MAP;
  const canonical = map.get(raw.toLowerCase());
  if (!canonical) {
    throw new SemanticError(`Category "${raw}" is not supported for ${txType}.`);
  }
  return canonical;
}

/**
 * Validates and resolves an extended DSL AST node against the current ledger
 * context (`selectedMonth`, `today`). Returns a clean executable command/query
 * object, or throws `SemanticError`.
 */
export function analyzeExtendedAst(ast, selectedMonth = '', today = new Date()) {
  const todayIso = localDateKey(today);

  switch (ast.type) {
    case 'HelpQuery':
      return { intent: 'help' };

    case 'AddTransactionCommand': {
      const amountCents = parseMoneyToCents(ast.amountRaw);
      const category = resolveCategory(ast.txType, ast.categoryRaw);
      let date = todayIso;
      if (ast.period) {
        const range = resolvePeriodRange(ast.period, selectedMonth, today);
        if (range.kind !== 'day') {
          throw new SemanticError('Transactions require a specific calendar date (e.g. 2026-12-13 or today).');
        }
        date = range.start;
      }
      const description = (ast.note ?? '').trim() || category;
      if (description.length > 80) {
        throw new SemanticError('Transaction description must be 80 characters or fewer.');
      }
      return {
        intent: 'addTransaction',
        entry: { date, type: ast.txType, category, description, amountCents },
      };
    }

    case 'TotalQuery': {
      const range = ast.period
        ? resolvePeriodRange(ast.period, selectedMonth, today)
        : (selectedMonth ? makeRangeFromPrefix(selectedMonth) : makeRangeFromPrefix(''));
      const category = ast.category
        ? resolveCategory(ast.metric === 'income' ? 'income' : 'expense', ast.category)
        : '';
      return {
        intent: 'total',
        metric: ast.metric,
        category,
        range,
      };
    }

    case 'ComparePeriodsQuery': {
      const periods = [ast.left, ast.right];
      const yearHint = periods.find((p) => (p.type === 'NamedPeriod' && p.year !== null) || p.type === 'MonthPeriod')?.year ?? null;
      const left = resolvePeriodRange(ast.left, selectedMonth, today, yearHint);
      const right = resolvePeriodRange(ast.right, selectedMonth, today, yearHint);
      if (left.kind === 'all' || right.kind === 'all') {
        throw new SemanticError('Choose two bounded periods to compare (years, months, days, or date ranges).');
      }
      if (left.start === right.start && left.end === right.end) {
        throw new SemanticError('Choose two different periods to compare.');
      }
      return {
        intent: 'comparePeriods',
        metric: ast.metric,
        periods: [left, right],
      };
    }

    case 'MaxEntryQuery': {
      const category = ast.category ? resolveCategory(ast.txType, ast.category) : '';
      let range;
      if (ast.period) {
        range = resolvePeriodRange(ast.period, selectedMonth, today);
      } else {
        const fiveYearsAgo = addCalendarDuration(todayIso, -5, 'years');
        range = {
          kind: 'range',
          start: fiveYearsAgo,
          end: todayIso,
          prefix: '',
          label: 'in the last 5 years',
          shortLabel: 'Last 5 years',
          isDefaultFiveYear: true,
        };
      }
      return {
        intent: 'maxEntry',
        txType: ast.txType,
        category,
        range,
      };
    }

    case 'CreateGoalCommand': {
      const name = String(ast.name ?? '').trim();
      if (!name || name.length > 80) {
        throw new SemanticError('Goal name must be between 1 and 80 characters.');
      }
      const targetCents = parseMoneyToCents(ast.targetRaw);
      let deadline;
      if (ast.deadline) {
        const resolved = resolvePeriodRange(ast.deadline, selectedMonth, today);
        if (resolved.kind !== 'day') {
          throw new SemanticError('Goal deadline must be a specific calendar date (e.g. 2027-06-01).');
        }
        deadline = resolved.start;
      } else if (ast.duration) {
        if (!Number.isInteger(ast.duration.value) || ast.duration.value <= 0) {
          throw new SemanticError('Goal duration must be greater than zero.');
        }
        deadline = addCalendarDuration(todayIso, ast.duration.value, ast.duration.unit);
      } else {
        throw new SemanticError('Provide either a deadline date or a duration for the goal.');
      }
      if (deadline <= todayIso) {
        throw new SemanticError(`Goal deadline (${deadline}) must be after today (${todayIso}).`);
      }
      return {
        intent: 'createGoal',
        name,
        targetCents,
        deadline,
        todayIso,
      };
    }

    case 'ContributeGoalCommand': {
      const name = String(ast.name ?? '').trim();
      if (!name) throw new SemanticError('Specify which goal to contribute to.');
      const amountCents = parseMoneyToCents(ast.amountRaw);
      return { intent: 'contributeGoal', name, amountCents, todayIso };
    }

    case 'ListGoalsQuery':
      return { intent: 'listGoals', todayIso };

    case 'DeleteGoalCommand': {
      const name = String(ast.name ?? '').trim();
      if (!name) throw new SemanticError('Specify which goal to delete.');
      return { intent: 'deleteGoal', name };
    }

    case 'FeasibilityQuery': {
      const amountCents = parseMoneyToCents(ast.amountRaw);
      const note = (ast.note ?? '').trim();
      const currentMonth = todayIso.slice(0, 7);
      return {
        intent: 'feasibility',
        amountCents,
        note,
        todayIso,
        currentMonthRange: makeRangeFromPrefix(currentMonth),
        rolling30Start: addCalendarDuration(todayIso, -29, 'day'),
      };
    }

    case 'AlertQuery': {
      const range = ast.period
        ? resolvePeriodRange(ast.period, selectedMonth, today)
        : makeRangeFromPrefix(selectedMonth || todayIso.slice(0, 7));
      return {
        intent: 'alert',
        range,
      };
    }

    case 'SetAlertThresholdCommand': {
      const cleaned = String(ast.thresholdRaw ?? '').replace('%', '').trim();
      const value = Number(cleaned);
      if (!Number.isFinite(value) || value < 1 || value > 100) {
        throw new SemanticError('Alert threshold must be between 1% and 100% (e.g. "set alert 80%").');
      }
      return {
        intent: 'setAlertThreshold',
        thresholdPct: Math.round(value),
      };
    }

    default:
      throw new SemanticError(`Unsupported command "${ast.type}".`);
  }
}
