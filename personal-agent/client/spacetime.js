const localTimezone = new Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
const dayMs = 86_400_000;

function zonedFormat(timeZone) {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
    });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new Error('请选择有效的 IANA 时区，例如 Asia/Shanghai。');
  }
}

function wallTime(instant, format) {
  const parts = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, value]));
  return parts.year.padStart(4, '0') + '-' + parts.month + '-' + parts.day + 'T'
    + parts.hour + ':' + parts.minute + ':' + parts.second + '.' + parts.fractionalSecond;
}

function localValue(instant, timezone) {
  if (instant == null) return '';
  return wallTime(instant, zonedFormat(timezone)).replace(/:00\.000$|\.000$|(\.\d*?[1-9])0+$/, '$1');
}

function parseLocalValue(value, timezone, previous) {
  if (!value) return null;
  const nominal = Date.parse(value + 'Z');
  if (!Number.isFinite(nominal)) throw new Error('请选择有效的开始和结束时间。');
  const expected = new Date(nominal).toISOString().slice(0, -1);
  const format = zonedFormat(timezone);
  if (previous != null && wallTime(previous, format) === expected) return previous;
  const candidates = [nominal - dayMs, nominal, nominal + dayMs]
    .map((sample) => nominal + (sample - Date.parse(wallTime(sample, format) + 'Z')))
    .filter((instant) => Number.isFinite(instant) && wallTime(instant, format) === expected);
  if (!candidates.length) throw new Error('所选时区不存在这一时刻，请检查日期和时间（可能遇到夏令时切换）。');
  return Math.min(...candidates);
}

export function spacetimeForm(spacetime) {
  const timezone = spacetime?.timezone ?? localTimezone;
  const location = spacetime?.location;
  return {
    startsAt: localValue(spacetime?.startsAt, timezone),
    endsAt: localValue(spacetime?.endsAt, timezone),
    timezone,
    flexibilityMinutes: String(spacetime?.flexibilityMinutes ?? ''),
    mode: location?.mode ?? '',
    latitude: String(location?.latitude ?? ''),
    longitude: String(location?.longitude ?? ''),
    precisionMeters: String(location?.precisionMeters ?? ''),
    regionCode: location?.regionCode ?? '',
    label: location?.label ?? '',
    radiusKm: String(location?.radiusKm ?? ''),
  };
}

function optionalNumber(value) {
  return value === '' ? null : Number(value);
}

export function spacetimeFromForm({ timezone: inputTimezone, ...fields }, previous) {
  const timezone = inputTimezone.trim() || localTimezone;
  if (timezone === localTimezone && !Object.values(fields).some(Boolean)) return null;
  const original = timezone === previous?.timezone ? previous : null;
  return {
    startsAt: parseLocalValue(fields.startsAt, timezone, original?.startsAt),
    endsAt: parseLocalValue(fields.endsAt, timezone, original?.endsAt),
    timezone,
    flexibilityMinutes: optionalNumber(fields.flexibilityMinutes),
    location: {
      mode: fields.mode || null,
      latitude: optionalNumber(fields.latitude),
      longitude: optionalNumber(fields.longitude),
      precisionMeters: optionalNumber(fields.precisionMeters),
      regionCode: fields.regionCode,
      label: fields.label,
      radiusKm: optionalNumber(fields.radiusKm),
    },
  };
}
