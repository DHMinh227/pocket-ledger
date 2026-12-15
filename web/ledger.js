import { createArrayQuerySource } from './query.js';

export const expenseCategories = [
  { name: 'Housing', color: '#6459e8', icon: 'house' },
  { name: 'Food & drink', color: '#f39a78', icon: 'coffee' },
  { name: 'Shopping', color: '#af83e8', icon: 'shopping-bag' },
  { name: 'Transport', color: '#55bda6', icon: 'car-front' },
  { name: 'Bills', color: '#efbb5c', icon: 'zap' },
  { name: 'Entertainment', color: '#629be7', icon: 'sparkles' },
  { name: 'Health', color: '#d66a9e', icon: 'plus' },
  { name: 'Other', color: '#a1a9bf', icon: 'receipt-text' },
];

export const incomeCategories = [
  { name: 'Salary', color: '#15846a', icon: 'wallet' },
  { name: 'Freelance', color: '#15846a', icon: 'wallet' },
  { name: 'Other income', color: '#15846a', icon: 'wallet' },
];

const categories = [...expenseCategories, ...incomeCategories];
const categoryByName = new Map(categories.map((category) => [category.name, category]));
const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const fullDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const shortDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthYear = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

export const money = (cents) => currency.format(cents / 100);
/** Formats integer cents as a fixed 2-decimal string without floating-point arithmetic. */
export function formatCentsDecimal(amountCents) {
  const cents = Math.trunc(Number(amountCents));
  const abs = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
export const countLabel = (count, singular, plural) => `${count} ${count === 1 ? singular : plural}`;
const utcDate = (iso) => new Date(`${iso}T00:00:00Z`);
export const displayDate = (iso, short = false) => (short ? shortDate : fullDate).format(utcDate(iso));
export const displayMonth = (isoMonth) => monthYear.format(utcDate(`${isoMonth}-01`));
export const categoryInfo = (name) => categoryByName.get(name) ?? categoryByName.get('Other');

const pad = (number, width = 2) => String(number).padStart(width, '0');
export const monthKey = (year, month) => `${pad(year, 4)}-${pad(month)}`;
export const dateKey = (year, month, day) => `${monthKey(year, month)}-${pad(day)}`;
export const localDateKey = (date = new Date()) =>
  dateKey(date.getFullYear(), date.getMonth() + 1, date.getDate());

export function previousMonthKey(isoMonth) {
  const [year, month] = isoMonth.split('-').map(Number);
  return month === 1 ? monthKey(year - 1, 12) : monthKey(year, month - 1);
}

export function validDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || iso.startsWith('0000-')) return false;
  const date = utcDate(iso);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === iso;
}

export function amountInCents(amount) {
  const match = amount.trim().match(/^(\d{1,7})(?:\.(\d{1,2}))?$/);
  return match ? Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0')) : 0;
}

export function summarize(transactions, prefix = '') {
  return createArrayQuerySource(transactions).summarize({ prefix }).summary;
}
