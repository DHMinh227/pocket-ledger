import { expenseCategories, incomeCategories, validDate } from '../ledger.js';

export const PROTOCOL = 1;
export const MAX_AMOUNT = 999_999_999;
export const MAX_RECORDS = 200_000;
export const MAX_FUTURE_MS = 300_000;
export const groups = ['amountCents', 'date', 'description', 'classification'];
const idPattern = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;
const clockPattern = /^(\d{15}):(\d{6}):([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;
const types = { expense: expenseCategories, income: incomeCategories };

export function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function validateEntry(entry) {
  assert(entry && typeof entry.id === 'string' && idPattern.test(entry.id), 'Invalid transaction ID.');
  validateFields({ amountCents: entry.amountCents, date: entry.date,
    description: entry.description, classification: { type: entry.type, category: entry.category } });
  return entry;
}

export function validateFields(fields) {
  assert(fields && typeof fields === 'object' && !Array.isArray(fields), 'Invalid changed fields.');
  for (const [key, value] of Object.entries(fields)) {
    assert(groups.includes(key), 'Unknown transaction field.');
    if (key === 'amountCents') assert(Number.isInteger(value) && value > 0 && value <= MAX_AMOUNT, 'Amount must be positive integer cents, at most $9,999,999.99.');
    if (key === 'date') assert(typeof value === 'string' && validDate(value), 'Invalid calendar date.');
    if (key === 'description') assert(typeof value === 'string' && value.trim().length > 0 && value.length <= 80, 'Description must contain 1–80 characters.');
    if (key === 'classification') assert(value && Object.keys(value).length === 2 && types[value.type]?.some(({ name }) => name === value.category), 'Category must match the income or expense type.');
  }
}

export function validateOperation(op, now = Date.now()) {
  assert(op && op.protocol === PROTOCOL, 'Unsupported sync protocol. Update Pocket Ledger.');
  assert([op.id, op.recordId, op.deviceId].every((id) => typeof id === 'string' && idPattern.test(id)), 'Invalid operation identity.');
  assert(op.ledgerId === 'main' || op.ledgerId === 'sample', 'Invalid ledger.');
  const clock = typeof op.clock === 'string' && op.clock.match(clockPattern);
  assert(clock && clock[3] === op.deviceId && Number(clock[1]) <= now + MAX_FUTURE_MS, 'Invalid clock or device time is too far in the future.');
  assert(['put', 'delete', 'restore'].includes(op.kind), 'Invalid operation kind.');
  validateFields(op.fields);
  assert(op.kind !== 'put' || Object.keys(op.fields).length > 0, 'An edit needs changed fields.');
  assert(op.kind !== 'delete' || Object.keys(op.fields).length === 0, 'A deletion cannot edit fields.');
  assert(Array.isArray(op.restores) && op.restores.length <= 10000 && op.restores.every((id) => typeof id === 'string' && idPattern.test(id)), 'Invalid deletion references.');
  assert(op.kind === 'restore' || op.restores.length === 0, 'Only restore can clear deletion markers.');
  return op;
}

export function nextClock(previous, deviceId, now = Date.now()) {
  const [wall = 0, logical = -1] = (previous || '').split(':').map(Number);
  let time = Math.max(now, wall || 0);
  let counter = time === wall ? logical + 1 : 0;
  if (counter > 999999) { time += 1; counter = 0; }
  assert(time <= now + MAX_FUTURE_MS, 'Correct your device clock before making more changes.');
  return `${String(time).padStart(15, '0')}:${String(counter).padStart(6, '0')}:${deviceId}`;
}

export function emptyRecord(id) { return { id, values: {}, versions: {}, deletes: [], restored: [] }; }
export function isDeleted(record) { return record.deletes.some((id) => !record.restored.includes(id)); }
export function materialize(record) {
  if (!groups.every((key) => key in record.values)) return null;
  const { classification, ...fields } = record.values;
  return { id: record.id, ...fields, ...classification };
}

/** A join over field versions and deletion sets: commutative, associative, idempotent. */
export function mergeOperation(record, op) {
  const base = record || emptyRecord(op.recordId);
  const values = { ...base.values };
  if (values.classification) {
    values.classification = { type: values.classification.type, category: values.classification.category };
  }
  const next = {
    id: base.id,
    values,
    versions: { ...base.versions },
    deletes: [...base.deletes],
    restored: [...base.restored],
  };
  for (const [key, value] of Object.entries(op.fields)) {
    if (!next.versions[key] || op.clock > next.versions[key]) {
      next.values[key] = key === 'classification' ? { type: value.type, category: value.category } : value;
      next.versions[key] = op.clock;
    }
  }
  let deletesChanged = false;
  if (op.kind === 'delete' && !next.deletes.includes(op.id)) {
    next.deletes.push(op.id);
    deletesChanged = true;
  }
  let restoredChanged = false;
  for (const id of op.restores) {
    if (!next.restored.includes(id)) {
      next.restored.push(id);
      restoredChanged = true;
    }
  }
  if (deletesChanged) next.deletes.sort();
  if (restoredChanged) next.restored.sort();
  return next;
}

export function entryFields(entry) {
  return { amountCents: entry.amountCents, date: entry.date, description: entry.description,
    classification: { type: entry.type, category: entry.category } };
}
