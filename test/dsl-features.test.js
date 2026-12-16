import assert from 'node:assert/strict';
import test from 'node:test';
import { answerQuestion, parseQuestion } from '../web/chat.js';
import { normalizeInput } from '../web/dsl/normalizer.js';
import { parseExtendedDsl } from '../web/dsl/parser.js';
import { addCalendarDuration, analyzeExtendedAst, parseMoneyToCents } from '../web/dsl/semantic.js';
import { computeGoalProgress, evaluateFeasibility, evaluateOverspendingAlert } from '../web/dsl/rules.js';
import { createInProcessDatabase } from '../web/db/rpc.js';
import { WorkspaceSession } from '../web/session.js';
import { createTestEngine } from './helpers/sqlite.js';

const today = new Date(2026, 10, 20, 12); // 2026-11-20

function createSeededEngine(entries = []) {
  const { engine, sqlite } = createTestEngine({ withChat: true, initialize: false });
  const normalized = entries.map((e, idx) => ({
    id: e.id || `seed-${idx + 1}`,
    description: e.description || e.category,
    ...e,
  }));
  engine.initialize({ sample: [], personal: normalized, mode: 'personal' });
  return { engine, sqlite };
}

test('Stage 0 normalizer preserves quoted descriptions verbatim while expanding phrases outside quotes', () => {
  const out = normalizeInput('Add expense $18.50 food "Can I afford Cash Flow coffee" on 2026-11-20');
  assert.equal(out, 'expense $18.50 food "Can I afford Cash Flow coffee" on 2026-11-20');
});

test('3-tier PPL error hierarchy separates lexical, syntactic (category mismatch), and semantic calendar errors', () => {
  // Lexical error: unterminated quote & invalid character
  const lex1 = parseQuestion('expense $20 food "unterminated', '2026-11', today);
  assert.equal(lex1.errorPhase, 'lexical');
  assert.match(lex1.error, /unterminated quotation mark/);

  // Syntax error: category/type mismatch caught at syntax stage
  const syn1 = parseQuestion('expense $50 salary "wrong type"', '2026-11', today);
  assert.equal(syn1.errorPhase, 'syntax');
  assert.match(syn1.error, /Category mismatch/);

  const syn2 = parseQuestion('income $50 food "wrong type"', '2026-11', today);
  assert.equal(syn2.errorPhase, 'syntax');
  assert.match(syn2.error, /Category mismatch/);

  // Semantic error: AST accepts impossible date, semantic stage rejects it cleanly (no raw Date crash)
  const { ast } = parseExtendedDsl('total cashflow from 2026-02-30 to 2026-03-01');
  assert.equal(ast.type, 'TotalQuery');
  assert.throws(() => analyzeExtendedAst(ast, '2026-11', today), /isn’t on the calendar/);

  // Reversed date range -> semantic error
  const sem2 = parseQuestion('total cashflow from 2026-11-20 to 2026-11-01', '2026-11', today);
  assert.equal(sem2.errorPhase, 'semantic');
  assert.match(sem2.error, /Start date/);
});

test('Exact integer-cent parsing and UTC calendar duration clamping handle shorthand and leap years', () => {
  assert.equal(parseMoneyToCents('$1,250.50'), 125050);
  assert.equal(parseMoneyToCents('1.5k'), 150000);
  assert.equal(parseMoneyToCents('2m'), 200000000);
  assert.throws(() => parseMoneyToCents('$0'), /greater than/);

  // End-of-month clamping across leap and non-leap years
  assert.equal(addCalendarDuration('2026-01-31', 1, 'month'), '2026-02-28');
  assert.equal(addCalendarDuration('2024-01-31', 1, 'month'), '2024-02-29');
  assert.equal(addCalendarDuration('2024-02-29', 1, 'year'), '2025-02-28');
});

test('Feature 1: total income, expenses, and cashflow work across months, years, and custom date ranges with SQLite parity', () => {
  const entries = [
    { date: '2026-10-05', type: 'income', category: 'Salary', description: 'Oct Pay', amountCents: 300000 },
    { date: '2026-10-15', type: 'expense', category: 'Food & drink', description: 'Groceries', amountCents: 40000 },
    { date: '2026-11-01', type: 'income', category: 'Salary', description: 'Nov Pay', amountCents: 320000 },
    { date: '2026-11-10', type: 'expense', category: 'Housing', description: 'Rent', amountCents: 120000 },
    { date: '2026-11-15', type: 'expense', category: 'Food & drink', description: 'Dinner', amountCents: 10000 },
  ];
  const { engine, sqlite } = createSeededEngine(entries);
  try {
    const q1 = 'total cashflow from 2026-10-10 to 2026-11-12';
    const mem1 = answerQuestion(q1, entries, '2026-11', today);
    const sql1 = engine.answer('personal', q1, '2026-11', today);
    assert.equal(sql1.text, mem1.text);
    assert.match(sql1.text, /\$3,200\.00 income, \$1,600\.00 expenses \(net \$1,600\.00\)/);
    assert.equal(sql1.matchCount, 3);
    const matchedPage = engine.listAnswerMatches('personal', sql1.query, { groupIndex: 0 });
    assert.equal(matchedPage.rows.length, 3);

    const q2 = 'total income month 11/2026';
    const sql2 = engine.answer('personal', q2, '2026-11', today);
    assert.match(sql2.text, /\$3,200\.00/);
    assert.equal(sql2.matchCount, 1);
  } finally {
    sqlite.close();
  }
});

test('Feature 2: compare any two periods (year vs year, day vs day, range vs range) for income, expense, or cashflow with delta%', () => {
  const entries = [
    { date: '2025-05-01', type: 'income', category: 'Salary', description: '2025 Pay', amountCents: 200000 },
    { date: '2025-05-10', type: 'expense', category: 'Housing', description: '2025 Rent', amountCents: 100000 },
    { date: '2026-05-01', type: 'income', category: 'Salary', description: '2026 Pay', amountCents: 300000 },
    { date: '2026-05-10', type: 'expense', category: 'Housing', description: '2026 Rent', amountCents: 120000 },
    { date: '2026-11-13', type: 'expense', category: 'Food & drink', description: 'Lunch', amountCents: 2000 },
    { date: '2026-11-14', type: 'expense', category: 'Food & drink', description: 'Dinner', amountCents: 5000 },
  ];
  const { engine, sqlite } = createSeededEngine(entries);
  try {
    const yr = engine.answer('personal', 'compare cashflow 2026 vs 2025', '2026-11', today);
    assert.match(yr.text, /Net savings were \$730\.00 higher in 2026/);
    assert.match(yr.detail, /\+50\.0%/);

    const day = engine.answer('personal', 'compare 2026-11-14 vs 2026-11-13', '2026-11', today);
    assert.match(day.text, /spent \$30\.00 more \(\+150\.0%\) in Nov 14, 2026 than in Nov 13, 2026/);

    const rng = engine.answer('personal', 'compare income from 2026-01-01 to 2026-06-30 vs from 2025-01-01 to 2025-06-30', '2026-11', today);
    assert.match(rng.text, /earned \$1,000\.00 more \(\+50\.0%\)/);
  } finally {
    sqlite.close();
  }
});

test('Feature 3: highest income/expense defaults to last 5 years, supports all time, and preserves ties', () => {
  const entries = [
    { date: '2019-03-01', type: 'expense', category: 'Shopping', description: 'Old Car', amountCents: 999900 },
    { date: '2026-10-01', type: 'expense', category: 'Housing', description: 'Oct Rent', amountCents: 120000 },
    { date: '2026-11-01', type: 'expense', category: 'Housing', description: 'Nov Rent', amountCents: 120000 },
    { date: '2026-11-05', type: 'income', category: 'Salary', description: 'Paycheck', amountCents: 450000 },
  ];
  const { engine, sqlite } = createSeededEngine(entries);
  try {
    // Default 5-year window ignores 2019 entry and preserves the 2-way $1,200 tie
    const recent = engine.answer('personal', 'max expense', '2026-11', today);
    assert.match(recent.text, /2 expense entries tied for highest in the last 5 years at \$1,200\.00 each/);
    assert.equal(recent.matchCount, 2);
    assert.equal(engine.listAnswerMatches('personal', recent.query, { groupIndex: 0 }).rows.length, 2);

    // Explicit `all time` finds the 2019 entry
    const allTime = engine.answer('personal', 'max expense all time', '2026-11', today);
    assert.match(allTime.text, /\$9,999\.00 — Old Car/);

    // Highest income
    const maxInc = engine.answer('personal', 'highest income', '2026-11', today);
    assert.match(maxInc.text, /\$4,500\.00 — Paycheck/);
  } finally {
    sqlite.close();
  }
});

test('Feature 4: savings goals support duration/deadline creation, daily savings ceiling, contributions, listing, and deletion', () => {
  const { engine, sqlite } = createSeededEngine([]);
  try {
    const created = engine.answer('personal', 'goal "New Laptop" $1200 in 30 days', '2026-11', today);
    assert.equal(created.dataChanged, true);
    assert.match(created.text, /Savings goal "New Laptop" set for \$1,200\.00/);
    assert.match(created.detail, /Save \$40\.00\/day over the next 30 days/);

    const contrib = engine.answer('personal', 'contribute "New Laptop" $300', '2026-11', today);
    assert.equal(contrib.dataChanged, true);
    assert.match(contrib.text, /Added \$300\.00 toward "New Laptop"/);
    assert.match(contrib.detail, /\$30\.00\/day remaining/);

    const listed = engine.answer('personal', 'goals', '2026-11', today);
    assert.match(listed.text, /1 savings goal \(total daily target: \$30\.00\/day\)/);

    const deleted = engine.answer('personal', 'delete goal "New Laptop"', '2026-11', today);
    assert.equal(deleted.dataChanged, true);
    assert.match(deleted.text, /Deleted savings goal "New Laptop"/);
    assert.equal(engine.listGoals('personal').length, 0);

    // Past deadline rejected semantically
    const bad = engine.answer('personal', 'goal "Past" $500 by 2026-11-20', '2026-11', today);
    assert.equal(bad.errorPhase, 'semantic');
    assert.match(bad.text, /must be after today/);

    // Non-divisible amount rounds UP to exact integer cent daily savings
    const ceilGoal = computeGoalProgress({ id: 'g', name: 'Test', targetCents: 1000, savedCents: 0, deadline: '2026-11-23' }, '2026-11-20');
    assert.equal(ceilGoal.requiredDailyCents, 334); // ceil(1000 / 3) = 334 cents
  } finally {
    sqlite.close();
  }
});

test('Feature 5: feasibility rule engine handles zero goals without NaN and catches monthly cashflow conflicts', () => {
  // Zero goals: no division by zero
  const zeroGoalSafe = evaluateFeasibility({
    amountCents: 10000,
    balanceCents: 500000,
    monthIncome: 300000,
    monthSpending: 50000,
    avgDailyExpenseCents: 2000,
    goals: [],
    todayIso: '2026-11-20',
    thresholdPct: 80,
  });
  assert.equal(zeroGoalSafe.verdict, 'safe');

  // High risk when balance fits but monthly cashflow would exceed monthly income
  const monthlyConflict = evaluateFeasibility({
    amountCents: 100000,
    balanceCents: 500000,
    monthIncome: 120000,
    monthSpending: 50000,
    avgDailyExpenseCents: 1000,
    goals: [],
    todayIso: '2026-11-20',
    thresholdPct: 80,
  });
  assert.equal(monthlyConflict.verdict, 'high_risk');
  assert.match(monthlyConflict.text, /pushes this month’s expenses over income/);

  // Infeasible when exceeding balance
  const infeasible = evaluateFeasibility({
    amountCents: 600000,
    balanceCents: 500000,
    monthIncome: 300000,
    monthSpending: 50000,
    avgDailyExpenseCents: 1000,
    goals: [],
    todayIso: '2026-11-20',
  });
  assert.equal(infeasible.verdict, 'infeasible');
});

test('Feature 6 & chat entry: expense recording auto-triggers warning/critical alerts and persists threshold', async () => {
  const { engine, sqlite } = createSeededEngine([]);
  const db = createInProcessDatabase(engine);
  const session = new WorkspaceSession({
    database: db,
    now: () => today,
  });

  try {
    await session.start();
    await session.selectMode('personal');

    // Record income via chat
    const inc = await session.askQuestion('income $1000 salary "Monthly pay" on 2026-11-01', today);
    assert.equal(inc.dataChanged, true);
    assert.equal(session.summary.income, 100000);

    // Configure threshold to 75% via chat
    const setRes = await session.askQuestion('set alert 75%', today);
    assert.equal(setRes.dataChanged, true);
    assert.equal(session.alertThresholdPct, 75);

    // Record expense at 80% -> triggers WARNING automatically
    const warnExp = await session.askQuestion('expense $800 housing "Rent" on 2026-11-05', today);
    assert.equal(warnExp.severity, 'warning');
    assert.match(warnExp.detail, /Budget warning: you’ve spent 80% of your income/);
    assert.equal(session.overviewAlert.severity, 'warning');

    // Record another expense -> exceeds income -> triggers CRITICAL automatically
    const critExp = await session.askQuestion('expense $300 food "Groceries" on 2026-11-10', today);
    assert.equal(critExp.severity, 'critical');
    assert.match(critExp.detail, /Overspending alert: expenses exceed income/);
    assert.equal(session.overviewAlert.severity, 'critical');

    // Manual alert check agrees
    const manual = await session.askQuestion('alert month 11/2026', today);
    assert.equal(manual.severity, 'critical');
    assert.match(manual.text, /exceed income in November 2026 by \$100\.00/);

    // Pure alert rule verification
    const ok = evaluateOverspendingAlert({ income: 100000, spending: 50000, thresholdPct: 75, periodLabel: 'in Nov' });
    assert.equal(ok.severity, 'ok');
  } finally {
    sqlite.close();
  }
});
