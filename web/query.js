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

/** Translates a semantically validated chat query into backend-agnostic filter criteria. */
function planQueryFilters(query) {
  if (query.intent === 'comparison') {
    return {
      kind: 'comparison',
      periods: query.months.map((month) => ({ month, filters: { prefix: month, type: 'expense', category: '' } })),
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
  return plan.kind === 'comparison' ? (plan.periods[groupIndex]?.filters ?? { prefix: '', type: 'expense', category: '' }) : plan.filters;
}

/** Adapts an in-memory transaction array to the QuerySource port expected by `executeQuery`. */
export function createArrayQuerySource(transactions) {
  const matching = ({ prefix = '', type = 'all', category = '' } = {}) => transactions.filter(
    (e) => (!prefix || e.date.startsWith(prefix)) && (!type || type === 'all' || e.type === type) && (!category || e.category === category),
  );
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
  };
}

/** Executes a semantically validated query against either an in-memory or SQL QuerySource. */
export function executeQuery(query, source, { includeEntries = false } = {}) {
  const plan = planQueryFilters(query);
  if (plan.kind === 'comparison') {
    const periods = plan.periods.map(({ month }) => source.comparisonPeriod(month, { includeEntries }));
    return { intent: 'comparison', periods, difference: periods[0].total - periods[1].total };
  }
  const { summary, entries } = source.summarize(plan.filters, { includeEntries });
  const topAmount = summary.ranked[0]?.[1].amount;
  const topCategories = query.intent === 'topSpending'
    ? summary.ranked.filter(([, c]) => c.amount === topAmount).map(([name]) => name)
    : [];
  return { ...query, entries, summary, topCategories };
}

/** Executes a validated query against an in-memory transaction array with matching entries populated. */
export const evaluateQuery = (query, transactions) =>
  executeQuery(query, createArrayQuerySource(transactions), { includeEntries: true });
