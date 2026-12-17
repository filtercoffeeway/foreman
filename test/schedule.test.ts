import test from 'node:test';
import assert from 'node:assert/strict';
import { isDue, lastDue } from '../src/schedule.ts';

// Wednesday 2026-12-16 10:30 local
const now = new Date(2026, 11, 16, 10, 30, 0);
const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo, d, h, mi, 0, 0).getTime();

test('hourly is due at the top of the hour', () => assert.equal(lastDue('hourly', '', now).getTime(), at(2026, 11, 16, 10, 0)));
test('daily after its time is today', () => assert.equal(lastDue('daily', '09:00', now).getTime(), at(2026, 11, 16, 9, 0)));
test('daily before its time is yesterday', () => assert.equal(lastDue('daily', '18:00', now).getTime(), at(2026, 11, 15, 18, 0)));
test('weekdays skips the weekend', () => {
  const monMorning = new Date(2026, 11, 14, 8, 0, 0); // Monday 08:00, due time 09:00 not reached
  assert.equal(lastDue('weekdays', '09:00', monMorning).getTime(), at(2026, 11, 11, 9, 0)); // previous Friday? Thursday=10, Friday=11
});
test('weekly picks the right weekday', () => assert.equal(lastDue('weekly:1', '07:00', now).getTime(), at(2026, 11, 14, 7, 0))); // Monday
test('due when last run is older than the latest due time', () => {
  assert.equal(isDue({ cadence: 'daily', at: '09:00', last_run: at(2026, 11, 15, 9, 1), enabled: 1, created_at: 0 }, now), true);
  assert.equal(isDue({ cadence: 'daily', at: '09:00', last_run: at(2026, 11, 16, 9, 1), enabled: 1, created_at: 0 }, now), false);
});
test('a new schedule does not fire for a due time before it existed', () => {
  assert.equal(isDue({ cadence: 'daily', at: '09:00', last_run: null, enabled: 1, created_at: at(2026, 11, 16, 9, 30) }, now), false);
});
test('disabled never fires', () => assert.equal(isDue({ cadence: 'hourly', at: '', last_run: null, enabled: 0, created_at: 0 }, now), false));
