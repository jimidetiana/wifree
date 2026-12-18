import assert from 'node:assert/strict';
import { test } from 'node:test';
import { haversineKm, normalizeSpacetime, publicLocation, timeOverlap } from '@wifree/shared/spacetime.js';
import { InputError } from '@wifree/shared/validation.js';
import { spacetimeForm, spacetimeFromForm } from '../personal-agent/client/modules/core/spacetime.js';

const window = { startsAt: Date.UTC(2028, 0, 1, 1), endsAt: Date.UTC(2028, 0, 1, 3), timezone: 'Asia/Shanghai' };
const physical = { mode: 'onsite', latitude: 30.274741, longitude: 120.147823 };
const required = { required: true };

test('normalizes time and location, with no coordinates required for online publications', () => {
  assert.equal(normalizeSpacetime(undefined), null);
  assert.equal(normalizeSpacetime(null, { required: false }), null);
  const online = normalizeSpacetime({ ...window, timezone: ' Asia/Shanghai ', location: { mode: 'online' } }, required);
  assert.deepEqual(online, {
    ...window, flexibilityMinutes: 0,
    location: { mode: 'online', latitude: null, longitude: null, precisionMeters: 500, regionCode: '', label: '', radiusKm: 5 },
  });
  const onsite = normalizeSpacetime({
    ...window, flexibilityMinutes: 10_080,
    location: { ...physical, regionCode: ' 330106 ', label: ' 文三路一带 ', precisionMeters: 50_000, radiusKm: 500 },
  }, required);
  assert.deepEqual(onsite.location, { ...physical, regionCode: '330106', label: '文三路一带', precisionMeters: 50_000, radiusKm: 500 });
  assert.equal(onsite.flexibilityMinutes, 10_080);
  assert.equal(normalizeSpacetime({ ...window, startsAt: 0, endsAt: 1, location: physical }, required).startsAt, 0);
  const partial = normalizeSpacetime({ startsAt: window.startsAt, location: { mode: 'delivery', label: '稍后确认' } });
  assert.equal(partial.startsAt, window.startsAt);
  assert.equal(partial.endsAt, null);
  assert.equal(partial.location.latitude, null);
  assert.equal(partial.location.label, '稍后确认');
});

test('rejects incomplete publications and invalid time or location values', () => {
  for (const value of [null, undefined, {}, { ...window }, { ...window, location: {} }]) {
    assert.throws(() => normalizeSpacetime(value, required), { status: 400, message: /补全具体时间和地点/ });
  }
  const base = { ...window, location: physical };
  for (const [patch, message] of [
    [{ startsAt: null }, /开始时间/],
    [{ endsAt: window.startsAt }, /结束时间必须晚于/],
    [{ endsAt: window.startsAt - 1 }, /结束时间必须晚于/],
    [{ startsAt: String(window.startsAt) }, /Unix 毫秒整数/],
    [{ endsAt: window.endsAt + 0.5 }, /Unix 毫秒整数/],
    [{ endsAt: 8_640_000_000_000_001 }, /Unix 毫秒整数/],
    [{ timezone: 'Asia/Invalid' }, /IANA 时区/],
    [{ timezone: '+08:00' }, /IANA 时区/],
    [{ flexibilityMinutes: -1 }, /灵活度/],
    [{ flexibilityMinutes: 10_081 }, /灵活度/],
    [{ location: { mode: 'onsite', regionCode: '330106' } }, /必须填写经纬度/],
    [{ location: { mode: 'delivery', latitude: 30 } }, /必须填写经纬度/],
    [{ location: { ...physical, latitude: 90.0001 } }, /纬度/],
    [{ location: { ...physical, longitude: -180.0001 } }, /经度/],
    [{ location: { ...physical, longitude: '120' } }, /经度/],
    [{ location: { ...physical, precisionMeters: 0 } }, /披露精度/],
    [{ location: { ...physical, precisionMeters: 50_001 } }, /披露精度/],
    [{ location: { ...physical, regionCode: '3301A' } }, /区域编码/],
    [{ location: { ...physical, label: '地'.repeat(81) } }, /地点名称/],
    [{ location: { ...physical, radiusKm: 0.01 } }, /可达半径/],
    [{ location: { ...physical, mode: 'pickup' } }, /现场、线上或配送/],
  ]) {
    assert.throws(() => normalizeSpacetime({ ...base, ...patch }, required), { name: 'Error', status: 400, message });
  }
  assert.throws(() => normalizeSpacetime({ location: { latitude: Infinity } }), InputError);
});

test('extends both time windows by their flexibility and matches inclusive boundaries', () => {
  const minute = 60_000;
  const first = { ...window, flexibilityMinutes: 10 };
  const second = { startsAt: first.endsAt + 15 * minute, endsAt: first.endsAt + 20 * minute, flexibilityMinutes: 5 };
  assert.equal(timeOverlap(first, second), true);
  assert.equal(timeOverlap(second, first), true);
  assert.equal(timeOverlap(window, second), false);
  assert.equal(timeOverlap(first, { ...second, startsAt: second.startsAt + 1 }), false);
  assert.equal(timeOverlap(first, { startsAt: first.endsAt + 10 * minute }), true);
  assert.equal(timeOverlap(first, { endsAt: first.startsAt - 10 * minute - 1 }), false);
});

test('computes geodesic distances, including across the antimeridian', () => {
  assert.equal(haversineKm(0, 0, 0, 0), 0);
  assert.ok(Math.abs(haversineKm(0, 0, 0, 1) - 111.195) < 0.001);
  assert.ok(Math.abs(haversineKm(0, 179.5, 0, -179.5) - 111.195) < 0.001);
  assert.ok(Math.abs(haversineKm(0, 0, 0, 180) - 20_015.114) < 0.001);
});

test('returns a shared grid center without exposing original coordinates or allowing precision finer than 500 meters', () => {
  const source = { ...physical, precisionMeters: 1, regionCode: '330106', label: '文三路一带', radiusKm: 3, extra: 'private' };
  const point = publicLocation(source);
  assert.notEqual(point.latitude, source.latitude);
  assert.notEqual(point.longitude, source.longitude);
  assert.equal(point.precisionMeters, 500);
  assert.equal(point.label, source.label);
  assert.equal(point.regionCode, source.regionCode);
  assert.equal(point.radiusKm, source.radiusKm);
  assert.equal(point.mode, source.mode);
  assert.equal(point.extra, undefined);
  assert.deepEqual(point, publicLocation({ ...source, precisionMeters: 500 }));
  assert.deepEqual(point, publicLocation({ ...source, latitude: source.latitude + 0.000001, longitude: source.longitude + 0.000001 }));
  const next = publicLocation({ ...source, latitude: point.latitude + 0.0045 });
  const gridSpacing = haversineKm(point.latitude, 0, next.latitude, 0);
  assert.ok(gridSpacing >= 0.5 && gridSpacing < 0.501);
  assert.equal(publicLocation({ ...source, precisionMeters: 5000 }).precisionMeters, 5000);
  const pole = publicLocation({ ...source, latitude: 90, longitude: 180 });
  assert.ok(pole.latitude < 90 && pole.longitude < 180);
  const online = publicLocation({ mode: 'online' });
  assert.equal(online.latitude, null);
  assert.equal(online.longitude, null);
});

test('round-trips wall times in the chosen timezone and handles ambiguous or missing DST times', () => {
  assert.equal(spacetimeFromForm(spacetimeForm()), null);
  const china = normalizeSpacetime({ ...window, location: physical }, required);
  const chinaForm = spacetimeForm(china);
  assert.equal(chinaForm.startsAt, '2028-01-01T09:00');
  assert.deepEqual(spacetimeFromForm(chinaForm), china);

  const newYork = {
    ...china, timezone: 'America/New_York', startsAt: Date.parse('2026-11-01T01:30:40.123-05:00'),
    endsAt: Date.parse('2026-11-01T02:30:00-05:00'),
  };
  const form = spacetimeForm(newYork);
  assert.equal(form.startsAt, '2026-11-01T01:30:40.123');
  assert.deepEqual(spacetimeFromForm(form, newYork), newYork);
  assert.equal(spacetimeFromForm(form).startsAt, Date.parse('2026-11-01T01:30:40.123-04:00'));
  assert.throws(() => spacetimeFromForm({ ...form, startsAt: '2026-03-08T02:30' }), /时区不存在这一时刻/);
});
