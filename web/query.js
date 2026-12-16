/** Aggregates `{ type, category, amount, count }` buckets into category rankings and exact integer-cent totals. */
export function summarizeBuckets(rows) {
  let income = 0;
  let spending = 0;
  let incomeCount = 0;
  let expenseCount = 0;
  const byCategory = new Map();

  for (const row of rows) {
    const amount = Number(row.amount);
    const count = Number(row.count);
    if (row.type === 'income') {
      income += amount;
      incomeCount += count;
    } else {
      spending += amount;
      expenseCount += count;
      if (row.category) {
        const current = byCategory.get(row.category) ?? { amount: 0, count: 0 };
        current.amount += amount;
        current.count += count;
        byCategory.set(row.category, current);
      }
    }
  }

  const ranked = [...byCategory.entries()].sort(
    ([aName, a], [bName, b]) => b.amount - a.amount || aName.localeCompare(bName),
  );
  return { income, spending, savings: income - spending, incomeCount, expenseCount, byCategory, ranked };
}

function rangeToFilter(range) {
  if (!range) return { prefix: '', startDate: '', endDate: '' };
  if (range.kind === 'range') {
    return { prefix: '', startDate: range.start || '', endDate: range.end || '' };
  }
  return { prefix: range.prefix || '', startDate: '', endDate: '' };
}

/** Translates a semantically validated chat query into backend-agnostic filter criteria. */
function planQueryFilters(query) {
  if (query.intent === 'comparison') {
    return {
      kind: 'comparison',
      periods: query.months.map((month) => ({ month, filters: { prefix: month, type: 'expense', category: '' } })),
    };
  }
  if (query.intent === 'comparePeriods') {
    const type = query.metric === 'cashflow' ? 'all' : query.metric;
    return {
      kind: 'comparePeriods',
      metric: query.metric,
      periods: query.periods.map((range) => ({
        range,
        filters: { ...rangeToFilter(range), type, category: '' },
      })),
    };
  }
  if (query.intent === 'total') {
    const type = query.metric === 'cashflow' ? 'all' : query.metric;
    return {
      kind: 'total',
      metric: query.metric,
      filters: { ...rangeToFilter(query.range), type, category: query.category || '' },
    };
  }
  if (query.intent === 'maxEntry') {
    return {
      kind: 'maxEntry',
      txType: query.txType,
      filters: { ...rangeToFilter(query.range), type: query.txType, category: query.category || '', amountCents: query.matchedMaxCents ?? null },
    };
  }
  if (query.intent === 'alert') {
    return {
      kind: 'alert',
      filters: { ...rangeToFilter(query.range), type: 'all', category: '' },
    };
  }
  const savings = query.intent === 'savings';
  return {
    kind: 'single',
    savings,
    filters: { prefix: query.prefix || '', type: savings ? 'all' : 'expense', category: query.category || '' },
  };
}

/** Returns transaction filter criteria for the requested match group of a validated query. */
export function getAnswerMatchFilters(query, groupIndex = 0) {
  const plan = planQueryFilters(query);
  if (plan.kind === 'comparison' || plan.kind === 'comparePeriods') {
    return plan.periods[groupIndex]?.filters ?? { prefix: '', type: 'expense', category: '' };
  }
  return plan.filters;
}

/** Adapts an in-memory transaction array (plus optional goals & alertThreshold) to the QuerySource port. */
export function createArrayQuerySource(transactions, { goals = [], alertThresholdPct = 80 } = {}) {
  const matching = ({ prefix = '', startDate = '', endDate = '', type = 'all', category = '', amountCents = null } = {}) =>
    transactions.filter((e) => {
      if (prefix && !e.date.startsWith(prefix)) return false;
      if (startDate && e.date < startDate) return false;
      if (endDate && e.date > endDate) return false;
      if (type && type !== 'all' && e.type !== type) return false;
      if (category && e.category !== category) return false;
      if (amountCents !== null && amountCents !== undefined && e.amountCents !== amountCents) return false;
      return true;
    });

  return {
    summarize(filters = {}, { includeEntries = false } = {}) {
      const matched = matching(filters);
      const buckets = new Map();
      for (const e of matched) {
        const key = `${e.type}\0${e.category || ''}`;
        const bucket = buckets.get(key) ?? { type: e.type, category: e.category || '', amount: 0, count: 0 };
        bucket.amount += e.amountCents;
        bucket.count += 1;
        buckets.set(key, bucket);
      }
      return { summary: summarizeBuckets(buckets.values()), entries: includeEntries ? matched : [] };
    },
    comparisonPeriod(month, { includeEntries = false } = {}) {
      const matched = matching({ prefix: month, type: 'expense' });
      let total = 0;
      for (const e of matched) total += e.amountCents;
      return { month, total, count: matched.length, entries: includeEntries ? matched : [] };
    },
    maxEntries(filters = {}) {
      const matched = matching(filters);
      if (!matched.length) return { maxCents: 0, entries: [], totalScanned: 0 };
      let maxCents = 0;
      for (const e of matched) if (e.amountCents > maxCents) maxCents = e.amountCents;
      const winners = matched
        .filter((e) => e.amountCents === maxCents)
        .sort((a, b) => b.date.localeCompare(a.date) || (a.description || '').localeCompare(b.description || ''));
      return { maxCents, entries: winners, totalScanned: matched.length };
    },
    listGoals() { return [...goals]; },
    getAlertThreshold() { return alertThresholdPct; },
  };
}

/** Executes a semantically validated query against either an in-memory or SQL QuerySource. */
export function executeQuery(query, source, { includeEntries = false } = {}) {
  const plan = planQueryFilters(query);

  if (plan.kind === 'comparison') {
    const periods = plan.periods.map(({ month }) => source.comparisonPeriod(month, { includeEntries }));
    return { intent: 'comparison', periods, difference: periods[0].total - periods[1].total };
  }

  if (plan.kind === 'comparePeriods') {
    const periods = plan.periods.map(({ range, filters }) => {
      const { summary, entries } = source.summarize(filters, { includeEntries });
      const count = query.metric === 'income'
        ? summary.incomeCount
        : query.metric === 'expense'
          ? summary.expenseCount
          : summary.incomeCount + summary.expenseCount;
      return { range, summary, count, entries };
    });
    return { intent: 'comparePeriods', metric: query.metric, periods };
  }

  if (plan.kind === 'total') {
    const { summary, entries } = source.summarize(plan.filters, { includeEntries });
    return { ...query, summary, entries };
  }

  if (plan.kind === 'maxEntry') {
    const { maxCents, entries, totalScanned } = source.maxEntries({
      ...plan.filters,
      amountCents: null,
    });
    return { ...query, maxCents, entries, totalScanned };
  }

  if (plan.kind === 'alert') {
    const { summary, entries } = source.summarize(plan.filters, { includeEntries });
    const thresholdPct = source.getAlertThreshold ? source.getAlertThreshold() : 80;
    return { ...query, summary, entries, thresholdPct };
  }

  const { summary, entries } = source.summarize(plan.filters, { includeEntries });
  const topAmount = summary.ranked[0]?.[1].amount;
  const topCategories = query.intent === 'topSpending'
    ? summary.ranked.filter(([, c]) => c.amount === topAmount).map(([name]) => name)
    : [];
  return { ...query, entries, summary, topCategories };
}

/** Executes a validated query against an in-memory transaction array with matching entries populated. */
export const evaluateQuery = (query, transactions, options = {}) =>
  executeQuery(query, createArrayQuerySource(transactions, options), { includeEntries: true });
