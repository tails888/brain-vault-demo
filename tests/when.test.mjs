import assert from 'node:assert/strict';
import { test } from 'node:test';
import { around, momentOf, repeatOf } from '../server/when.js';

const at = (local) => momentOf(local, 'Europe/Riga');

test('a repeat keeps the time of day and steps by its period', () => {
  assert.equal(repeatOf('2026-12-10 09:00', 'day', 1), '2026-12-11 09:00');
  assert.equal(repeatOf('2026-12-28 09:00', 'week', 1), '2027-01-04 09:00');
  assert.equal(repeatOf('2026-12-10 09:00', 'month', 2), '2027-02-10 09:00');
  assert.equal(repeatOf('2026-12-10 09:00', 'year', 1), '2027-12-10 09:00');
});

test('the 31st lands on the last day of a shorter month, then goes back to the 31st', () => {
  assert.equal(repeatOf('2027-01-31 08:30', 'month', 1), '2027-02-28 08:30');
  assert.equal(repeatOf('2027-01-31 08:30', 'month', 2), '2027-03-31 08:30');
  assert.equal(repeatOf('2028-02-29 08:30', 'year', 1), '2029-02-28 08:30');
});

test('before the first time nothing is due yet', () => {
  assert.deepEqual(around('2026-12-10 09:00', 'day', 'Europe/Riga', at('2026-12-09 12:00')), { last: null, next: '2026-12-10 09:00' });
});

test('a repeating reminder is due at its latest time and comes up again at the one after', () => {
  assert.deepEqual(around('2026-12-10 09:00', 'day', 'Europe/Riga', at('2026-12-10 09:00')), { last: '2026-12-10 09:00', next: '2026-12-11 09:00' });
  assert.deepEqual(around('2026-12-10 09:00', 'day', 'Europe/Riga', at('2027-03-01 08:59')), { last: '2027-02-28 09:00', next: '2027-03-01 09:00' });
  assert.deepEqual(around('2026-12-07 09:00', 'week', 'Europe/Riga', at('2026-12-20 10:00')), { last: '2026-12-14 09:00', next: '2026-12-21 09:00' });
  assert.deepEqual(around('2026-01-31 09:00', 'month', 'Europe/Riga', at('2026-03-15 10:00')), { last: '2026-02-28 09:00', next: '2026-03-31 09:00' });
  assert.deepEqual(around('2020-06-01 09:00', 'year', 'Europe/Riga', at('2026-12-10 10:00')), { last: '2026-06-01 09:00', next: '2027-06-01 09:00' });
});

test('nine in the morning stays nine across a clock change', () => {
  const { next } = around('2027-03-27 09:00', 'day', 'Europe/Riga', at('2027-03-27 12:00'));
  assert.equal(next, '2027-03-28 09:00');
  assert.equal(at(next) - at('2027-03-27 09:00'), 23 * 3600_000); // the night the clocks go forward
});

test('a reminder that does not repeat is due once', () => {
  assert.deepEqual(around('2026-12-10 09:00', null, 'Europe/Riga', at('2026-12-11 09:00')), { last: '2026-12-10 09:00', next: null });
});
