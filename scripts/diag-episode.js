'use strict';

/**
 * Epizód-diagnosztika: megmutatja, hol áll meg a NetMozi feloldási lánc.
 *
 *   node scripts/diag-episode.js netmozi:series:42864:1:3
 *   node scripts/diag-episode.js netmozi:series:42864:1:3:Pluribus --json
 *
 * A cél a smoke-teszttel együtt: egy üres streamlista ne fedjen el regressziót.
 * A szkript ezért nem a HTTP-végpontot hívja (az 5 perces negatív cache-t is
 * látná), hanem közvetlenül a scraper-láncot, cache nélkül.
 *
 * Kimenet (VERDICT, a smoke ezt használja):
 *   resolved            – van legalább egy stream
 *   source_empty        – a forrás nem ad linket (pl. az epizódhoz nincs feltöltés)
 *   blocked             – a forrás guard-/kihívás-oldalt ad (login v. token gond)
 *   hoster_unresolved   – linkek vannak, de a hoster-oldal nem oldható fel
 *                         (pl. csak JS-ből épülő SPA)
 *   unknown_stop        – az oldalak megvannak, de nincs felismerhető jelölt
 */

const path = require('path');
const fs = require('fs');

// Helyi futtatásnál a .env-ből jön a NetMozi fiók (a konténerben env változó).
(function loadDotEnv() {
  const file = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!m) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const { NETMOZI_BASE, MINDJART_BASE } = require('../src/netmozi_origins');
const nm = require('../src/scrapers/netmozi');
const { resolveAnyEmbed, getLearnedVoeMirrors, voeMirrorStore } = require('../src/utils/hosters');
const {
  classifyEmbedHtml,
  extractVoePayload,
  findRedirectTarget,
  findIframeSrc,
  findMediaUrl
} = require('../src/utils/embed_probe');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

function parseId(raw) {
  const id = String(raw || '').trim();
  // netmozi:series:<mid>[:<s>:<e>[:<title>]]  vagy  netmozi:movie:<mid>
  const m = id.match(/^netmozi:(series|movie):(\d+)(?::(\d+):(\d+))?(?::(.+))?$/i);
  if (!m) return null;
  const [, kind, mid, season, episode, title] = m;
  return {
    id,
    kind: kind.toLowerCase(),
    mid,
    season: season ? parseInt(season, 10) : null,
    episode: episode ? parseInt(episode, 10) : null,
    title: title ? decodeURIComponent(title) : ''
  };
}

function attr(tag, name) {
  const m = new RegExp(name + '="([^"]*)"').exec(tag || '');
  return m ? m[1] : '';
}

function isGuardPage(body) {
  return /Nyisd meg újra az adatlapot/i.test(String(body || ''));
}

async function run(idArg) {
  const parsed = parseId(idArg);
  if (!parsed) {
    return { id: idArg, verdict: 'invalid_id', stages: [], streams: [] };
  }

  const stages = [];
  const record = (name, ok, detail) => stages.push({ name, ok, detail });
  const isSeries = parsed.kind === 'series' && parsed.season && parsed.episode;

  // 1. Belépés
  let jar;
  try {
    jar = await nm.ensureNetMoziLogin();
    const status = nm.getNetMoziStatus ? nm.getNetMoziStatus() : null;
    record('login', true, status ? `${status.source || '?'} / ${status.user || '?'}` : 'ok');
  } catch (err) {
    record('login', false, err.message);
    return { id: parsed.id, verdict: 'blocked', stages, streams: [] };
  }

  const b64 = Buffer.from(String(parsed.mid)).toString('base64');

  // 2. Adatlap / a loadLinks tokenjei
  let detailUrl;
  let tag = '';
  try {
    detailUrl = isSeries
      ? `${NETMOZI_BASE}/sorozatok/${parsed.mid}/x/s${parsed.season}/e${parsed.episode}`
      : `${NETMOZI_BASE}/adatlap/${parsed.mid}`;
    const detail = await nm.netmoziFetchWithRedirects(detailUrl, { referer: `${NETMOZI_BASE}/` }, jar);
    const body = detail.body || '';
    tag = (body.match(/<div[^>]*data-link-loader[^>]*>/i) || [])[0] || '';
    record('detail', body.length > 0, `${body.length} bájt, loader: ${tag ? 'van' : 'nincs'}`);
    if (!tag) {
      const verdict = isGuardPage(body) ? 'blocked' : 'unknown_stop';
      return { id: parsed.id, verdict, stages, streams: [] };
    }
  } catch (err) {
    record('detail', false, err.message);
    return { id: parsed.id, verdict: 'blocked', stages, streams: [] };
  }

  // 3. loadLinks -> mindjart link
  let mindjartUrl = '';
  try {
    const form = new URLSearchParams();
    for (const key of ['season', 'episode', 'token']) {
      const value = attr(tag, 'data-' + key);
      if (value) form.set(key, value);
    }
    if (isSeries && !form.has('season')) form.set('season', String(parsed.season));
    if (isSeries && !form.has('episode')) form.set('episode', String(parsed.episode));
    const movieId = attr(tag, 'data-movie-id') || parsed.mid;
    const csrf = attr(tag, 'data-csrf');
    const res = await nm.netmoziTlsRequest(`${NETMOZI_BASE}/details/loadLinks/${movieId}${csrf}`, {
      method: 'POST',
      body: form.toString(),
      referer: detailUrl,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'User-Agent': UA
      }
    }, jar);
    let json = {};
    try { json = JSON.parse(res.body || '{}'); } catch { /* nem JSON */ }
    mindjartUrl = Array.from((json.html || '').matchAll(/href="([^"]+)"/g), (match) => match[1])
      .find((href) => href.startsWith(MINDJART_BASE + '/')) || '';
    if (mindjartUrl) mindjartUrl = mindjartUrl.replace(/&amp;/g, '&');
    if (mindjartUrl) {
      record('loadLinks', true, 'mindjart link megvan');
    } else {
      // A NetMozi ilyenkor rövid HTML-t ad vissza a saját indoklásával
      // (pl. „Nincs elérhető megtekintő link. Link kérése”).
      const reason = String(json.html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
        .replace(/\s+/g, ' ').trim().slice(0, 160);
      record('loadLinks', false, reason || `nincs mindjart link (HTTP ${res.status})`);
      return { id: parsed.id, verdict: 'source_empty', reason, stages, streams: [] };
    }
  } catch (err) {
    record('loadLinks', false, err.message);
    return { id: parsed.id, verdict: 'source_empty', stages, streams: [] };
  }

  // 4. Mindjart oldal -> hoster-linkek (/links/open/<id>)
  let openLinks = [];
  let mindjartBody = '';
  try {
    const page = await nm.netmoziFetchWithRedirects(mindjartUrl, { referer: detailUrl }, jar);
    mindjartBody = page.body || '';
    openLinks = [...new Set(
      [...mindjartBody.matchAll(/href="([^"]*\/links\/open\/\d+[^"]*)"/gi)].map((m) => m[1].replace(/&amp;/g, '&'))
    )];
    record('mindjart', openLinks.length > 0, `${openLinks.length} hoster-link`);
    if (openLinks.length === 0) {
      return { id: parsed.id, verdict: 'source_empty', stages, streams: [] };
    }
  } catch (err) {
    record('mindjart', false, err.message);
    return { id: parsed.id, verdict: 'source_empty', stages, streams: [] };
  }

  // 5. Hoster-oldalankénti bontás
  const pages = [];
  let candidateCount = 0;
  const streams = [];
  const seen = new Set();

  for (const rel of openLinks) {
    const url = rel.startsWith('http') ? rel : (MINDJART_BASE + (rel.startsWith('/') ? rel : '/' + rel));
    let body = '';
    try {
      const res = await nm.netmoziFetchWithRedirects(url, { referer: mindjartUrl }, jar);
      body = res.body || '';
    } catch { /* üres marad */ }

    const title = ((body.match(/<title>([^<]*)<\/title>/i) || [])[1] || '').trim().slice(0, 60);
    const kind = body ? classifyEmbedHtml(body) : 'empty';
    const redirect = findRedirectTarget(body, url);
    const iframe = findIframeSrc(body, url);
    const payload = extractVoePayload(body);
    const media = findMediaUrl(body);
    const candidates = [redirect, iframe].filter(Boolean);
    // Ugyanaz a hoster-URL szkennelés, amit a resolveOpenHosterStreams is végez,
    // hogy a diagnosztika ne maradjon le egy beágyazott linkről.
    if (body) {
      for (const m of body.matchAll(/https?:\/\/[^"'\s<>]*?(?:vidmoly|streamruby|nuvorel|vidara|filemoon|byse|voe\.sx|luluvid|mixdrop|vtbe|vabiou)[^"'\s<>]*/gi)) {
        const url = m[0].replace(/&amp;/g, '&');
        // Statikus asset (logo, css, js) nem lejátszó-link.
        if (/\.(?:css|js|mjs|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf)$/i.test(url)) continue;
        if (!candidates.includes(url)) candidates.push(url);
      }
    }

    const pageInfo = {
      link: (rel.match(/open\/(\d+)/) || [])[1] || rel,
      title,
      bytes: body.length,
      guard: isGuardPage(body),
      kind,
      payload: Boolean(payload),
      media: Boolean(media),
      candidates,
      resolved: 0,
      streams: []
    };
    candidateCount += candidates.length;

    for (const candidate of candidates) {
      let resolved = [];
      try { resolved = await resolveAnyEmbed(candidate, 'NetMozi', '', null) || []; } catch { resolved = []; }
      pageInfo.resolved += resolved.length;
      for (const s of resolved) {
        if (!s || !s.url || seen.has(s.url)) continue;
        seen.add(s.url);
        streams.push(s);
        pageInfo.streams.push(`${s.height}p ${s.isHls ? 'HLS' : 'MP4'} ${s.hoster || ''}`.trim());
      }
    }
    pages.push(pageInfo);
  }

  let verdict;
  if (streams.length > 0) verdict = 'resolved';
  else if (pages.length > 0 && pages.every((p) => p.guard || p.bytes === 0)) verdict = 'blocked';
  else if (candidateCount > 0) verdict = 'hoster_unresolved';
  else verdict = 'unknown_stop';

  return { id: parsed.id, verdict, stages, pages, streams };
}

function printHuman(result) {
  console.log(`\n=== ${result.id} ===`);
  for (const s of result.stages || []) {
    console.log(`  ${s.ok ? 'OK  ' : 'FAIL'} ${s.name.padEnd(10)} ${s.detail || ''}`);
  }
  for (const p of result.pages || []) {
    console.log(`  #${String(p.link).padEnd(8)} "${p.title}" ${p.bytes} bájt, classify=${p.kind}` +
      `, payload=${p.payload ? 'igen' : 'nem'}, média=${p.media ? 'igen' : 'nem'}, jelölt=${p.candidates.length}`);
    for (const c of p.candidates) console.log(`      → ${c.slice(0, 90)}`);
    if (p.streams.length) console.log(`      resolved: ${p.streams.join(', ')}`);
  }
  console.log(`  streamek: ${(result.streams || []).length}`);
  const mirrors = result.mirrors || [];
  console.log(`  tanult VOE-tükrök: ${mirrors.length}${mirrors.length ? ' (' + mirrors.join(', ') + ')' : ''}`);
  console.log(`  tükör-fájl: ${result.mirrorFile || '?'}`);
  console.log(`VERDICT: ${result.verdict}`);
}

(async () => {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const idArg = args.find((a) => !a.startsWith('--'));
  if (!idArg) {
    console.error('Használat: node scripts/diag-episode.js <netmozi:series:ID:S:E[:cím]> [--json]');
    process.exit(2);
  }
  let result;
  try {
    result = await run(idArg);
  } catch (err) {
    result = { id: idArg, verdict: 'error', error: String(err && err.message), stages: [], streams: [] };
  }
  // A tanult VOE-tükrök állapota (perzisztencia ellenőrzéséhez).
  try {
    result.mirrors = getLearnedVoeMirrors();
    result.mirrorFile = voeMirrorStore.file();
  } catch { /* a diagnosztika nem kritikus */ }
  if (json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);  process.exit(result.verdict === 'resolved' ? 0 : (result.verdict === 'source_empty' ? 2 : 1));
})().catch((err) => {
  console.error('Váratlan hiba:', err && err.stack ? err.stack : err);
  process.exit(1);
});
