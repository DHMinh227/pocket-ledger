import { displayDate, money } from '../ledger.js';
import { daysBetweenIso } from './semantic.js';

/**
 * Stage 5: Pure Functional Goal Math + Rule-Based Feasibility & Alert Engine.
 *
 * All calculations run strictly in integer cents (zero floating-point drift)
 * and guard against zero divisors (`daysLeft === 0`, `dailyGoalReserve === 0`,
 * `income === 0`).
 */

/** Computes remaining amount, days left, and exact ceiling daily savings for a goal. */
export function computeGoalProgress(goal, todayIso) {
  const targetCents = Math.max(0, Math.trunc(Number(goal.targetCents ?? goal.target_cents ?? 0)));
  const savedCents = Math.max(0, Math.trunc(Number(goal.savedCents ?? goal.saved_cents ?? 0)));
  const remainingCents = Math.max(0, targetCents - savedCents);
  const daysLeft = daysBetweenIso(todayIso, goal.deadline);
  const progressPct = targetCents > 0 ? Math.min(100, Math.round((savedCents / targetCents) * 100)) : 100;

  let status = 'active';
  if (remainingCents === 0) status = 'completed';
  else if (daysLeft <= 0) status = 'overdue';

  const requiredDailyCents = status === 'active'
    ? Math.ceil(remainingCents / daysLeft)
    : 0;

  return {
    id: goal.id,
    name: goal.name,
    targetCents,
    savedCents,
    remainingCents,
    deadline: goal.deadline,
    daysLeft,
    requiredDailyCents,
    progressPct,
    status,
  };
}

/**
 * Feature 6 — Overspending Rule Engine.
 * Evaluates income vs spending against the configurable warning threshold (%).
 */
export function evaluateOverspendingAlert({
  income = 0,
  spending = 0,
  thresholdPct = 80,
  periodLabel = 'this period',
}) {
  const safeThreshold = Math.max(1, Math.min(100, Math.round(Number(thresholdPct) || 80)));

  if (spending === 0 && income === 0) {
    return {
      severity: 'ok',
      ratioPct: 0,
      thresholdPct: safeThreshold,
      income,
      spending,
      remainingCents: 0,
      overCents: 0,
      headline: `No transactions recorded ${periodLabel}.`,
      detail: `Alert threshold is set to ${safeThreshold}% of income.`,
    };
  }

  if (spending > income) {
    const overCents = spending - income;
    const ratioPct = income > 0 ? Math.round((spending / income) * 1000) / 10 : null;
    return {
      severity: 'critical',
      ratioPct,
      thresholdPct: safeThreshold,
      income,
      spending,
      remainingCents: 0,
      overCents,
      headline: `Overspending alert: expenses exceed income ${periodLabel} by ${money(overCents)}.`,
      detail: income > 0
        ? `Spent ${money(spending)} vs. ${money(income)} income (${ratioPct}% of income; threshold ${safeThreshold}%).`
        : `Spent ${money(spending)} with $0.00 recorded income ${periodLabel}.`,
    };
  }

  const ratioPct = income > 0 ? Math.round((spending / income) * 1000) / 10 : 0;
  const remainingCents = income - spending;

  if (income > 0 && spending * 100 >= income * safeThreshold) {
    return {
      severity: 'warning',
      ratioPct,
      thresholdPct: safeThreshold,
      income,
      spending,
      remainingCents,
      overCents: 0,
      headline: `Budget warning: you’ve spent ${ratioPct}% of your income ${periodLabel}.`,
      detail: `${money(spending)} spent of ${money(income)} income (${money(remainingCents)} remaining before exceeding income; alert threshold ${safeThreshold}%).`,
    };
  }

  return {
    severity: 'ok',
    ratioPct,
    thresholdPct: safeThreshold,
    income,
    spending,
    remainingCents,
    overCents: 0,
    headline: `Cashflow looks healthy ${periodLabel} (${ratioPct}% of income spent).`,
    detail: `${money(spending)} spent out of ${money(income)} income — ${money(remainingCents)} surplus (alert threshold ${safeThreshold}%).`,
  };
}

/**
 * Feature 5 — Fixed 4-Tier Spending Feasibility Rule Engine.
 *
 * Fixes both original spec bugs:
 *   1. Zero division-by-zero when `dailyGoalReserveCents === 0` (no active goals).
 *   2. Explicit monthly cashflow check so Feasibility never contradicts Feature 6.
 */
export function evaluateFeasibility({
  amountCents,
  note = '',
  balanceCents,
  monthIncome,
  monthSpending,
  avgDailyExpenseCents,
  goals = [],
  todayIso,
  thresholdPct = 80,
}) {
  const computedGoals = goals.map((g) => computeGoalProgress(g, todayIso));
  const activeGoals = computedGoals.filter((g) => g.status === 'active' && g.remainingCents > 0);
  const dailyGoalReserveCents = activeGoals.reduce((sum, g) => sum + g.requiredDailyCents, 0);
  const totalGoalRemainingCents = activeGoals.reduce((sum, g) => sum + g.remainingCents, 0);
  const projectedBalanceCents = balanceCents - amountCents;
  const projectedMonthSpending = monthSpending + amountCents;
  const monthlyPaceCents = avgDailyExpenseCents * 30;
  const targetLabel = note ? `${money(amountCents)} for "${note}"` : money(amountCents);

  const facts = {
    amountCents,
    balanceCents,
    projectedBalanceCents,
    monthIncome,
    monthSpending,
    projectedMonthSpending,
    avgDailyExpenseCents,
    activeGoalCount: activeGoals.length,
    dailyGoalReserveCents,
    totalGoalRemainingCents,
  };

  // Rule 1: Exceeds available balance
  if (amountCents > balanceCents) {
    const deficit = amountCents - Math.max(0, balanceCents);
    return {
      verdict: 'infeasible',
      severity: 'critical',
      facts,
      text: `Not feasible: ${targetLabel} exceeds your current balance of ${money(balanceCents)} by ${money(deficit)}.`,
      detail: `Current balance: ${money(balanceCents)} · 30-day average spend: ${money(avgDailyExpenseCents)}/day · Active goal reserve: ${money(dailyGoalReserveCents)}/day.`,
    };
  }

  // Rule 2: Breaks active goal commitments OR pushes current month over income
  const breaksGoals = totalGoalRemainingCents > 0 && projectedBalanceCents < totalGoalRemainingCents;
  const breaksMonthlyCashflow = monthIncome > 0 && projectedMonthSpending > monthIncome;

  if (breaksGoals || breaksMonthlyCashflow) {
    const reasons = [];
    if (breaksGoals) {
      const shortfall = totalGoalRemainingCents - projectedBalanceCents;
      const delayPart = dailyGoalReserveCents > 0
        ? ` (~${Math.ceil(shortfall / dailyGoalReserveCents)} extra days of saving)`
        : '';
      reasons.push(`leaves ${money(projectedBalanceCents)}, which is ${money(shortfall)} short of your active savings goals${delayPart}`);
    }
    if (breaksMonthlyCashflow) {
      const over = projectedMonthSpending - monthIncome;
      reasons.push(`pushes this month’s expenses over income by ${money(over)}`);
    }
    return {
      verdict: 'high_risk',
      severity: 'critical',
      facts,
      text: `High risk: spending ${targetLabel} ${reasons.join(' and ')}.`,
      detail: `Post-purchase balance: ${money(projectedBalanceCents)} · This month: ${money(projectedMonthSpending)} projected vs. ${money(monthIncome)} income · Active goals: ${activeGoals.length} (${money(dailyGoalReserveCents)}/day).`,
    };
  }

  // Rule 3: Eats into 30-day living cushion or crosses monthly alert threshold
  const requiredCushion = monthlyPaceCents + dailyGoalReserveCents * 30;
  const crossesThreshold = monthIncome > 0 && projectedMonthSpending * 100 >= monthIncome * thresholdPct;

  if (projectedBalanceCents < requiredCushion || crossesThreshold) {
    const daysCovered = avgDailyExpenseCents > 0
      ? Math.floor(projectedBalanceCents / avgDailyExpenseCents)
      : null;
    const cushionDetail = daysCovered !== null
      ? `remaining balance covers ~${daysCovered} days at your 30-day spending pace (${money(avgDailyExpenseCents)}/day)`
      : `balance drops to ${money(projectedBalanceCents)}`;
    const thresholdNote = crossesThreshold
      ? ` and reaches ${Math.round((projectedMonthSpending / monthIncome) * 1000) / 10}% of this month’s income`
      : '';
    return {
      verdict: 'caution',
      severity: 'warning',
      facts,
      text: `Feasible with caution: you can afford ${targetLabel}, but ${cushionDetail}${thresholdNote}.`,
      detail: `Balance after purchase: ${money(projectedBalanceCents)} · Active goal reserve: ${money(dailyGoalReserveCents)}/day · Recommended 30-day buffer: ${money(requiredCushion)}.`,
    };
  }

  // Rule 4: Safe & feasible
  const daysCovered = avgDailyExpenseCents > 0
    ? Math.floor(projectedBalanceCents / avgDailyExpenseCents)
    : null;
  return {
    verdict: 'safe',
    severity: 'ok',
    facts,
    text: `Feasible: ${targetLabel} fits comfortably within your balance, monthly budget, and active savings goals.`,
    detail: `Balance after purchase: ${money(projectedBalanceCents)}${daysCovered !== null ? ` (~${daysCovered} days of spending cushion)` : ''} · Active goal reserve: ${money(dailyGoalReserveCents)}/day.`,
  };
}

/** Formats exact percentage change safely (returns null when baseline is zero). */
export function formatPercentDelta(current, baseline) {
  if (baseline === 0) return null;
  const pct = ((current - baseline) / Math.abs(baseline)) * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

export function formatGoalSummaryLine(g) {
  if (g.status === 'completed') {
    return `${g.name}: ${money(g.savedCents)} / ${money(g.targetCents)} (Completed!)`;
  }
  if (g.status === 'overdue') {
    return `${g.name}: ${money(g.savedCents)} / ${money(g.targetCents)} (${money(g.remainingCents)} remaining · deadline ${displayDate(g.deadline)} passed)`;
  }
  return `${g.name}: ${money(g.savedCents)} / ${money(g.targetCents)} (${g.progressPct}%) · Save ${money(g.requiredDailyCents)}/day for ${g.daysLeft} ${g.daysLeft === 1 ? 'day' : 'days'} until ${displayDate(g.deadline)}`;
}
