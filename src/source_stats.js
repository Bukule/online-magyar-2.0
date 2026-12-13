/**
 * Forrás-szintű telemetria + automatikus kikapcsolás.
 * Memóriában tartja az utolsó hívások eredményeit; nem ír fájlt, így
 * tárolóhelyet gyakorlatilag nem foglal (néhány KB forrásonként).
 */

const stats = new Map();
const MAX_RECENT = 40;
const MIN_CALLS = 30;
const MIN_ERROR_RATE = 0.5;
const MIN_ERRORS = 20;
const CANARY_EVERY = 20;

const EXEMPT = new Set(['mesefilm', 'videakid', 'sorozatoknet', 'mediaklikk', 'dmdamedia']);
const canaryCounter = new Map();

function getEntry(id) {
  if (!stats.has(id)) {
    stats.set(id, {
      id,
      calls: 0,
      okCalls: 0,
      errorCalls: 0,
      totalStreams: 0,
      totalMs: 0,
      maxMs: 0,
      lastError: '',
      lastAt: 0,
      recent: [],
      disabled: false
    });
  }
  return stats.get(id);
}

function record(id, { ms = 0, count = 0, error = '' } = {}) {
  const entry = getEntry(id);
  entry.calls += 1;
  entry.totalMs += ms;
  entry.maxMs = Math.max(entry.maxMs, ms);
  entry.lastAt = Date.now();
  if (count > 0) {
    entry.okCalls += 1;
    entry.totalStreams += count;
  }
  if (error) {
    entry.lastError = String(error).slice(0, 200);
    entry.errorCalls += 1;
  }
  entry.recent.push(count > 0 ? 1 : 0);
  if (entry.recent.length > MAX_RECENT) entry.recent.shift();

  // Csak a hibák/timeoutok alapján tiltunk le, a „nincs tartalom” (0 találat)
  // nem hiba: sok forrás csak bizonyos címeket tud.
  if (!EXEMPT.has(id) && entry.calls >= MIN_CALLS) {
    const errorRate = entry.errorCalls / entry.calls;
    if (errorRate >= MIN_ERROR_RATE && entry.errorCalls >= MIN_ERRORS) entry.disabled = true;
    else if (entry.disabled && errorRate < 0.2) entry.disabled = false;
  }
  if (entry.disabled && count > 0) entry.disabled = false;
  return entry;
}

function canaryAllow(id) {
  if (!stats.get(id)?.disabled) return false;
  const n = (canaryCounter.get(id) || 0) + 1;
  canaryCounter.set(id, n);
  return n % CANARY_EVERY === 0;
}

function shouldSkip(id) {
  const entry = stats.get(id);
  if (!entry || !entry.disabled) return false;
  return !canaryAllow(id);
}

function snapshot() {
  return [...stats.values()]
    .map(e => ({
      id: e.id,
      calls: e.calls,
      okCalls: e.okCalls,
      errorCalls: e.errorCalls,
      successRate: e.calls > 0 ? Number((e.okCalls / e.calls).toFixed(3)) : 0,
      errorRate: e.calls > 0 ? Number((e.errorCalls / e.calls).toFixed(3)) : 0,
      avgMs: e.calls > 0 ? Math.round(e.totalMs / e.calls) : 0,
      maxMs: e.maxMs,
      totalStreams: e.totalStreams,
      disabled: e.disabled,
      lastError: e.lastError,
      lastAt: e.lastAt
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

module.exports = { record, shouldSkip, snapshot };
