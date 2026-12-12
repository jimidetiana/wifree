function createExpiringEntries(sweepIntervalMs) {
  const entries = new Map();
  let sweepAt = -Infinity;
  return {
    get(key, time) {
      if (time >= sweepAt) {
        for (const [entryKey, entry] of entries) {
          if (entry.expiresAt <= time) entries.delete(entryKey);
        }
        sweepAt = time + sweepIntervalMs;
      }
      const entry = entries.get(key);
      if (entry && entry.expiresAt <= time) {
        entries.delete(key);
        return undefined;
      }
      return entry;
    },
    set: (key, entry) => entries.set(key, entry),
    delete: (key) => entries.delete(key),
  };
}

export function createRateLimiter({ limit, windowMs = 60_000, now = Date.now }) {
  const entries = createExpiringEntries(windowMs);
  return function take(key) {
    const time = now();
    const entry = entries.get(key, time);
    if (!entry) {
      entries.set(key, { count: 1, expiresAt: time + windowMs });
      return 0;
    }
    if (entry.count >= limit) return Math.ceil((entry.expiresAt - time) / 1000);
    entry.count += 1;
    return 0;
  };
}

export function createAuthBan({ threshold, windowMs, banMs, now = Date.now }) {
  const entries = createExpiringEntries(Math.min(windowMs, banMs, 60_000));
  return {
    isBanned(key) {
      return entries.get(key, now())?.banned === true;
    },
    recordFailure(key) {
      const time = now();
      const entry = entries.get(key, time);
      if (entry?.banned) return true;
      const failures = entry?.failures.filter((at) => at > time - windowMs) ?? [];
      failures.push(time);
      if (failures.length >= threshold) {
        entries.set(key, { banned: true, expiresAt: time + banMs });
        return true;
      }
      entries.set(key, { failures, expiresAt: time + windowMs });
      return false;
    },
    recordSuccess(key) {
      if (!entries.get(key, now())?.banned) entries.delete(key);
    },
  };
}
