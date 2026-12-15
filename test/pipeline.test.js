import assert from 'node:assert/strict';
import test from 'node:test';
import antlr4 from 'antlr4';
import MoneyChatLexer from '../web/generated/MoneyChatLexer.js';
import { parseSyntax } from '../web/parser.js';
import { buildAst } from '../web/ast.js';
import { analyzeQuery } from '../web/semantic.js';
import { evaluateQuery } from '../web/query.js';

const today = new Date(2026, 10, 20, 12);
const astFor = (question) => {
  const syntax = parseSyntax(question);
  assert.equal(syntax.error, undefined, question);
  return buildAst(syntax.tree);
};

test('the standalone lexer recognizes keywords, multiword categories, and whole numeric dates', () => {
  const lexer = new MoneyChatLexer(new antlr4.InputStream('spending on food and drink in 2026-11-9?'));
  assert.deepEqual(lexer.getAllTokens().map(({ type, text }) => [MoneyChatLexer.symbolicNames[type], text]), [
    ['SPENDING', 'spending'], ['ON', 'on'], ['CATEGORY', 'food and drink'],
    ['IN', 'in'], ['ISO_DATE', '2026-11-9'], ['QUESTION_MARK', '?'],
  ]);
});

test('AST construction preserves unresolved periods and category names as serializable data', () => {
  const ast = astFor('How much did I spend on groceries in November?');
  assert.deepEqual(ast, {
    type: 'SpendingQuery',
    period: { type: 'NamedPeriod', month: 'november', year: null, day: null },
    category: { type: 'CategoryFilter', name: 'groceries' },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(ast)), ast);
  assert.deepEqual(astFor('How much did I save last month?'), {
    type: 'SavingsQuery', period: { type: 'RelativePeriod', value: 'lastmonth' },
  });
  assert.deepEqual(astFor('What did I spend the most on?'), { type: 'TopSpendingQuery', period: null });
});

test('the AST distinguishes days, months, years, and comparison operands', () => {
  const cases = [
    ['Spending on 2026-9-7', { type: 'DatePeriod', year: 2026, month: 9, day: 7 }],
    ['Spending in 2026-9', { type: 'MonthPeriod', year: 2026, month: 9 }],
    ['Spending in 2025', { type: 'YearPeriod', year: 2025 }],
    ['Spending on 13th Nov 2026', { type: 'NamedPeriod', month: 'nov', year: 2026, day: 13 }],
  ];
  for (const [question, period] of cases) assert.deepEqual(astFor(question).period, period);
  assert.deepEqual(astFor('Compare October and November 2025'), {
    type: 'ComparisonQuery',
    periods: [
      { type: 'NamedPeriod', month: 'october', year: null, day: null },
      { type: 'NamedPeriod', month: 'november', year: 2025, day: null },
    ],
  });
});

test('syntax errors stop parsing while impossible calendar dates reach semantic validation', () => {
  for (const question of ['Spending 2026-11 $', 'Savings???', 'What is the weather?']) {
    const syntax = parseSyntax(question);
    assert.match(syntax.error, /couldn’t read/);
    assert.equal(syntax.tree, undefined);
  }
  const ast = astFor('Spending on February 29, 2026');
  assert.equal(ast.period.day, 29);
  assert.match(analyzeQuery(ast, '2026-11', today).error, /isn’t on the calendar/);
  assert.equal(analyzeQuery(astFor('Spending on February 29, 2024'), '', today).prefix, '2024-02-29');
});

test('semantic analysis resolves the same AST against context without changing it', () => {
  const ast = astFor('Spending on groceries in November');
  const original = structuredClone(ast);
  assert.deepEqual(analyzeQuery(ast, '2025-03', today), {
    intent: 'spending', prefix: '2025-11', category: 'Food & drink',
  });
  assert.equal(analyzeQuery(ast, '2026-03', today).prefix, '2026-11');
  assert.deepEqual(ast, original);

  const relative = astFor('Savings last month');
  assert.equal(analyzeQuery(relative, '', new Date(2027, 0, 1)).prefix, '2026-12');
  assert.equal(analyzeQuery(relative, '', new Date(2027, 1, 1)).prefix, '2027-01');
});

test('semantic analysis enforces defaults, category names, and comparison month constraints', () => {
  assert.equal(analyzeQuery(astFor('Spending'), '2026-11', today).prefix, '2026-11');
  assert.equal(analyzeQuery(astFor('Savings'), '2026-11', today).prefix, '');
  assert.equal(analyzeQuery(astFor('Top spending'), '2026-11', today).prefix, '');
  assert.deepEqual(analyzeQuery(astFor('Compare October and November 2025'), '2026-11', today), {
    intent: 'comparison', months: ['2025-10', '2025-11'],
  });
  assert.match(analyzeQuery(astFor('Compare yesterday to October'), '', today).error, /two calendar months/);
  assert.match(analyzeQuery(astFor('Compare November to November 2026'), '', today).error, /two different months/);
  assert.match(analyzeQuery({
    type: 'SpendingQuery', period: null, category: { type: 'CategoryFilter', name: 'unknown' },
  }, '', today).error, /category isn’t supported/);
});

test('evaluation consumes validated queries and returns exact totals and matching entries without formatting', () => {
  const food = { date: '2026-11-01', type: 'expense', category: 'Food & drink', amountCents: 1010 };
  const bills = { date: '2026-11-02', type: 'expense', category: 'Bills', amountCents: 1010 };
  const salary = { date: '2026-11-03', type: 'income', category: 'Salary', amountCents: 1000 };
  const october = { date: '2026-10-01', type: 'expense', category: 'Bills', amountCents: 500 };
  const entries = [food, bills, salary, october];
  const original = structuredClone(entries);
  const spending = evaluateQuery({ intent: 'spending', prefix: '2026-11', category: 'Food & drink' }, entries);
  assert.deepEqual(spending.entries, [food]);
  assert.equal(spending.summary.spending, 1010);
  assert.equal(spending.text, undefined);
  const savings = evaluateQuery({ intent: 'savings', prefix: '2026-11' }, entries);
  assert.equal(savings.summary.savings, -1020);
  assert.deepEqual(savings.entries, [food, bills, salary]);
  const top = evaluateQuery({ intent: 'topSpending', prefix: '2026-11' }, entries);
  assert.deepEqual(top.topCategories, ['Bills', 'Food & drink']);
  const comparison = evaluateQuery({ intent: 'comparison', months: ['2026-11', '2026-10'] }, entries);
  assert.deepEqual(comparison.periods.map(({ total }) => total), [2020, 500]);
  assert.equal(comparison.difference, 1520);
  assert.deepEqual(comparison.periods[0].entries, [food, bills]);
  assert.deepEqual(comparison.periods[1].entries, [october]);
  assert.deepEqual(entries, original);
});
