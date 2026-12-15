import { displayDate, displayMonth, money } from './ledger.js';
import { parseSyntax } from './parser.js';
import { buildAst } from './ast.js';
import { analyzeQuery } from './semantic.js';
import { createArrayQuerySource, executeQuery } from './query.js';

const listFormat = new Intl.ListFormat('en-US', { style: 'long', type: 'conjunction' });
const percentFormat = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });

export function parseQuestion(input, selectedMonth = '', today = new Date()) {
  const syntax = parseSyntax(input);
  return syntax.error ? syntax : analyzeQuery(buildAst(syntax.tree), selectedMonth, today);
}

const describePeriod = (prefix) => !prefix ? 'across all dates'
  : prefix.length === 4 ? `in ${prefix}`
    : prefix.length === 7 ? `in ${displayMonth(prefix)}`
      : `on ${displayDate(prefix)}`;

const makeGroup = (label, count, entries, includeEntries) => (
  includeEntries ? { label, count, entries } : { label, count }
);

function formatComparison(query, result, includeEntries) {
  const emptyLabel = 'No expenses recorded.';
  const [first, second] = result.periods;
  const [firstLabel, secondLabel] = result.periods.map(({ month }) => displayMonth(month));
  const matchCount = first.count + second.count;
  if (!matchCount) {
    return {
      text: `No expenses were recorded in ${firstLabel} or ${secondLabel}.`,
      query,
      groups: [],
      matchCount: 0,
      emptyLabel,
    };
  }
  const groups = result.periods.map(({ month, count, entries = [] }) => (
    makeGroup(displayMonth(month), count, entries, includeEntries)
  ));
  const detail = result.periods.map(({ total, count }, i) =>
    `${groups[i].label}: ${money(total)}${count ? '' : ' (no expenses recorded)'}`).join(' · ');
  const { difference } = result;
  return {
    text: difference
      ? `You spent ${money(Math.abs(difference))} ${difference > 0 ? 'more' : 'less'} in ${firstLabel} than in ${secondLabel}.`
      : `You spent the same amount in ${firstLabel} and ${secondLabel}.`,
    detail,
    query,
    groups,
    matchCount,
    emptyLabel,
  };
}

function formatAnswerResult(query, summary, entries, topCategories, includeEntries) {
  const period = describePeriod(query.prefix);
  const savings = query.intent === 'savings';
  const emptyLabel = savings ? 'No transactions recorded.' : 'No expenses recorded.';

  if (savings) {
    const matchCount = summary.incomeCount + summary.expenseCount;
    if (!matchCount) {
      return {
        text: `There are no transactions ${period}. Your recorded net savings are ${money(0)}.`,
        query,
        groups: [],
        matchCount: 0,
        emptyLabel,
      };
    }
    return {
      text: `Your net savings ${period} were ${money(summary.savings)}.`,
      detail: `${money(summary.income)} income minus ${money(summary.spending)} in expenses.`,
      query,
      groups: [makeGroup(`Income and expenses ${period}`, matchCount, entries, includeEntries)],
      matchCount,
      emptyLabel,
    };
  }

  if (query.intent === 'topSpending') {
    if (!summary.ranked.length) {
      return {
        text: `There are no expenses ${period}.`,
        query,
        groups: [],
        matchCount: 0,
        emptyLabel,
      };
    }
    const [, top] = summary.ranked[0];
    const label = topCategories.length < 2 ? topCategories[0] : listFormat.format(topCategories);
    const share = percentFormat.format(top.amount / summary.spending);
    const matchCount = summary.expenseCount;
    const groups = [makeGroup(`Expenses ${period}`, matchCount, entries, includeEntries)];
    return topCategories.length === 1
      ? {
        text: `${label} was your highest spending category ${period} at ${money(top.amount)}.`,
        detail: `That’s ${share} of your total spending for the period.`,
        query, groups, matchCount, emptyLabel,
      }
      : {
        text: `${label} tied for highest spending ${period} at ${money(top.amount)} each.`,
        detail: `Each accounted for ${share} of your total spending for the period.`,
        query, groups, matchCount, emptyLabel,
      };
  }

  const count = summary.expenseCount;
  const cat = query.category ? ` on ${query.category.toLowerCase()}` : '';
  return {
    text: `You spent ${money(summary.spending)}${cat} ${period}.`,
    detail: count ? `From ${count} expense ${count === 1 ? 'entry' : 'entries'}.` : 'There are no matching expenses for that period.',
    query,
    groups: [makeGroup(`Expenses ${period}`, count, entries, includeEntries)],
    matchCount: count,
    emptyLabel,
  };
}

export function answerQuery(query, source, { includeEntries = true } = {}) {
  const querySource = Array.isArray(source) ? createArrayQuerySource(source) : source;
  const evaluated = executeQuery(query, querySource, { includeEntries });
  return evaluated.intent === 'comparison'
    ? formatComparison(query, evaluated, includeEntries)
    : formatAnswerResult(query, evaluated.summary, evaluated.entries, evaluated.topCategories, includeEntries);
}

export function answerQuestion(input, source, selectedMonth = '', today = new Date(), options = {}) {
  const query = parseQuestion(input, selectedMonth, today);
  return query.error ? { text: query.error } : answerQuery(query, source, options);
}
