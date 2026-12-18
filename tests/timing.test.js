import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextOccurrence, normalizeTiming } from '../personal-agent/server/modules/schedules/index.js';

test('validates each timing type and its boundaries', () => {
  for (const timing of [
    { type: 'once', at: 1 },
    { type: 'interval', minutes: 1 },
    { type: 'interval', minutes: 10080 },
    { type: 'daily', time: '00:00' },
    { type: 'weekly', day: 6, time: '23:59' },
  ]) assert.deepEqual(normalizeTiming(timing), timing);
  for (const timing of [
    null, { type: 'cron' }, { type: 'once', at: NaN }, { type: 'once', at: 0 }, { type: 'once', at: 9e15 },
    { type: 'interval', minutes: 0 }, { type: 'interval', minutes: 10081 }, { type: 'interval', minutes: 2.5 },
    { type: 'weekly', day: 7, time: '09:00' }, { type: 'weekly', day: -1, time: '09:00' },
    { type: 'daily', time: '24:00' }, { type: 'daily', time: '9:00' },
  ]) assert.throws(() => normalizeTiming(timing));
});

test('finds future daily and weekly times in the local time zone', () => {
  const today = new Date(2026, 11, 10, 8).getTime();
  const day = new Date(today).getDay();
  assert.equal(nextOccurrence({ type: 'daily', time: '09:00' }, today), new Date(2026, 11, 10, 9).getTime());
  assert.equal(nextOccurrence({ type: 'daily', time: '08:00' }, today), new Date(2026, 11, 11, 8).getTime());
  assert.equal(nextOccurrence({ type: 'weekly', day, time: '09:00' }, today), new Date(2026, 11, 10, 9).getTime());
  assert.equal(nextOccurrence({ type: 'weekly', day, time: '07:00' }, today), new Date(2026, 11, 17, 7).getTime());
  assert.equal(nextOccurrence({ type: 'weekly', day: (day + 3) % 7, time: '07:00' }, today), new Date(2026, 11, 13, 7).getTime());
});

test('runs a one-time task once and keeps interval phase after downtime', () => {
  const now = 400_000;
  assert.equal(nextOccurrence({ type: 'once', at: now + 1 }, now), now + 1);
  assert.equal(nextOccurrence({ type: 'once', at: now }, now), null);
  const interval = { type: 'interval', minutes: 2 };
  assert.equal(nextOccurrence(interval, now), 520_000);
  assert.equal(nextOccurrence(interval, now, 100_000), 460_000);
});
