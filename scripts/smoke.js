'use strict';

/**
 * Füstteszt a futó kiegészítő ellen (HTTP, nem kell hozzá fiók).
 *
 *   node scripts/smoke.js
 *   node scripts/smoke.js --base http://127.0.0.1:17020 --json
 *   node scripts/smoke.js --no-diag          # ha nincs Docker/git a gépen
 *
 * Kilépési kódok (a CI és a két gép összehasonlítása ezt használja):
 *   0  minden rendben
 *   2  DEGRADED – forrás-oldali hiány (SOURCE_EMPTY) vagy harmadik féltől függő
 *      forrás esett vissza; nem regresszió, de figyelni kell
 *   3  UNKNOWN  – a hiba oka nem állapítható meg (nincs diagnosztika)
 *   1  REGRESSION – a saját láncunk hibája
 *
 * Miért nincs egyszerű „30 mp múlva újrapróbálom”: a szerveroldali negatív
 * cache 5 perc (VOD_EMPTY_CACHE_TTL_MS), ezért egy 30 másodperces ismétlés
 * ugyanazt a választ méri. A döntést ezért a cache nélkül futó
 * scripts/diag-episode.js hozza.
 *
 * A NetMozi-epizódoknál a várt darabszám a 2026-12-10-i alapállapot
 * (1.3.14, image sha256:278e92b3...).
 */

const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/* ------------------------------------------------------------------ */
/* Argumentumok                                                        */
/* ------------------------------------------------------------------ */

const argv = process.argv.slice(2);
function arg(name, fallback = '') {
  const i = argv.indexOf('--' + name);
  if (i === -1) return fallback;
  const next = argv[i + 1];
  return next && !next.startsWith('--') ? next : 'true';
}

const BASE = (arg('base', process.env.SMOKE_BASE || 'http://127.0.0.1:17020')).replace(/\/+$/, '');
const CONTAINER = arg('container', 'online-magyar');
const TIMEOUT = parseInt(arg('timeout', '120000'), 10);
const USE_DIAG = !argv.includes('--no-diag');
const JSON_OUT = argv.includes('--json');
const RETRY_WAIT_MS = parseInt(arg('retry-wait', '20000'), 10);

/* ------------------------------------------------------------------ */
/* Tesztesetek                                                         */
/* ------------------------------------------------------------------ */

// core: csak a NetMozi-lánctól függ; aggregate: több külső oldaltól is.
const CASES = [
  { label: 'Pluribus S1E1', type: 'series', id: 'netmozi:series:42864:1:1', min: 2, core: true },
  { label: 'Pluribus S1E4', type: 'series', id: 'netmozi:series:42864:1:4', min: 2, core: true },
  { label: 'Shrek (film)', type: 'movie', id: 'tt0126029', min: 8, core: false },
  { label: 'Crystal Lake S1E8', type: 'series', id: 'netmozi:series:47167:1:8', min: 5, core: false },
  { label: 'Élő TV (M1)', type: 'tv', id: 'mediaklikk-live-m1', min: 1, core: false, live: true }
];

// Ismert, forrás-oldali hiány: az epizód adatlapon szerepel, de a NetMozi
// oldalán nincs hozzá lejátszólink („Nincs elérhető megtekintő link.”).
const KNOWN_SOURCE_EMPTY = new Set(['netmozi:series:42864:1:3']);

// --only <id>[,<id>] : ad-hoc eset(ek) a beépített lista helyett (pl. egy
// konkrét epizód ellenőrzése). A típus az azonosítóból derül ki.
const ONLY = String(arg('only', '')).split(',').map((s) => s.trim()).filter((s) => s && s !== 'true');
const MIN_OVERRIDE = parseInt(arg('min', '0'), 10) || 0;
if (ONLY.length > 0) {
  CASES.length = 0;
  for (const id of ONLY) {
    const type = id.includes(':series:') ? 'series'
      : id.includes(':movie:') ? 'movie'
        : /^tt\d+/.test(id) ? 'series' : 'tv';
    CASES.push({ label: id, type, id, min: MIN_OVERRIDE || 1, core: true });
  }
}

/* ------------------------------------------------------------------ */
/* Segédek                                                             */
/* ------------------------------------------------------------------ */

async function httpGet(url, { expectJson = false } = {}) {
  const started = Date.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
  const text = await res.text();
  const ms = Date.now() - started;
  if (expectJson) {
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, contentType: res.headers.get('content-type') || '', json, text, ms };
  }
  return { status: res.status, contentType: res.headers.get('content-type') || '', text, ms };
}

/**
 * A stream-szerkezet ellenőrzése.
 *
 * A Stremio/Nuvio csak a `url`-t (vagy `externalUrl`-t), a `name`-et és a
 * `title`/`description`-t várja; a `height` és az `isHls` a kiegészítő saját
 * mezője, amit nem minden forrás ad meg (pl. élő TV, Filmvilág2). Ezért ezek
 * csak akkor hiba, ha jelen vannak, de rossz típusúak.
 *
 * Az `externalUrl`-es „kártya” streamek (pl. „a linkek most nem oldhatók fel”)
 * nem playable streamek: nem szerkezeti hibák, de nem is számítanak bele a
 * várt darabszámba.
 */
function validateStreams(streams) {
  const problems = [];
  const seen = new Set();
  let playable = 0;
  if (!Array.isArray(streams)) return { problems: ['a streams nem tömb'], playable: 0 };
  streams.forEach((s, i) => {
    const tag = `stream[${i}]`;
    if (!s || typeof s !== 'object') { problems.push(`${tag}: nem objektum`); return; }
    if (!s.url && s.externalUrl) return; // információs kártya
    if (!s.url || !/^https?:\/\//i.test(String(s.url))) { problems.push(`${tag}: érvénytelen url`); return; }
    if (!s.name || typeof s.name !== 'string') problems.push(`${tag}: hiányzó name`);
    if (!(s.title || s.description)) problems.push(`${tag}: hiányzó title/description`);
    if (s.height !== undefined && !Number.isFinite(s.height)) problems.push(`${tag}: height nem szám`);
    if (s.isHls !== undefined && typeof s.isHls !== 'boolean') problems.push(`${tag}: isHls nem logikai`);
    if (seen.has(s.url)) problems.push(`${tag}: duplikált url`);
    seen.add(s.url);
    playable += 1;
  });
  return { problems, playable };
}

async function checkRelay(url) {
  const master = await httpGet(url);
  if (master.status !== 200) return { ok: false, detail: `HTTP ${master.status}` };
  if (!/^\s*#EXTM3U/.test(master.text)) return { ok: false, detail: 'a válasz nem #EXTM3U' };
  const variant = (master.text.split(/\r?\n/) || []).find((line) => line && !line.startsWith('#'));
  if (!variant) return { ok: false, detail: 'nincs variant sor' };
  const variantUrl = new URL(variant, url).toString();
  const media = await httpGet(variantUrl);
  if (media.status !== 200) return { ok: false, detail: `variant HTTP ${media.status}` };
  if (!/^\s*#EXTM3U/.test(media.text)) return { ok: false, detail: 'a variant nem #EXTM3U' };
  const segments = media.text.split(/\r?\n/).filter((line) => line && !line.startsWith('#')).length;
  if (segments === 0) return { ok: false, detail: 'nincs szegmens a variantban' };
  return { ok: true, detail: `master OK, variant ${segments} szegmens`, segments };
}

/** A diagnosztika futtatása: előbb a konténerben, aztán helyben. */
function runDiag(id) {
  if (!USE_DIAG) return { available: false, reason: '--no-diag' };
  const attempts = [];
  if (CONTAINER) {
    try {
      const out = execFileSync('docker', ['exec', CONTAINER, 'node', 'scripts/diag-episode.js', id, '--json'], {
        encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe']
      });
      const json = JSON.parse(out.slice(out.indexOf('{')));
      return { available: true, via: `docker exec ${CONTAINER}`, result: json };
    } catch (err) {
      attempts.push(`docker exec: ${String(err.message || err).split('\n')[0]}`);
    }
  }
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'diag-episode.js'), id, '--json'], {
      encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT
    });
    const json = JSON.parse(out.slice(out.indexOf('{')));
    return { available: true, via: 'helyi node', result: json };
  } catch (err) {
    attempts.push(`helyi node: ${String(err.message || err).split('\n')[0]}`);
  }
  return { available: false, reason: attempts.join(' | ') };
}

async function fetchStreams(testCase) {
  const url = `${BASE}/stream/${testCase.type}/${testCase.id}.json`;
  const res = await httpGet(url, { expectJson: true });
  if (!res.json || !Array.isArray(res.json.streams)) {
    return { ok: false, error: `HTTP ${res.status}, érvénytelen JSON`, streams: [], ms: res.ms };
  }
  return { ok: true, streams: res.json.streams, ms: res.ms, status: res.status };
}

/* ------------------------------------------------------------------ */
/* Futtatás                                                            */
/* ------------------------------------------------------------------ */

async function main() {
  const report = { base: BASE, version: null, expectedVersion: pkg.version, cases: [], relay: null, startedAt: new Date().toISOString() };
  const failures = [];   // REGRESSION
  const degraded = [];   // DEGRADED / SOURCE_EMPTY
  const unknown = [];    // UNKNOWN

  // 1. Manifest
  try {
    const man = await httpGet(`${BASE}/manifest.json`, { expectJson: true });
    if (!man.json) throw new Error(`HTTP ${man.status}, érvénytelen JSON`);
    report.version = man.json.version || null;
    report.manifestId = man.json.id || null;
    if (man.json.version !== pkg.version) {
      failures.push(`manifest verzió: futó=${man.json.version}, repó=${pkg.version}`);
    }
    if (!man.json.resources || !Array.isArray(man.json.resources)) {
      failures.push('manifest: hiányzó resources');
    }
  } catch (err) {
    failures.push(`manifest nem érhető el (${BASE}): ${err.message}`);
    return finish(report, failures, degraded, unknown);
  }

  // 2. Streamek
  for (const testCase of CASES) {
    const entry = { label: testCase.label, id: testCase.id, min: testCase.min, count: null, ok: false, ms: null, verdict: null };
    let attempt = await fetchStreams(testCase);
    entry.ms = attempt.ms;

    // Harmadik féltől függő forrásnál egyszer újrapróbáljuk (a NetMozi-nál nem:
    // ott a 5 perces negatív cache miatt félrevezető lenne).
    if (attempt.ok && attempt.streams.length < testCase.min && !testCase.core) {
      await new Promise((r) => setTimeout(r, RETRY_WAIT_MS));
      const retry = await fetchStreams(testCase);
      if (retry.ok && retry.streams.length > attempt.streams.length) {
        entry.retried = true;
        attempt = retry;
      }
    }

    if (!attempt.ok) {
      entry.error = attempt.error;
      failures.push(`${testCase.label}: ${attempt.error}`);
      report.cases.push(entry);
      continue;
    }

    entry.count = attempt.streams.length;
    const { problems, playable } = validateStreams(attempt.streams);
    entry.playable = playable;
    if (problems.length) {
      entry.problems = problems;
      entry.verdict = 'schema';
      failures.push(`${testCase.label}: hibás stream-szerkezet (${problems.slice(0, 2).join('; ')})`);
      report.cases.push(entry);
      continue;
    }

    if (playable >= testCase.min) {
      entry.ok = true;
      entry.verdict = 'ok';
      report.cases.push(entry);
      continue;
    }

    // Kevesebb stream, mint a várt: diagnosztika dönt a jellegről.
    const diag = runDiag(testCase.id);
    entry.diag = diag.available ? { via: diag.via, verdict: diag.result.verdict, reason: diag.result.reason || '' } : { error: diag.reason };

    if (KNOWN_SOURCE_EMPTY.has(testCase.id)) {
      entry.verdict = 'source_empty_known';
      degraded.push(`${testCase.label}: ismert forrás-oldali hiány (${entry.playable} stream)`);
    } else if (diag.available && diag.result.verdict === 'source_empty') {
      entry.verdict = 'source_empty';
      degraded.push(`${testCase.label}: forrás-oldali hiány – ${diag.result.reason || 'nincs link'}`);
    } else if (diag.available && (diag.result.verdict === 'blocked' || diag.result.verdict === 'hoster_unresolved')) {
      entry.verdict = diag.result.verdict;
      failures.push(`${testCase.label}: a feloldási lánc elakadt (${diag.result.verdict})`);
    } else if (diag.available && diag.result.verdict === 'resolved') {
      // A scraper közvetlenül talál streamet, a HTTP-végpont mégsem adja:
      // ez a saját rétegünk hibája (cache, szerializálás, relay).
      entry.verdict = 'http_mismatch';
      failures.push(`${testCase.label}: a scraper ad streamet, a HTTP-végpont nem (cache/szerializálás?)`);
    } else if (!testCase.core && entry.playable > 0) {
      entry.verdict = 'degraded';
      degraded.push(`${testCase.label}: ${entry.playable} stream a várt ${testCase.min} helyett (külső forrás)`);
    } else {
      entry.verdict = 'unknown';
      unknown.push(`${testCase.label}: ${entry.playable} stream, az ok nem állapítható meg${diag.available ? '' : ' (nincs diagnosztika)'}`);
    }
    report.cases.push(entry);
  }

  // 3. Relay (a lejátszási út tényleges ellenőrzése)
  const netmoziCase = report.cases.find((c) => c.ok && c.id.startsWith('netmozi:'));
  if (netmoziCase) {
    const streams = await fetchStreams(CASES.find((c) => c.id === netmoziCase.id));
    const hls = (streams.streams || []).find((s) => s.isHls && s.url);
    if (!hls) {
      failures.push('relay: nincs HLS stream a NetMozi-esetben');
    } else {
      try {
        const relay = await checkRelay(hls.url);
        report.relay = relay;
        if (!relay.ok) failures.push(`relay: ${relay.detail}`);
      } catch (err) {
        report.relay = { ok: false, detail: err.message };
        failures.push(`relay: ${err.message}`);
      }
    }
  }

  return finish(report, failures, degraded, unknown);
}

function finish(report, failures, degraded, unknown) {
  report.failures = failures;
  report.degraded = degraded;
  report.unknown = unknown;
  const code = failures.length > 0 ? 1 : (unknown.length > 0 ? 3 : (degraded.length > 0 ? 2 : 0));
  report.exitCode = code;

  if (JSON_OUT) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(code);
  }

  console.log(`\nOnline Magyar füstteszt – ${BASE}`);
  console.log(`  futó verzió: ${report.version || '?'} (elvárt: ${report.expectedVersion})`);
  for (const c of report.cases) {
    const mark = c.ok ? 'OK  ' : (c.verdict === 'source_empty' || c.verdict === 'source_empty_known' ? 'SRC ' : 'FAIL');
    console.log(`  ${mark} ${String(c.label).padEnd(20)} ${String(c.playable ?? c.count ?? '-').padStart(3)} stream` +
      ` (min ${c.min}) ${c.ms ? c.ms + ' ms' : ''}${c.retried ? ' [újrapróbálva]' : ''}${c.verdict ? ' → ' + c.verdict : ''}`);
    if (c.diag && c.diag.reason) console.log(`       ok: ${c.diag.reason}`);
    if (c.diag && c.diag.verdict) console.log(`       diag: ${c.diag.verdict} (${c.diag.via})`);
  }
  if (report.relay) console.log(`  relay: ${report.relay.ok ? 'OK' : 'FAIL'} – ${report.relay.detail}`);

  for (const m of failures) console.error(`  HIBA: ${m}`);
  for (const m of degraded) console.warn(`  FIGYELEM: ${m}`);
  for (const m of unknown) console.warn(`  ISMERETLEN: ${m}`);

  console.log(`\nEREDMÉNY: ${['OK', 'REGRESSION', 'DEGRADED', 'UNKNOWN'][code === 0 ? 0 : code === 1 ? 1 : code === 2 ? 2 : 3]}` +
    ` (exit ${code})`);
  process.exit(code);
}

main().catch((err) => {
  console.error('Váratlan hiba:', err && err.stack ? err.stack : err);
  process.exit(1);
});
