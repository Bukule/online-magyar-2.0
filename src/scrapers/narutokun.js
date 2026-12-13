/**
 * Naruto-Kun.Hu scraper (anime adatlap + online videók).
 * A videók Videa/Indavideo beágyazással érhetők el; a watch oldalhoz
 * bejelentkezés kell (NARUTO_KUN_USER / NARUTO_KUN_PASS).
 */

const { extractVideaStreams, isTitleMatch } = require('./videa');
const { extractIndavideoStreams } = require('./indavideo');
const { extractOkRuStreams } = require('./filmezek');
const { resolveGenericHoster } = require('../utils/generic_hoster');

const { AsyncLocalStorage } = require('node:async_hooks');
const { createBoundedMap } = require('../cache');
const narutoKunAuth = require('../narutokun_config');

const BASE = 'https://naruto-kun.hu';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

const CATALOG = BASE + '/infusions/nkwt_adatlap/adatlap.php?page=anime';
const SESSION_TTL_MS = 30 * 60 * 1000;
const LOGIN_RETRY_MS = 60 * 1000;
const sessionContext = new AsyncLocalStorage();
const sessions = createBoundedMap(500);

function createSession() {
  return { jar: new Map(), expiresAt: 0, retryAt: 0, pending: null };
}

function saveCookies(session, headers) {
  for (const raw of headers.getSetCookie()) {
    const pair = raw.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (value) session.jar.set(name, value);
    else session.jar.delete(name);
  }
}

async function readBody(res) {
  const buffer = await res.arrayBuffer();
  const charset = res.headers.get('content-type')?.match(/charset=([^;\s]+)/i)?.[1];
  try {
    return new TextDecoder(charset || 'iso-8859-2').decode(buffer);
  } catch (_) {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

async function request(url, options = {}, session = sessionContext.getStore()) {
  let target = new URL(url, BASE);
  const started = AbortSignal.timeout(12000);
  for (let hop = 0; hop < 5; hop += 1) {
    if (target.origin !== BASE) throw new Error('Váratlan Naruto-Kun átirányítás.');
    const headers = { 'user-agent': UA, referer: BASE + '/', ...options.headers };
    if (session.jar.size) {
      headers.cookie = [...session.jar].map(([key, value]) => key + '=' + value).join('; ');
    }
    const res = await fetch(target, { ...options, headers, redirect: 'manual', signal: started });
    saveCookies(session, res.headers);
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) {
      return { res, text: await readBody(res) };
    }
    await res.body?.cancel();
    target = new URL(location, target);
    if (res.status === 303 || ([301, 302].includes(res.status) && options.method === 'POST')) {
      options = {};
    }
  }
  throw new Error('Túl sok Naruto-Kun átirányítás.');
}

async function loginNarutoKun(credentials, session = createSession()) {
  session.jar.clear();
  const landing = await request(CATALOG, {}, session);
  if (!landing.res.ok) return null;
  const body = new URLSearchParams({
    user_name: credentials.user, user_pass: credentials.pass, remember_me: 'y', login: 'Belépés'
  });
  const result = await request(CATALOG, { method: 'POST', body }, session);
  if (!result.res.ok) return null;
  const check = await request(CATALOG, {}, session);
  if (!check.res.ok || !/Kijelentkez/i.test(check.text)) return null;
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  session.retryAt = 0;
  return session;
}

function rememberNarutoKunSession(account, session) {
  session.fingerprint = account.fingerprint;
  sessions.set(account.id, session);
}

function invalidateNarutoKunSession(id) {
  sessions.delete(id);
}

function getNarutoKunStatus(id = narutoKunAuth.DEFAULT_ACCOUNT) {
  const account = narutoKunAuth.getAccount(id);
  const session = sessions.get(id);
  return {
    configured: Boolean(account),
    loggedIn: Boolean(account && session?.fingerprint === account.fingerprint && session.expiresAt > Date.now()),
    source: account?.source || 'none',
    scope: account?.scope || (id === narutoKunAuth.DEFAULT_ACCOUNT ? 'shared' : 'link'),
    user: narutoKunAuth.maskUser(account?.user)
  };
}

async function ensureLogin(account, session) {
  if (session.expiresAt > Date.now()) return true;
  if (session.pending) return session.pending;
  if (session.retryAt > Date.now()) return false;
  session.retryAt = Date.now() + LOGIN_RETRY_MS;
  session.pending = loginNarutoKun(account, session).then(Boolean, () => false);
  try {
    return await session.pending;
  } finally {
    session.pending = null;
  }
}

async function scrapeNarutoKun(meta) {
  const account = narutoKunAuth.getAccount(meta.narutoKunAccount);
  if (!account) return [];
  let session = sessions.get(account.id);
  if (session?.fingerprint !== account.fingerprint) {
    session = createSession();
    rememberNarutoKunSession(account, session);
  }
  if (!(await ensureLogin(account, session))) return [];
  return sessionContext.run(session, () => scrapeWithSession(meta, account, session));
}
function normalize(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function searchAnime(titles, isSeries) {
  const list = (Array.isArray(titles) ? titles : [titles])
    .map(t => String(t || '').trim())
    .filter(Boolean);
  if (list.length === 0) return [];

  const queries = new Set();
  for (const title of list) {
    queries.add(title);
    const stripped = title.replace(/[!?.:,;]+$/g, '').trim();
    if (stripped) queries.add(stripped);

    // A naruto-kun gyakran romaji címet használ (pl. "Boku no Hero Academia"),
    // ezért a magyar/angol címből képzett rövidebb változatokra is keresünk.
    const words = title.split(/\s+/).filter(Boolean);
    if (words.length > 1) queries.add(words.slice(1).join(' '));
    if (words.length > 2) queries.add(words.slice(-2).join(' '));
  }

  const pages = await Promise.all(
    [...queries].slice(0, 10).map(async query => {
      try {
        const { text } = await request(`${BASE}/infusions/nkwt_adatlap/adatlap.php?page=anime&search=${encodeURIComponent(query)}`);
        return text || '';
      } catch (e) {
        return '';
      }
    })
  );

  const found = new Map();
  const regex = /<a class="album-preview" href="([^"]*id=(\d+))"[\s\S]*?<p class="album-preview-title">([\s\S]*?)<\/p>/g;
  for (const text of pages) {
    let m;
    while ((m = regex.exec(text)) !== null) {
      const id = m[2];
      const name = m[3].replace(/<[^>]+>/g, '').trim();
      const isMovieItem = /movie|film/i.test(name);
      if (isSeries && isMovieItem) continue;

      let score = 0;
      for (const title of queries) {
        if (normalize(name) === normalize(title)) score = Math.max(score, 100);
        else if (isTitleMatch(title, name, null, isSeries)) score = Math.max(score, 50);
        else {
          const a = normalize(title);
          const b = normalize(name);
          if (a && b && (b.startsWith(a) || a.startsWith(b))) score = Math.max(score, 30);
          else if (a.length >= 5 && b.includes(a)) score = Math.max(score, 40);
        }
      }
      if (score === 0) continue;
      const bonus = isMovieItem === !isSeries ? 20 : 0;
      const prev = found.get(id);
      if (!prev || prev.score < score + bonus) found.set(id, { id, name, score: score + bonus });
    }
  }

  return [...found.values()].sort((a, b) => b.score - a.score);
}

async function getVideos(catId) {
  const url = `${BASE}/infusions/nkwt_adatlap/_videos.php?cat=${catId}&page=1`;
  const { text } = await request(url);
  if (!text) return [];
  const items = [];
  const regex = /WatchVideo\((\d+)\)[\s\S]*?<p class="video-box-title">([\s\S]*?)<\/p>/g;
  let m;
  while ((m = regex.exec(text)) !== null) {
    const title = m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    const numMatch = title.match(/(\d{1,3})\s*\.?\s*$/);
    items.push({ id: m[1], title, episode: numMatch ? parseInt(numMatch[1], 10) : null });
  }
  return items;
}

function parseEpisodeInfo(rawTitle) {
  const se = rawTitle.match(/\bS(\d{1,2})\s*[- ]?\s*(\d{1,3})\b/i);
  if (se) return { season: parseInt(se[1], 10), episode: parseInt(se[2], 10) };
  const hu = rawTitle.match(/(\d{1,2})\s*\.\s*évad[\s\S]*?(\d{1,3})\s*\./i);
  if (hu) return { season: parseInt(hu[1], 10), episode: parseInt(hu[2], 10) };
  const num = rawTitle.match(/(\d{1,3})\s*\.?\s*$/);
  return { season: null, episode: num ? parseInt(num[1], 10) : null };
}

async function findSeasonCatalog(baseId, season) {
  const { text } = await request(`${BASE}/infusions/nkwt_adatlap/adatlap.php?page=anime&id=${baseId}`);
  if (!text) return null;
  const regex = /<a class="album-preview" href="[^"]*id=(\d+)"[\s\S]*?<p class="album-preview-title">([\s\S]*?)<\/p>/g;
  let m;
  const seasonRe = new RegExp(`(?:^|\\s)${season}\\s*\\.?\\s*(?:évad|evad)\\b|\\bS0?${season}\\b`, 'i');
  while ((m = regex.exec(text)) !== null) {
    const name = m[2].replace(/<[^>]+>/g, '').trim();
    if (seasonRe.test(name)) return m[1];
  }
  return null;
}

async function resolveWatch(videoId, label, session) {
  const { text } = await request(`${BASE}/infusions/nkwt_adatlap/adatlap.php?page=watch&id=${videoId}`);
  if (!text) return [];
  if (/loginform|Bejelentkezés/i.test(text) && !/Kijelentkez/i.test(text)) {
    session.expiresAt = 0;
    return [];
  }
  const iframes = [...text.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)].map(m => m[1]);
  const streams = [];
  for (const raw of iframes) {
    const src = raw.startsWith('//') ? `https:${raw}` : raw;
    try {
      if (src.includes('videa.hu')) {
        const code = src.match(/[?&]v=([a-zA-Z0-9]{16})/)?.[1];
        if (code) {
          const data = await extractVideaStreams(code);
          for (const s of data?.sources || []) {
            const qual = s.height >= 1080 ? '1080p FHD' : s.height >= 720 ? '720p HD' : `${s.height}p`;
            streams.push({
              name: `[HU] Naruto-Kun ${qual}`,
              title: `${label}\n🇭🇺 Naruto-Kun.Hu (Videa) • ${qual}`,
              url: s.url,
              quality: `${s.height}p`,
              height: s.height,
              source: 'narutokun',
              behaviorHints: { bingeGroup: `hu-narutokun-${qual}` }
            });
          }
        }
        continue;
      }
      if (src.includes('indavideo.hu')) {
        const hash = src.match(/(?:video\/|v\/)([a-zA-Z0-9]+)/)?.[1];
        if (hash) {
          const data = await extractIndavideoStreams(hash);
          for (const s of data?.streams || []) {
            const qual = s.height >= 1080 ? '1080p FHD' : s.height >= 720 ? '720p HD' : `${s.height}p`;
            streams.push({
              name: `[HU] Naruto-Kun ${qual}`,
              title: `${label}\n🇭🇺 Naruto-Kun.Hu (Indavideo) • ${qual}`,
              url: s.url,
              quality: `${s.height}p`,
              height: s.height,
              source: 'narutokun'
            });
          }
        }
        continue;
      }
      if (src.includes('ok.ru')) {
        const ok = await extractOkRuStreams(src, 'Naruto-Kun', {});
        for (const s of ok) {
          s.source = 'narutokun';
          streams.push(s);
        }
        continue;
      }
      const generic = await resolveGenericHoster(src, 'Naruto-Kun', label, null, { timeoutMs: 5000 });
      for (const s of generic) {
        if (!s.url) continue;
        const h = Number(s.height) || 720;
        streams.push({
          name: `[HU] Naruto-Kun ${h}p`,
          title: `${label}\n🇭🇺 Naruto-Kun.Hu • ${h}p`,
          url: s.url,
          quality: `${h}p`,
          height: h,
          isHls: Boolean(s.isHls),
          source: 'narutokun',
          ...(s.headers ? { headers: s.headers } : {}),
          ...(s.behaviorHints ? { behaviorHints: s.behaviorHints } : {})
        });
      }
    } catch (e) {}
  }
  return streams;
}

async function resolveWatchWithRetry(videoId, label, account, session) {
  const streams = await resolveWatch(videoId, label, session);
  if (streams.length || session.expiresAt > Date.now()) return streams;
  return await ensureLogin(account, session) ? resolveWatch(videoId, label, session) : [];
}

async function scrapeWithSession(meta, account, session) {
  const isSeries = Boolean(meta.season && meta.episode) && meta.type !== 'movie';
  const season = Number(meta.season) || 1;
  const episode = Number(meta.episode);
  const titleVariants = [...new Set([
    meta.englishTitle,
    meta.hungarianTitle,
    meta.originalTitle,
    ...(meta.titles || []),
    ...(meta.searchTitles || [])
  ].map(t => String(t || '').trim()).filter(Boolean))];
  const title = titleVariants[0] || '';
  if (!title) return [];

  if (!isSeries) {
    const movieCandidates = await searchAnime(titleVariants, false);
    if (process.env.NARUTO_KUN_DEBUG === '1') {
      console.log('[nk] movie candidates', titleVariants.slice(0, 3), movieCandidates.slice(0, 3).map(c => c.id + ':' + c.name));
    }
    if (movieCandidates.length === 0) return [];
    const movieCandidate = movieCandidates.find(c => /movie|film/i.test(c.name)) || movieCandidates[0];
    const movieVideos = await getVideos(movieCandidate.id);
    if (process.env.NARUTO_KUN_DEBUG === '1') {
      console.log('[nk] movie videos', movieCandidate.id, movieVideos.length, movieVideos.slice(0, 2).map(v => v.title));
    }
    if (movieVideos.length === 0) return [];
    const label = `${meta.englishTitle || meta.hungarianTitle || title}${meta.year ? ` (${meta.year})` : ''}`;
    const movieStreams = await resolveWatchWithRetry(movieVideos[0].id, label, account, session);
    if (process.env.NARUTO_KUN_DEBUG === '1') {
      console.log('[nk] movie streams', movieVideos[0].id, movieStreams.length);
    }
    return movieStreams;
  }

  const candidates = await searchAnime(titleVariants, true);
  if (candidates.length === 0) return [];

  // Először a címében egyértelműen az adott évadot jelölő adatlapot választjuk
  // (pl. "Boku no Hero Academia 4. évad"), mert a puszta sorozatnév gyakran
  // egy általános, videók nélküli adatlapra mutat.
  const seasonMarker = new RegExp(
    `(?:^|\\s)${season}\\s*\\.?\\s*(?:évad|evad)\\b|\\bSeason\\s*0?${season}\\b|\\bS0?${season}\\b`,
    'i'
  );
  let catalogId = candidates.find(c => seasonMarker.test(c.name))?.id || null;

  if (!catalogId) {
    for (const candidate of candidates.slice(0, 5)) {
      const found = await findSeasonCatalog(candidate.id, season);
      if (found) { catalogId = found; break; }
    }
  }
  if (!catalogId && season === 1) catalogId = candidates[0].id;
  if (!catalogId) return [];
  if (process.env.NARUTO_KUN_DEBUG === '1') {
    console.log('[nk] series', season, 'catalog', catalogId, 'candidates', candidates.slice(0, 5).map(c => c.id + ':' + c.name));
  }

  const videos = await getVideos(catalogId);
  if (videos.length === 0) return [];

  const target = videos.find(v => {
    const info = parseEpisodeInfo(v.title);
    return info.episode === episode && (info.season === null || info.season === season);
  });
  if (!target) return [];

  return resolveWatchWithRetry(target.id, `${title} S${season}E${episode}`, account, session);
}

module.exports = { scrapeNarutoKun, loginNarutoKun, getNarutoKunStatus, rememberNarutoKunSession, invalidateNarutoKunSession };
