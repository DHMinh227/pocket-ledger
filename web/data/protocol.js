import { expenseCategories, incomeCategories, validDate } from '../ledger.js';

export const PROTOCOL = 1;
export const MAX_AMOUNT = 999_999_999;
export const MAX_RECORDS = 200_000;
const MAX_FUTURE_MS = 300_000;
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

function validateFields(fields) {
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
  assert(op && op.protocol === PROTOCOL, 'Unsupported ledger backup protocol. Update Pocket Ledger.');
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

export function clockTimestampMs(clock) {
  const match = typeof clock === 'string' && clock.match(clockPattern);
  if (match) return Number(match[1]);
  const prefix = typeof clock === 'string' ? Number(clock.split(':')[0]) : NaN;
  return Number.isFinite(prefix) ? prefix : 0;
}

function emptyRecord(id) { return { id, values: {}, versions: {}, deletes: [], restored: [] }; }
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

export function canonicalOperation(op, ledgerId = op.ledgerId) {
  const fields = {};
  for (const key of groups) {
    if (key in op.fields) {
      fields[key] = key === 'classification'
        ? { type: op.fields.classification.type, category: op.fields.classification.category }
        : op.fields[key];
    }
  }
  return JSON.stringify({
    protocol: op.protocol, id: op.id, ledgerId, deviceId: op.deviceId,
    recordId: op.recordId, clock: op.clock, kind: op.kind, fields,
    restores: [...op.restores].sort(),
  });
}

function sameStringList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, i) => value === right[i]);
}

export function sameRecordState(a, b) {
  if (!a || !b || a.id !== b.id || !a.values || !b.values || typeof b.values !== 'object') return false;
  if (Object.keys(b.values).some((k) => !groups.includes(k))) return false;
  for (const key of groups) {
    const hasA = key in a.values;
    if (hasA !== (key in b.values)) return false;
    if (!hasA) continue;
    if (key === 'classification') {
      if (!b.values.classification || a.values.classification.type !== b.values.classification.type ||
        a.values.classification.category !== b.values.classification.category) return false;
    } else if (a.values[key] !== b.values[key]) return false;
  }
  return sameStringList(a.deletes, b.deletes) && sameStringList(a.restored, b.restored);
}

export function validateBackupPayload(backup, now = Date.now()) {
  assert(
    backup?.format === 'pocket-ledger' && backup.version === 1 && backup.currency === 'USD' &&
      Array.isArray(backup.records) && backup.records.length <= MAX_RECORDS && Array.isArray(backup.operations),
    'Unsupported Pocket Ledger backup.',
  );
  const seenOps = new Map();
  const operations = [];
  const records = new Map();
  for (const item of backup.operations) {
    assert(item && typeof item === 'object' && item.operation, 'Unsupported Pocket Ledger backup.');
    const op = item.operation;
    validateOperation(op, now);
    const canonical = canonicalOperation(op);
    if (seenOps.has(op.id)) {
      assert(seenOps.get(op.id) === canonical, 'An operation ID was reused with different contents.');
      continue;
    }
    seenOps.set(op.id, canonical);
    operations.push(op);
    records.set(op.recordId, mergeOperation(records.get(op.recordId), op));
  }
  assert(records.size === backup.records.length, 'Incomplete backup history.');
  const seenRecordIds = new Set();
  for (const record of backup.records) {
    assert(record && typeof record.id === 'string' && !seenRecordIds.has(record.id), 'Incomplete backup history.');
    seenRecordIds.add(record.id);
    const rebuilt = records.get(record.id);
    assert(sameRecordState(rebuilt, record), 'Backup state does not match its history.');
    const entry = materialize(rebuilt);
    if (entry) validateEntry(entry);
  }
  return { operations, records };
}

export function buildBackupEnvelope({ exportedAt, ledger, records, operations }) {
  return { format: 'pocket-ledger', version: 1, currency: 'USD', exportedAt, ledger, records, operations };
}

/** Assembles a Pocket Ledger v1 backup object from an array of v1 operations in a single pass. */
export function assembleBackupFromOperations(
  operations,
  { now = Date.now(), ledgerId = 'import', ledgerName = 'Imported ledger', updatedAt = now, validate = true } = {},
) {
  const records = new Map();
  const timestamp = new Date(now).toISOString();
  const wrappedOperations = operations.map((operation) => {
    if (validate) validateOperation(operation, now);
    records.set(operation.recordId, mergeOperation(records.get(operation.recordId), operation));
    return { received_at: timestamp, operation };
  });
  const recordList = [...records.values()];
  if (validate) {
    for (const record of recordList) {
      const entry = materialize(record);
      if (entry) validateEntry(entry);
    }
  }
  return buildBackupEnvelope({
    exportedAt: timestamp,
    ledger: { id: ledgerId, name: ledgerName, updatedAt },
    records: recordList,
    operations: wrappedOperations,
  });
}
