import test from 'node:test';
import assert from 'node:assert/strict';
import fixtures from '../protocol/fixtures.json' with { type: 'json' };
import { nextClock, validateOperation } from '../web/data/protocol.js';

test('JavaScript accepts and rejects the protocol v1 fixtures', () => {
  for (const fixture of fixtures.cases) {
    const operation = { ...fixtures.base, ...fixture.patch };
    if (fixture.valid) assert.doesNotThrow(() => validateOperation(operation, fixtures.now), fixture.name);
    else assert.throws(() => validateOperation(operation, fixtures.now), undefined, fixture.name);
  }
});
test('hybrid clocks remain ordered across clock rollback, remote observation and logical overflow', () => {
  const device = fixtures.base.deviceId;
  const first = nextClock('', device, fixtures.now);
  const second = nextClock(first, device, fixtures.now - 1000);
  assert.ok(second > first);
  const remote = first.replace(':000000:', ':000123:');
  assert.ok(nextClock(remote, device, fixtures.now) > remote);
  const overflow = first.replace(':000000:', ':999999:');
  assert.ok(nextClock(overflow, device, fixtures.now) > overflow);
});
