import { displayDate, displayMonth, money } from './ledger.js';
import { parseSyntax } from './parser.js';
import { buildAst } from './ast.js';
import { analyzeQuery } from './semantic.js';
import { createArrayQuerySource, executeQuery } from './query.js';
import { BotError } from './dsl/errors.js';
import { parseExtendedDsl } from './dsl/parser.js';
import { analyzeExtendedAst } from './dsl/semantic.js';
import {
  computeGoalProgress, evaluateFeasibility, evaluateOverspendingAlert,
  formatGoalSummaryLine, formatPercentDelta,
} from './dsl/rules.js';

const listFormat = new Intl.ListFormat('en-US', { style: 'long', type: 'conjunction' });
const percentFormat = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });

function tryUpgradeSameGranularityComparison(ast, selectedMonth, today) {
  if (ast.type !== 'ComparisonQuery' || ast.periods.length !== 2) return null;
  try {
    const upgraded = analyzeExtendedAst(
      { type: 'ComparePeriodsQuery', metric: 'expense', left: ast.periods[0], right: ast.periods[1] },
      selectedMonth,
      today,
    );
    const [left, right] = upgraded.periods;
    // Allow matching non-month granularities (year vs year, day vs day), while
    // preserving legacy semantic errors for mismatched day-vs-month pairs.
    if (left.kind === right.kind && (left.kind === 'year' || left.kind === 'day')) {
      return upgraded;
    }
  } catch {
    return null;
  }
  return null;
}

export function parseQuestion(input, selectedMonth = '', today = new Date()) {
  const syntax = parseSyntax(input);
  if (!syntax.error) {
    const ast = buildAst(syntax.tree);
    const analyzed = analyzeQuery(ast, selectedMonth, today);
    if (analyzed.error) {
      const upgraded = tryUpgradeSameGranularityComparison(ast, selectedMonth, today);
      if (upgraded) return upgraded;
    }
    return analyzed;
  }

  try {
    const { ast } = parseExtendedDsl(input);
    return analyzeExtendedAst(ast, selectedMonth, today);
  } catch (error) {
    if (error instanceof BotError) {
      return { error: error.message, errorPhase: error.phase };
    }
    return syntax;
  }
}

const describePeriod = (prefix) => !prefix ? 'across all dates'
  : prefix.length === 4 ? `in ${prefix}`
    : prefix.length === 7 ? `in ${displayMonth(prefix)}`
      : `on ${displayDate(prefix)}`;

const makeGroup = (label, count, entries, includeEntries) => (
  includeEntries ? { label, count, entries } : { label, count }
);

function formatHelpReply() {
  return {
    text: 'Here are the commands you can run completely offline:',
    detail: [
      '• Record: expense $18 food "lunch" · income $2500 salary',
      '• Totals: total cashflow month 11/2026 · total income from 2026-10-01 to 2026-11-30',
      '• Compare: compare cashflow 2025 vs 2026 · compare expense 2026-11-13 vs 2026-11-14',
      '• Highest: max expense food · max income all time',
      '• Goals: goal "Laptop" $1200 in 6 months · contribute "Laptop" $200 · goals · delete goal "Laptop"',
      '• Feasibility & Alerts: feasible $450 · alert · set alert 80%',
    ].join('\n'),
    matchCount: 0,
  };
}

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

function formatComparePeriods(query, result, includeEntries) {
  const [first, second] = result.periods;
  const firstLabel = first.range.shortLabel;
  const secondLabel = second.range.shortLabel;
  const matchCount = first.count + second.count;
  const emptyLabel = query.metric === 'income'
    ? 'No income recorded.'
    : query.metric === 'expense'
      ? 'No expenses recorded.'
      : 'No transactions recorded.';

  if (!matchCount) {
    return {
      text: `No matching ${query.metric === 'cashflow' ? 'transactions' : query.metric} were recorded in ${firstLabel} or ${secondLabel}.`,
      query,
      groups: [],
      matchCount: 0,
      emptyLabel,
    };
  }

  const groups = result.periods.map(({ range, count, entries = [] }) => (
    makeGroup(range.shortLabel, count, entries, includeEntries)
  ));

  if (query.metric === 'cashflow') {
    const incDiff = first.summary.income - second.summary.income;
    const expDiff = first.summary.spending - second.summary.spending;
    const netDiff = first.summary.savings - second.summary.savings;
    const incPct = formatPercentDelta(first.summary.income, second.summary.income);
    const expPct = formatPercentDelta(first.summary.spending, second.summary.spending);
    const netDirection = netDiff === 0
      ? 'Net savings were identical'
      : `Net savings were ${money(Math.abs(netDiff))} ${netDiff > 0 ? 'higher' : 'lower'}`;
    return {
      text: `${netDirection} in ${firstLabel} (${money(first.summary.savings)}) compared to ${secondLabel} (${money(second.summary.savings)}).`,
      detail: [
        `${firstLabel}: +${money(first.summary.income)} income · −${money(first.summary.spending)} expenses`,
        `${secondLabel}: +${money(second.summary.income)} income · −${money(second.summary.spending)} expenses`,
        `Change: income ${incDiff >= 0 ? '+' : '−'}${money(Math.abs(incDiff))}${incPct ? ` (${incPct})` : ''} · expenses ${expDiff >= 0 ? '+' : '−'}${money(Math.abs(expDiff))}${expPct ? ` (${expPct})` : ''}`,
      ].join('\n'),
      query,
      groups,
      matchCount,
      emptyLabel,
    };
  }

  const valA = query.metric === 'income' ? first.summary.income : first.summary.spending;
  const valB = query.metric === 'income' ? second.summary.income : second.summary.spending;
  const diff = valA - valB;
  const pct = formatPercentDelta(valA, valB);
  const verb = query.metric === 'income' ? 'earned' : 'spent';
  const pctClause = pct ? ` (${pct})` : '';
  const headline = diff === 0
    ? `You ${verb} the same amount in ${firstLabel} and ${secondLabel} (${money(valA)}).`
    : `You ${verb} ${money(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'}${pctClause} in ${firstLabel} than in ${secondLabel}.`;

  return {
    text: headline,
    detail: `${firstLabel}: ${money(valA)} · ${secondLabel}: ${money(valB)}`,
    query,
    groups,
    matchCount,
    emptyLabel,
  };
}

function formatTotalQuery(query, result, includeEntries) {
  const { summary, entries } = result;
  const label = query.range.label;
  const cat = query.category ? ` in ${query.category}` : '';

  if (query.metric === 'cashflow') {
    const matchCount = summary.incomeCount + summary.expenseCount;
    const emptyLabel = 'No transactions recorded.';
    if (!matchCount) {
      return {
        text: `No transactions were recorded ${label}.`,
        detail: `Income: ${money(0)} · Expenses: ${money(0)} · Net: ${money(0)}.`,
        query,
        groups: [],
        matchCount: 0,
        emptyLabel,
      };
    }
    return {
      text: `Cashflow ${label}: ${money(summary.income)} income, ${money(summary.spending)} expenses (net ${money(summary.savings)}).`,
      detail: `${summary.incomeCount} income ${summary.incomeCount === 1 ? 'entry' : 'entries'} · ${summary.expenseCount} ${summary.expenseCount === 1 ? 'expense' : 'expenses'}.`,
      query,
      groups: [makeGroup(`Transactions ${label}`, matchCount, entries, includeEntries)],
      matchCount,
      emptyLabel,
    };
  }

  if (query.metric === 'income') {
    const count = summary.incomeCount;
    const emptyLabel = 'No income recorded.';
    return {
      text: `Your total income${cat} ${label} was ${money(summary.income)}.`,
      detail: count ? `From ${count} income ${count === 1 ? 'entry' : 'entries'}.` : 'There are no matching income entries for that period.',
      query,
      groups: [makeGroup(`Income ${label}`, count, entries, includeEntries)],
      matchCount: count,
      emptyLabel,
    };
  }

  const count = summary.expenseCount;
  const emptyLabel = 'No expenses recorded.';
  return {
    text: `You spent ${money(summary.spending)}${cat} ${label}.`,
    detail: count ? `From ${count} expense ${count === 1 ? 'entry' : 'entries'}.` : 'There are no matching expenses for that period.',
    query,
    groups: [makeGroup(`Expenses ${label}`, count, entries, includeEntries)],
    matchCount: count,
    emptyLabel,
  };
}

function formatMaxEntry(query, result, includeEntries) {
  const { maxCents, entries } = result;
  const noun = query.txType === 'income' ? 'income' : 'expense';
  const cat = query.category ? ` in ${query.category}` : '';
  const periodLabel = query.range.label;
  const emptyLabel = query.txType === 'income' ? 'No income recorded.' : 'No expenses recorded.';

  if (!entries.length) {
    return {
      text: `No ${noun} entries${cat} were found ${periodLabel}.`,
      detail: query.range.isDefaultFiveYear ? 'Tip: add "all time" to search your full history.' : undefined,
      query,
      groups: [],
      matchCount: 0,
      emptyLabel,
    };
  }

  const resolvedQuery = { ...query, matchedMaxCents: maxCents };
  const groups = [makeGroup(`Highest ${noun} ${periodLabel}`, entries.length, entries, includeEntries)];

  if (entries.length === 1) {
    const top = entries[0];
    return {
      text: `Your highest ${noun}${cat} ${periodLabel} was ${money(maxCents)} — ${top.description} (${top.category}) on ${displayDate(top.date)}.`,
      detail: query.range.isDefaultFiveYear ? 'Default window: last 5 years. Add "all time" to search older entries.' : undefined,
      query: resolvedQuery,
      groups,
      matchCount: 1,
      emptyLabel,
    };
  }

  const list = entries.slice(0, 4).map((e) => `${e.description} (${e.category}, ${displayDate(e.date)})`).join(' · ');
  const extra = entries.length > 4 ? ` · +${entries.length - 4} more` : '';
  return {
    text: `${entries.length} ${noun} entries${cat} tied for highest ${periodLabel} at ${money(maxCents)} each.`,
    detail: `${list}${extra}`,
    query: resolvedQuery,
    groups,
    matchCount: entries.length,
    emptyLabel,
  };
}

function formatAlertResult(query, result, includeEntries) {
  const { summary, entries, thresholdPct } = result;
  const alert = evaluateOverspendingAlert({
    income: summary.income,
    spending: summary.spending,
    thresholdPct,
    periodLabel: query.range.label,
  });
  const matchCount = summary.incomeCount + summary.expenseCount;
  return {
    text: alert.headline,
    detail: alert.detail,
    severity: alert.severity,
    alert,
    query,
    groups: matchCount ? [makeGroup(`Transactions ${query.range.label}`, matchCount, entries, includeEntries)] : [],
    matchCount,
    emptyLabel: 'No transactions recorded.',
  };
}

function executeFeasibility(query, source) {
  const allTime = source.summarize({ prefix: '', type: 'all' }).summary;
  const monthSummary = source.summarize({ prefix: query.currentMonthRange.prefix, type: 'all' }).summary;
  const rolling30 = source.summarize({
    startDate: query.rolling30Start,
    endDate: query.todayIso,
    type: 'expense',
  }).summary;
  const avgDailyExpenseCents = Math.round(rolling30.spending / 30);
  const goals = source.listGoals ? source.listGoals() : [];
  const thresholdPct = source.getAlertThreshold ? source.getAlertThreshold() : 80;

  const evaluation = evaluateFeasibility({
    amountCents: query.amountCents,
    note: query.note,
    balanceCents: allTime.savings,
    monthIncome: monthSummary.income,
    monthSpending: monthSummary.spending,
    avgDailyExpenseCents,
    goals,
    todayIso: query.todayIso,
    thresholdPct,
  });

  return {
    text: evaluation.text,
    detail: evaluation.detail,
    severity: evaluation.severity,
    feasibility: evaluation,
    matchCount: 0,
  };
}

function executeMutationCommand(query, source) {
  if (query.intent === 'addTransaction') {
    if (!source.addTransaction) {
      return { text: 'Adding transactions via chat requires an active ledger database.' };
    }
    const saved = source.addTransaction(query.entry);
    const { entry } = query;
    const prefix = entry.date.slice(0, 7);
    let detail = `${entry.category} · ${displayDate(entry.date)}`;
    let severity = 'success';
    let alert = null;

    if (entry.type === 'expense') {
      const monthSummary = source.summarize({ prefix, type: 'all' }).summary;
      const thresholdPct = source.getAlertThreshold ? source.getAlertThreshold() : 80;
      alert = evaluateOverspendingAlert({
        income: monthSummary.income,
        spending: monthSummary.spending,
        thresholdPct,
        periodLabel: `in ${displayMonth(prefix)}`,
      });
      if (alert.severity === 'critical' || alert.severity === 'warning') {
        severity = alert.severity;
        detail = `${detail}\n${alert.headline} ${alert.detail}`;
      }
    }

    return {
      text: `Recorded ${entry.type}: ${money(entry.amountCents)} — ${entry.description}.`,
      detail,
      severity,
      alert,
      dataChanged: true,
      entryId: saved?.id,
      matchCount: 0,
    };
  }

  if (query.intent === 'createGoal') {
    if (!source.createGoal) {
      return { text: 'Managing savings goals requires an active ledger database.' };
    }
    const goal = source.createGoal({
      name: query.name,
      targetCents: query.targetCents,
      deadline: query.deadline,
    });
    const progress = computeGoalProgress(goal, query.todayIso);
    return {
      text: `Savings goal "${progress.name}" set for ${money(progress.targetCents)} by ${displayDate(progress.deadline)}.`,
      detail: `Save ${money(progress.requiredDailyCents)}/day over the next ${progress.daysLeft} ${progress.daysLeft === 1 ? 'day' : 'days'} to stay on track.`,
      severity: 'success',
      dataChanged: true,
      goal: progress,
      matchCount: 0,
    };
  }

  if (query.intent === 'contributeGoal') {
    if (!source.contributeGoal) {
      return { text: 'Updating savings goals requires an active ledger database.' };
    }
    const updated = source.contributeGoal(query.name, query.amountCents);
    if (!updated) {
      return { text: `No savings goal named "${query.name}" was found. Type "goals" to see your active goals.` };
    }
    const progress = computeGoalProgress(updated, query.todayIso);
    const detail = progress.status === 'completed'
      ? `Goal reached! ${money(progress.savedCents)} saved of ${money(progress.targetCents)}.`
      : `${money(progress.savedCents)} / ${money(progress.targetCents)} (${progress.progressPct}%) · ${money(progress.requiredDailyCents)}/day remaining until ${displayDate(progress.deadline)}.`;
    return {
      text: `Added ${money(query.amountCents)} toward "${progress.name}".`,
      detail,
      severity: 'success',
      dataChanged: true,
      goal: progress,
      matchCount: 0,
    };
  }

  if (query.intent === 'listGoals') {
    const rawGoals = source.listGoals ? source.listGoals() : [];
    if (!rawGoals.length) {
      return {
        text: 'You have no savings goals yet.',
        detail: 'Create one with: goal "Emergency Fund" $3000 by 2027-06-01 (or "in 6 months").',
        matchCount: 0,
      };
    }
    const computed = rawGoals.map((g) => computeGoalProgress(g, query.todayIso));
    const totalDaily = computed
      .filter((g) => g.status === 'active')
      .reduce((sum, g) => sum + g.requiredDailyCents, 0);
    return {
      text: `You have ${computed.length} savings ${computed.length === 1 ? 'goal' : 'goals'} (total daily target: ${money(totalDaily)}/day).`,
      detail: computed.map((g) => `• ${formatGoalSummaryLine(g)}`).join('\n'),
      goals: computed,
      matchCount: 0,
    };
  }

  if (query.intent === 'deleteGoal') {
    if (!source.deleteGoal) {
      return { text: 'Deleting savings goals requires an active ledger database.' };
    }
    const deleted = source.deleteGoal(query.name);
    if (!deleted) {
      return { text: `No savings goal named "${query.name}" was found.` };
    }
    return {
      text: `Deleted savings goal "${deleted.name}".`,
      severity: 'success',
      dataChanged: true,
      matchCount: 0,
    };
  }

  if (query.intent === 'setAlertThreshold') {
    if (!source.setAlertThreshold) {
      return { text: 'Updating alert settings requires an active ledger database.' };
    }
    source.setAlertThreshold(query.thresholdPct);
    return {
      text: `Overspending warning threshold set to ${query.thresholdPct}% of income.`,
      detail: 'You’ll be warned whenever expenses reach this share of income, and alerted immediately if expenses exceed income.',
      severity: 'success',
      dataChanged: true,
      matchCount: 0,
    };
  }

  return null;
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
  if (query.intent === 'help') return formatHelpReply();
  if (query.intent === 'feasibility') return executeFeasibility(query, querySource);

  const mutationResult = executeMutationCommand(query, querySource);
  if (mutationResult) return mutationResult;

  const evaluated = executeQuery(query, querySource, { includeEntries });
  if (evaluated.intent === 'comparison') return formatComparison(query, evaluated, includeEntries);
  if (evaluated.intent === 'comparePeriods') return formatComparePeriods(query, evaluated, includeEntries);
  if (evaluated.intent === 'total') return formatTotalQuery(query, evaluated, includeEntries);
  if (evaluated.intent === 'maxEntry') return formatMaxEntry(query, evaluated, includeEntries);
  if (evaluated.intent === 'alert') return formatAlertResult(query, evaluated, includeEntries);
  return formatAnswerResult(query, evaluated.summary, evaluated.entries, evaluated.topCategories, includeEntries);
}

export function answerQuestion(input, source, selectedMonth = '', today = new Date(), options = {}) {
  const query = parseQuestion(input, selectedMonth, today);
  return query.error ? { text: query.error, errorPhase: query.errorPhase } : answerQuery(query, source, options);
}
