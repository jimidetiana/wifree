import { InputError } from '@wifree/shared/validation.js';

const minute = 60_000;

export function normalizeTiming(timing) {
  const type = timing?.type;
  if (type === 'once') {
    const at = timing.at;
    if (!Number.isSafeInteger(at) || at <= 0 || at > 8.64e15) {
      throw new InputError('请选择有效的运行日期和时间。');
    }
    return { type, at };
  }
  if (type === 'interval') {
    const minutes = timing.minutes;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
      throw new InputError('间隔应为 1 到 10080 分钟。');
    }
    return { type, minutes };
  }
  if (type === 'daily' || type === 'weekly') {
    const time = timing.time;
    if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      throw new InputError('请选择有效的运行时间。');
    }
    if (type === 'daily') return { type, time };
    const day = timing.day;
    if (!Number.isInteger(day) || day < 0 || day > 6) throw new InputError('请选择星期几运行。');
    return { type, time, day };
  }
  throw new InputError('请选择计划频率。');
}

export function nextOccurrence(timing, now, previous) {
  if (timing.type === 'once') return timing.at > now ? timing.at : null;
  if (timing.type === 'interval') {
    const duration = timing.minutes * minute;
    if (previous == null) return now + duration;
    return previous + (Math.floor((now - previous) / duration) + 1) * duration;
  }
  const candidate = new Date(now);
  const [hours, minutes] = timing.time.split(':').map(Number);
  const weekly = timing.type === 'weekly';
  const days = weekly ? (timing.day - candidate.getDay() + 7) % 7 : 0;
  if (days) candidate.setDate(candidate.getDate() + days);
  candidate.setHours(hours, minutes, 0, 0);
  if (candidate.getTime() <= now) {
    candidate.setDate(candidate.getDate() + (weekly ? 7 : 1));
    candidate.setHours(hours, minutes, 0, 0);
  }
  return candidate.getTime();
}
