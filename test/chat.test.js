import assert from 'node:assert/strict';
import test from 'node:test';
import { answerQuestion, parseQuestion } from '../web/chat.js';
import { amountInCents, summarize } from '../web/ledger.js';
import { expandSampleLedger } from '../web/sample-ledger.js';
import sample from '../web/sample-transactions.json' with { type: 'json' };
import { createTestEngine } from './helpers/sqlite.js';

const today = new Date(2026, 10, 20, 12);
const askMemory = (question, month = '2026-11', entries = sample) => answerQuestion(question, entries, month, today);

function askSqlite(question, month = '2026-11', entries = sample) {
  const { engine, sqlite } = createTestEngine({ withChat: true, initialize: false });
  try {
    const normalized = entries.map((entry, index) => ({
      id: entry.id || `entry-${index + 1}`,
      description: entry.description || entry.category || 'Entry',
      ...entry,
    }));
    engine.initialize({ sample: [], personal: normalized, mode: 'personal' });
    const res = engine.answer('personal', question, month, today);
    const groups = (res.groups || []).map((group, groupIndex) => {
      const collected = [];
      let cursor = null;
      while (true) {
        const page = engine.listAnswerMatches('personal', res.query, { groupIndex, limit: 500, cursor });
        collected.push(...page.rows);
        if (!page.hasMore || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
      return { label: group.label, count: group.count, entries: collected };
    });
    return { ...res, groups };
  } finally {
    sqlite.close();
  }
}

const ask = (question, month = '2026-11', entries = sample) => {
  const mem = askMemory(question, month, entries);
  const sql = askSqlite(question, month, entries);
  assert.equal(sql.text, mem.text, `SQL text mismatch for "${question}"`);
  assert.equal(sql.detail, mem.detail, `SQL detail mismatch for "${question}"`);
  assert.equal(sql.matchCount, mem.matchCount, `SQL matchCount mismatch for "${question}"`);
  assert.equal(sql.emptyLabel, mem.emptyLabel, `SQL emptyLabel mismatch for "${question}"`);
  if (mem.groups) {
    assert.equal(sql.groups.length, mem.groups.length, `SQL group count mismatch for "${question}"`);
    for (let i = 0; i < mem.groups.length; i += 1) {
      assert.equal(sql.groups[i].label, mem.groups[i].label);
      assert.equal(sql.groups[i].count, mem.groups[i].count);
      const memSum = mem.groups[i].entries.reduce((s, e) => s + e.amountCents, 0);
      const sqlSum = sql.groups[i].entries.reduce((s, e) => s + e.amountCents, 0);
      assert.equal(sqlSum, memSum, `SQL match cents mismatch for "${question}" group ${i}`);
      assert.equal(sql.groups[i].entries.length, mem.groups[i].entries.length, `SQL match length mismatch for "${question}" group ${i}`);
      if (mem.groups[i].entries.every((e) => e.id)) {
        assert.deepEqual(
          sql.groups[i].entries.map((e) => e.id).sort(),
          mem.groups[i].entries.map((e) => e.id).sort(),
        );
      }
    }
  }
  return mem;
};

test('ANTLR grammar accepts the user’s three question patterns', () => {
  const time = [
    ['How much I spend on Nov 13?', '2026-11-13'],
    ['TOTAL SPENDING IN SEPTEMBER 2026.', '2026-09'],
    ['How much did I spend in 2025?', '2025'],
    ['How much did I spend on 13th Nov 2026?', '2026-11-13'],
    ['How much did I spend on Nov 13, 2026?', '2026-11-13'],
    ['How much did I spend in 2026-10?', '2026-10'],
    ['How much did I spend yesterday?', '2026-11-19'],
    ['How much did I spend last month?', '2026-10'],
    ['How much did I spend this year?', '2026'],
  ];
  for (const [question, prefix] of time) {
    assert.deepEqual(parseQuestion(question, '2026-11', today), { intent: 'spending', prefix, category: undefined });
  }
  assert.equal(parseQuestion('How much money I saving?', '2026-11', today).intent, 'savings');
  assert.equal(parseQuestion('What the highest spending on for?', '2026-11', today).intent, 'topSpending');
  assert.equal(parseQuestion('What’s my highest spending category?', '2026-11', today).intent, 'topSpending');
  assert.equal(parseQuestion('What did I spend the most on last year?', '2026-11', today).prefix, '2025');
});

test('spending uses one day, a month, a year, and a category', () => {
  assert.equal(ask('How much did I spend on 2026-11-13?').text, 'You spent $180.85 on Nov 13, 2026.');
  assert.equal(ask('How much did I spend in October 2026?').text, 'You spent $1,415.75 in October 2026.');
  assert.equal(ask('How much did I spend in 2025?').text, 'You spent $1,404.95 in 2025.');
  assert.equal(ask('How much did I spend in November on food & drink?').text,
    'You spent $375.20 on food & drink in November 2026.');
  assert.equal(ask('Total spending on groceries in 2026-11').text,
    'You spent $375.20 on food & drink in November 2026.');
});

test('numeric dates and months accept single-digit components', () => {
  const november9 = ask('How much did I spend on 2026-11-9?');
  assert.equal(november9.text, 'You spent $81.70 on Nov 9, 2026.');
  assert.deepEqual(november9, ask('How much did I spend on 2026-11-09?'));
  assert.equal(parseQuestion('Spending on 2026-9-7').prefix, '2026-09-07');
  assert.equal(ask('Spending in 2026-9').text, 'You spent $1,422.30 in September 2026.');
  assert.equal(parseQuestion('Spending on 2024-2-29').prefix, '2024-02-29');
  assert.match(ask('Spending on 2026-2-29').text, /isn’t on the calendar/);
});

test('matching transactions are exactly the entries used for each answer', () => {
  const date = '2026-11-13';
  const dayAnswer = ask(`How much did I spend on ${date}?`);
  const day = dayAnswer.groups[0].entries;
  assert.deepEqual(day, sample.filter((entry) => entry.date === date && entry.type === 'expense'));
  assert.equal(day.reduce((sum, entry) => sum + entry.amountCents, 0), 18085);
  assert.equal(dayAnswer.emptyLabel, 'No expenses recorded.');

  const november = sample.filter((entry) => entry.date.startsWith('2026-11'));
  const expenses = november.filter((entry) => entry.type === 'expense');
  assert.deepEqual(ask('How much did I spend on food?').groups[0].entries,
    expenses.filter((entry) => entry.category === 'Food & drink'));
  const savingsAll = ask('How much did I save?');
  assert.deepEqual(savingsAll.groups[0].entries, sample);
  assert.equal(savingsAll.emptyLabel, 'No transactions recorded.');
  assert.deepEqual(ask('What did I spend the most on?').groups[0].entries,
    sample.filter((entry) => entry.type === 'expense'));
  assert.deepEqual(ask('How much did I save in November 2026?').groups[0].entries, november);
  assert.deepEqual(ask('What did I spend the most on in November 2026?').groups[0].entries, expenses);
  assert.deepEqual(ask('How much did I spend on 2026-11-22?').groups[0].entries, []);
});

test('monthly comparisons include both expense totals and their matching entries', () => {
  const relative = ask('Did I spend more this month than last month?');
  assert.equal(relative.text, 'You spent $246.20 more in November 2026 than in October 2026.');
  assert.equal(relative.detail, 'November 2026: $1,661.95 · October 2026: $1,415.75');
  assert.equal(relative.emptyLabel, 'No expenses recorded.');
  assert.deepEqual(relative, ask('Compare 2026-11 and 2026-10'));
  assert.deepEqual(relative, ask('Compare spending in November 2026 to October 2026'));
  for (const [index, month] of ['2026-11', '2026-10'].entries()) {
    assert.deepEqual(relative.groups[index].entries,
      sample.filter((entry) => entry.type === 'expense' && entry.date.startsWith(month)));
  }
  assert.equal(ask('Spending in October vs. November').text,
    'You spent $246.20 less in October 2026 than in November 2026.');
  assert.deepEqual(parseQuestion('Compare this month to last month', '', new Date(2027, 0, 1)).months,
    ['2027-01', '2026-12']);
});

test('monthly comparisons handle ties, empty activity, and invalid periods', () => {
  const tied = [
    { date: '2026-11-05', type: 'expense', category: 'Bills', amountCents: 1500 },
    { date: '2026-10-05', type: 'expense', category: 'Bills', amountCents: 1500 },
  ];
  assert.match(ask('Compare November vs October', '2026-11', tied).text, /spent the same amount/);
  const empty = ask('Compare October 2026 to January 2024');
  assert.match(empty.detail, /January 2024: \$0\.00 \(no expenses recorded\)/);
  assert.deepEqual(empty.groups[1].entries, []);
  const bothEmpty = ask('Compare January 2024 to February 2024');
  assert.match(bothEmpty.text, /No expenses were recorded/);
  assert.deepEqual(bothEmpty.groups, []);
  assert.equal(bothEmpty.matchCount, 0);
  assert.match(ask('Compare yesterday to October').text, /Choose two calendar months/);
  assert.match(ask('Compare 2026-13 to October').text, /Choose two calendar months/);
  assert.match(ask('Compare November to November 2026').text, /Choose two different months/);
});

test('monthly comparisons use an explicit year for a month with no year', () => {
  assert.deepEqual(parseQuestion('Compare October and November 2025', '2026-11', today).months,
    ['2025-10', '2025-11']);
  assert.deepEqual(parseQuestion('Compare 2025-11 to October', '2026-11', today).months,
    ['2025-11', '2025-10']);
  assert.deepEqual(parseQuestion('Compare November 2025 to October 2026', '2026-11', today).months,
    ['2025-11', '2026-10']);
  assert.deepEqual(parseQuestion('Compare this month to November 2025', '2026-11', today).months,
    ['2026-11', '2025-11']);
});

test('undated savings and top categories use all dates, and spending still uses the selected month', () => {
  assert.equal(ask('How much did I save?').text, 'Your net savings across all dates were $26,704.00.');
  assert.deepEqual(ask('How much did I save?', '2026-03'), ask('How much did I save all time?'));
  assert.equal(ask('What did I spend the most on?').text,
    'Housing was your highest spending category across all dates at $10,800.00.');
  assert.deepEqual(ask('What did I spend the most on?', '2026-03'), ask('What did I spend the most on all time?'));
  assert.equal(ask('How much did I save in November 2026?').text,
    'Your net savings in November 2026 were $2,589.55.');
  assert.equal(ask('What did I spend the most on in November 2026?').text,
    'Housing was your highest spending category in November 2026 at $900.00.');
  assert.equal(ask('How much did I spend?').text, 'You spent $1,661.95 in November 2026.');
});

test('empty dates, negative savings, and ties have distinct answers', () => {
  assert.match(ask('What did I spend the most on in 2020?').text, /no expenses/);
  assert.match(ask('Savings this month', '2026-11', []).text, /no transactions/);
  const tied = [
    { date: '2026-11-20', category: 'Bills', type: 'expense', amountCents: 1005 },
    { date: '2026-11-20', category: 'Transport', type: 'expense', amountCents: 1005 },
  ];
  assert.match(ask('What did I spend the most on?', '2026-11', tied).text, /Bills and Transport tied/);
  assert.match(ask('Savings', '2026-11', tied).text, /-\$20\.10/);
});

test('invalid dates and extra text never produce financial totals', () => {
  assert.match(ask('How much did I spend on February 29, 2026?').text, /isn’t on the calendar/);
  assert.match(ask('How much did I spend in 2026-13?').text, /isn’t on the calendar/);
  assert.match(ask('Savings???').text, /couldn’t read/);
  assert.match(ask('What is the weather?').text, /couldn’t read/);
  assert.match(ask('Spending 2026-11 $').text, /couldn’t read/);
  assert.equal(parseQuestion('Spending on 2024-02-29', '', today).prefix, '2024-02-29');
});

test('the ledger accumulates exact cents', () => {
  assert.equal(amountInCents('1234.5'), 123450);
  assert.equal(amountInCents('0.01'), 1);
  assert.equal(amountInCents('1.005'), 0);
  assert.equal(amountInCents('-10'), 0);
  const result = summarize([
    { date: '2026-11-01', amountCents: 30, type: 'income', category: 'Salary' },
    { date: '2026-11-02', amountCents: 10, type: 'expense', category: 'Bills' },
    { date: '2026-11-03', amountCents: 20, type: 'expense', category: 'Bills' },
    { date: '2026-10-02', amountCents: 1, type: 'expense', category: 'Bills' },
  ], '2026-11');
  assert.equal(result.savings, 0);
  assert.deepEqual(result.ranked, [['Bills', { amount: 30, count: 2 }]]);
});

test('expanded sample data covers every 2026 month through November', () => {
  assert.equal(expandSampleLedger(null).length, 149);
  assert.equal(new Set(sample.map(({ id }) => id)).size, sample.length);
  for (let month = 1; month <= 11; month += 1) {
    const prefix = `2026-${String(month).padStart(2, '0')}`;
    const totals = summarize(sample, prefix);
    assert.ok(totals.income > 0 && totals.spending > 0, prefix);
  }
});

test('sample expansion preserves saved edits and does not restore deleted original entries', () => {
  const [edited, deleted] = sample.filter(({ id }) => !id.startsWith('sample-v2-'));
  const custom = { ...edited, id: 'a-custom-entry', description: 'Custom transaction' };
  const saved = [{ ...edited, amountCents: 1234 }, custom];
  const result = expandSampleLedger(saved);
  assert.equal(result.length, 114);
  assert.equal(result.find(({ id }) => id === edited.id).amountCents, 1234);
  assert.ok(result.includes(custom));
  assert.ok(!result.some(({ id }) => id === deleted.id));
  assert.deepEqual(expandSampleLedger(result), result);
});
