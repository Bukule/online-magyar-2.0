/**
 * Videa.hu Scraper & Direct Stream Extractor
 * Extracts 1080p, 720p, etc. direct MP4 streams using native RC4 XML decryption.
 * Features strict duration, category, and title matching so only real, full movies/episodes are returned.
 */

const {
  analyzeCandidate,
  isTitleMatch: strictTitleMatch,
  hasYearInTitle,
  collectYears,
  numbersOf,
  numbersCompatible
} = require('../utils/match');

const STATIC_SECRET = 'xHb0ZvME5q8CBcoQi6AngerDu3FGO9fkUlwPmLVY_RTzj2hJIS4NasXWKy1td7p';

function rc4Decrypt(cipherBuf, keyStr) {
  const key = Buffer.from(keyStr, 'utf-8');
  const S = [];
  for (let i = 0; i < 256; i++) S[i] = i;

  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + key[i % key.length]) % 256;
    const tmp = S[i];
    S[i] = S[j];
    S[j] = tmp;
  }

  let i = 0;
  j = 0;
  const out = Buffer.alloc(cipherBuf.length);
  for (let m = 0; m < cipherBuf.length; m++) {
    i = (i + 1) % 256;
    j = (j + S[i]) % 256;
    const tmp = S[i];
    S[i] = S[j];
    S[j] = tmp;
    out[m] = cipherBuf[m] ^ S[(S[i] + S[j]) % 256];
  }
  return out.toString('utf-8');
}

/**
 * Extracts streams using fcode (Videa's internal format used to bypass noembed blocks).
 */
async function extractVideaFCodeStreams(fcode) {
  try {
    const playerUrl = `https://videa.hu/player?f=${encodeURIComponent(fcode)}&s=%7B%22loc%22%3A1%7D`;
    const resp = await fetch(playerUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Referer': 'https://videa.hu/'
      },
      signal: AbortSignal.timeout(6000)
    });
    if (!resp.ok) return null;

    const html = await resp.text();
    const nonceMatch = html.match(/_xt\s*=\s*"([^"]+)"/);
    if (!nonceMatch) return null;

    const _xt = nonceMatch[1];
    const e = _xt.split('');
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let t = '';
    for (let i = 0; i < 8; i++) t += chars.charAt(Math.floor(Math.random() * chars.length));

    const c = {};
    const o = "xHb0ZvME5q8CBcoQi6AngerDu3FGO9fkUlwPmLVY_RTzj2hJIS4NasXWKy1td7p";
    let r = ["e", "a", "g", "j", "d", "c", "h", "i", "b", "f"];

    for (let i = 0; i < e.length; i++) {
      if (i % 8 === 0) c[r[Math.floor(i / 8) + 1]] = "";
      c[r[Math.floor(i / 8) + 1]] += e[i];
    }
    c[r[0]] = t;

    const d = c.a + c.g + c.j + c.d;
    const u = c.c + c.h + c.i + c.b;
    let m = "";
    for (let i = 0; i < d.length; i++) {
      m += u.charAt(i - (o.indexOf(d.charAt(i)) - 31));
    }

    r = ["f", "h", "c", "b", "i"];
    for (let i = 0; i < m.length; i++) {
      if (i % 8 === 0) c[r[Math.floor(i / 8) + 1]] = "";
      c[r[Math.floor(i / 8) + 1]] += m.charAt(i);
    }
    c[r[0]] = "";

    const _s = c.e;
    const _t = c.h + c.c;

    const xmlUrl = `https://videa.hu/player/xml?f=${encodeURIComponent(fcode)}&s=%7B%22loc%22%3A1%7D&_s=${encodeURIComponent(_s)}&_t=${encodeURIComponent(_t)}`;
    const xmlResp = await fetch(xmlUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        'Referer': 'https://videa.hu/'
      },
      signal: AbortSignal.timeout(6000)
    });
    const xs = xmlResp.headers.get('x-videa-xs') || '';
    c.f = xs;
    const raw = await xmlResp.text();

    let xmlStr = '';
    if (raw.startsWith('<?xml')) {
      xmlStr = raw;
    } else {
      const key = c.b + c.i + c.e + c.f;
      const cipherBuf = Buffer.from(raw, 'base64');
      xmlStr = rc4Decrypt(cipherBuf, key);
    }

    if (!xmlStr.includes('<video_source')) return null;

    const titleMatch = xmlStr.match(/<title>([^<]+)<\/title>/);
    const durationMatch = xmlStr.match(/<duration>(\d+)<\/duration>/);
    const videoTitle = titleMatch ? titleMatch[1].trim() : 'Videa Stream';
    const duration = durationMatch ? parseInt(durationMatch[1], 10) : 0;
    const uploadYear = extractUploadYearFromText(xmlStr) || extractUploadYearFromText(html);

    const sources = [];
    const sourceRegex = /<video_source\s+([^>]+)>([^<]+)<\/video_source>/g;
    let match;
    while ((match = sourceRegex.exec(xmlStr)) !== null) {
      const attrs = match[1];
      let url = match[2];
      if (url.startsWith('//')) url = 'https:' + url;

      const nameMatch = attrs.match(/name="([^"]+)"/);
      const heightMatch = attrs.match(/height="([^"]+)"/);
      const expMatch = attrs.match(/exp="([^"]+)"/);

      const name = nameMatch ? nameMatch[1] : 'unknown';
      const height = heightMatch ? heightMatch[1] : '';
      const exp = expMatch ? expMatch[1] : '';

      const hashMatch = xmlStr.match(new RegExp(`<hash_value_${name}>([^<]+)<\\/hash_value_${name}>`));
      if (hashMatch && exp) {
        const sep = url.includes('?') ? '&' : '?';
        url = `${url}${sep}md5=${hashMatch[1]}&expires=${exp}`;
      }

      const hNum = parseInt(height, 10) || (name.includes('1080') ? 1080 : name.includes('720') ? 720 : 480);
      sources.push({
        name,
        height: hNum,
        url,
        videoTitle,
        duration,
        uploadYear
      });
    }

    return { videoTitle, duration, uploadYear, sources };
  } catch (e) {
    return null;
  }
}

const VIDEA_EXTRACT_CACHE = new Map();
const VIDEA_INFLIGHT = new Map();
const VIDEA_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_VIDEA_CACHE = 80;

/**
 * Extracts streams and metadata (including duration in seconds) from a Videa video code
 * with in-memory TTL caching and concurrent request deduplication.
 */
async function extractVideaStreams(vcode) {
  if (!vcode) return null;
  const cached = VIDEA_EXTRACT_CACHE.get(vcode);
  if (cached && Date.now() - cached.ts < VIDEA_CACHE_TTL_MS) {
    return cached.data;
  }
  if (VIDEA_INFLIGHT.has(vcode)) {
    return VIDEA_INFLIGHT.get(vcode);
  }
  const promise = _extractVideaStreamsUncached(vcode)
    .then(data => {
      VIDEA_INFLIGHT.delete(vcode);
      if (data) {
        if (VIDEA_EXTRACT_CACHE.size >= MAX_VIDEA_CACHE) {
          const oldest = VIDEA_EXTRACT_CACHE.keys().next().value;
          if (oldest !== undefined) VIDEA_EXTRACT_CACHE.delete(oldest);
        }
        VIDEA_EXTRACT_CACHE.set(vcode, { ts: Date.now(), data });
      }
      return data;
    })
    .catch(() => {
      VIDEA_INFLIGHT.delete(vcode);
      return null;
    });
  VIDEA_INFLIGHT.set(vcode, promise);
  return promise;
}

async function _extractVideaStreamsUncached(vcode) {
  try {
    const playerUrl = `https://videa.hu/player?v=${vcode}`;
    const resp = await fetch(playerUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      },
      signal: AbortSignal.timeout(6000)
    });
    if (!resp.ok) return null;

    const html = await resp.text();
    const nonceMatch = html.match(/_xt\s*=\s*"([^"]+)"/);
    if (!nonceMatch) return null;

    const _xt = nonceMatch[1];
    const e = _xt.split('');
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let t = '';
    for (let i = 0; i < 8; i++) t += chars.charAt(Math.floor(Math.random() * chars.length));

    const c = {};
    const o = "xHb0ZvME5q8CBcoQi6AngerDu3FGO9fkUlwPmLVY_RTzj2hJIS4NasXWKy1td7p";
    let r = ["e", "a", "g", "j", "d", "c", "h", "i", "b", "f"];

    for (let i = 0; i < e.length; i++) {
      if (i % 8 === 0) c[r[Math.floor(i / 8) + 1]] = "";
      c[r[Math.floor(i / 8) + 1]] += e[i];
    }
    c[r[0]] = t;

    const d = c.a + c.g + c.j + c.d;
    const u = c.c + c.h + c.i + c.b;
    let m = "";
    for (let i = 0; i < d.length; i++) {
      m += u.charAt(i - (o.indexOf(d.charAt(i)) - 31));
    }

    r = ["f", "h", "c", "b", "i"];
    for (let i = 0; i < m.length; i++) {
      if (i % 8 === 0) c[r[Math.floor(i / 8) + 1]] = "";
      c[r[Math.floor(i / 8) + 1]] += m.charAt(i);
    }
    c[r[0]] = "";

    const _s = c.e;
    const _t = c.h + c.c;

    const xmlUrl = `https://videa.hu/player/xml?v=${vcode}&_s=${encodeURIComponent(_s)}&_t=${encodeURIComponent(_t)}`;
    const xmlResp = await fetch(xmlUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
      },
      signal: AbortSignal.timeout(6000)
    });
    const xs = xmlResp.headers.get('x-videa-xs') || '';
    c.f = xs;
    const raw = await xmlResp.text();

    let xmlStr = '';
    if (raw.startsWith('<?xml')) {
      xmlStr = raw;
    } else {
      const key = c.b + c.i + c.e + c.f;
      const cipherBuf = Buffer.from(raw, 'base64');
      xmlStr = rc4Decrypt(cipherBuf, key);
    }

    if (xmlStr.includes('panelstyle="noembed"')) {
      const pageUrlMatch = xmlStr.match(/<error[^>]*>(https?:\/\/videa\.hu\/videok\/[^<]+)<\/error>/);
      if (pageUrlMatch) {
        try {
          const pageRes = await fetch(pageUrlMatch[1], {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            signal: AbortSignal.timeout(5000)
          });
          if (pageRes.ok) {
            const pageHtml = await pageRes.text();
            const fMatch = pageHtml.match(/\/player\?f=([a-zA-Z0-9_\.]+)/);
            if (fMatch) {
              const fData = await extractVideaFCodeStreams(fMatch[1]);
              if (fData && fData.sources && fData.sources.length > 0) {
                return fData;
              }
            }
          }
        } catch (e) {}
      }
      return null;
    }

    if (xmlStr.includes('<error') || !xmlStr.includes('<video_source')) {
      return null;
    }

    const titleMatch = xmlStr.match(/<title>([^<]+)<\/title>/);
    const durationMatch = xmlStr.match(/<duration>(\d+)<\/duration>/);
    const videoTitle = titleMatch ? titleMatch[1].trim() : 'Videa Stream';
    const duration = durationMatch ? parseInt(durationMatch[1], 10) : 0;
    const uploadYear = extractUploadYearFromText(xmlStr) || extractUploadYearFromText(html);

    const sources = [];
    const sourceRegex = /<video_source\s+([^>]+)>([^<]+)<\/video_source>/g;
    let match;
    while ((match = sourceRegex.exec(xmlStr)) !== null) {
      const attrs = match[1];
      let url = match[2];
      if (url.startsWith('//')) url = 'https:' + url;

      const nameMatch = attrs.match(/name="([^"]+)"/);
      const widthMatch = attrs.match(/width="([^"]+)"/);
      const heightMatch = attrs.match(/height="([^"]+)"/);
      const expMatch = attrs.match(/exp="([^"]+)"/);

      const name = nameMatch ? nameMatch[1] : 'unknown';
      const width = widthMatch ? widthMatch[1] : '';
      const height = heightMatch ? heightMatch[1] : '';
      const exp = expMatch ? expMatch[1] : '';

      const hashMatch = xmlStr.match(new RegExp(`<hash_value_${name}>([^<]+)<\\/hash_value_${name}>`));
      if (hashMatch && exp) {
        const sep = url.includes('?') ? '&' : '?';
        url = `${url}${sep}md5=${hashMatch[1]}&expires=${exp}`;
      }

      const hNum = parseInt(height, 10) || (name.includes('1080') ? 1080 : name.includes('720') ? 720 : 480);
      sources.push({
        name,
        width,
        height: hNum,
        url,
        videoTitle,
        duration,
        uploadYear
      });
    }

    return { videoTitle, duration, uploadYear, sources };
  } catch (err) {
    return null;
  }
}

/**
 * Extracts a 4-digit upload year from Videa/Indavideo XML, JSON, or HTML metadata.
 */
function extractUploadYearFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const patterns = [
    /<(?:upload_date|created_at|date|pubDate)>[^<]*?\b(20\d{2})\b/i,
    /["'](?:uploadDate|datePublished|upload_date|created_at)["']\s*:\s*["'](20\d{2})/i,
    /\b(20\d{2})[.\-/](?:0[1-9]|1[0-2])[.\-/](?:0[1-9]|[12]\d|3[01])\b/
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      const y = parseInt(m[1], 10);
      if (y >= 2005 && y <= 2030) return y;
    }
  }
  return null;
}

/**
 * Extracts 4-digit candidate release years from a title, ignoring any 4-digit number
 * that is part of the movie's own title (e.g. "1917", "2012", "1984", "2001").
 */
function extractCandidateYears(candidateTitle, targetTitle = '') {
  if (!candidateTitle) return [];
  const titleYears = new Set(
    [...String(targetTitle || '').matchAll(/\b(19\d\d|20\d\d)\b/g)].map(m => parseInt(m[1], 10))
  );
  const found = [];
  for (const m of String(candidateTitle).matchAll(/\b(19\d\d|20\d\d)\b/g)) {
    const y = parseInt(m[1], 10);
    if (!titleYears.has(y)) {
      found.push(y);
    }
  }
  return found;
}

/**
 * Returns true if candidateTitle explicitly contains a 4-digit year within ±1 of targetYear.
 */
function hasVerifiedYearInTitle(candidateTitle, targetYear, targetTitle = '') {
  return hasYearInTitle(candidateTitle, targetYear, targetTitle);
}

/**
 * Validates stream duration against official IMDb/TMDB runtime.
 * For movies with known runtime: ±10 minutes with a 4% PAL speedup allowance on the lower bound.
 */
function isValidRuntime(durationSeconds, meta) {
  if (!durationSeconds || durationSeconds <= 0) return true;
  const isMovie = !meta || meta.type === 'movie' || !meta.season;

  if (meta && meta.runtimeMinutes && meta.runtimeMinutes > 0) {
    const targetSec = meta.runtimeMinutes * 60;
    if (isMovie) {
      const palAdjustedSec = Math.round(targetSec * 0.96); // 4% PAL 25fps speedup
      const minSec = Math.max(1800, palAdjustedSec - 600); // -10 min
      const maxSec = targetSec + 600;                      // +10 min
      return durationSeconds >= minSec && durationSeconds <= maxSec;
    } else {
      const minSec = Math.max(300, Math.round(targetSec * 0.60) - 300);
      const maxSec = Math.round(targetSec * 1.45) + 600;
      return durationSeconds >= minSec && durationSeconds <= maxSec;
    }
  }

  return isMovie
    ? (durationSeconds >= 2400 && durationSeconds <= 18000)
    : (durationSeconds >= 300 && durationSeconds <= 7200);
}

function extractPageTitle(pageHtml) {
  if (!pageHtml) return '';
  const og =
    pageHtml.match(/<meta[^>]+(?:property|name)=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
    pageHtml.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']og:title["']/i);
  const h1 = pageHtml.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const title = pageHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const candidates = [og && og[1], h1 && h1[1], title && title[1]]
    .map(v => String(v || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return candidates[0] || '';
}

/**
 * Inspects a scraped movie/series detail page HTML for IMDb ID (tt...), release
 * year (±1 year) and a contradicting page title.  Returns
 * { match: boolean, verified: boolean, reason?: string }.
 *
 * `verified` is only true when the page gave us real evidence.  Callers must
 * not treat "no evidence" as verified.
 */
function checkPageMetadata(pageHtml, meta) {
  if (!pageHtml || !meta) return { match: true, verified: false };
  const isMovie = meta.type === 'movie' || !meta.season;
  const titles = [
    meta.hungarianTitle,
    meta.englishTitle,
    ...(meta.searchTitles || []),
    ...(meta.titles || [])
  ].filter(Boolean);

  // 1. Check explicit IMDb ID on the page (100% authoritative like pengu.uk)
  if (meta.imdbId && /^tt\d+$/.test(meta.imdbId)) {
    const imdbMatches = [
      ...pageHtml.matchAll(/imdb\.com\/title\/(tt\d+)/gi),
      ...pageHtml.matchAll(/\[imdb:\s*(tt\d+)\]/gi),
      // JSON-LD / inline JS: "imdb_id": "tt1234567", "imdbId":"tt1234567", imdb=tt1234567
      ...pageHtml.matchAll(/["']imdb(?:_?id)?["']\s*[:=]\s*["']?(tt\d+)\b/gi)
    ].map(m => m[1].toLowerCase());

    if (imdbMatches.length > 0) {
      const targetImdb = meta.imdbId.toLowerCase();
      if (imdbMatches.includes(targetImdb)) {
        return { match: true, verified: true, reason: 'imdb' };
      }
      return { match: false, verified: true, reason: 'imdb_mismatch' };
    }
  }

  // 2. Check explicit release year on the page for movies (±1 year tolerance)
  if (isMovie && meta.year) {
    const tYear = parseInt(meta.year, 10);
    if (!isNaN(tYear)) {
      const yearPatterns = [
        /<span[^>]*class=["'][^"']*\byear\b[^"']*["'][^>]*>\s*(19\d\d|20\d\d)\s*<\/span>/i,
        /<span[^>]*class=["'][^"']*\bdate\b[^"']*["'][^>]*>[^<]*?\b(19\d\d|20\d\d)\b\s*<\/span>/i,
        /(?:Év|Évjárat|Megjelenés(?:\s+éve)?|Kiadás(?:\s+éve)?)\s*:\s*(?:<[^>]+>\s*)*(19\d\d|20\d\d)\b/i,
        /<h1[^>]*>[^<]*?\((19\d\d|20\d\d)\)/i,
        /<title>[^<]*?\((19\d\d|20\d\d)\)/i
      ];

      for (const re of yearPatterns) {
        const m = pageHtml.match(re);
        if (m && m[1]) {
          const pYear = parseInt(m[1], 10);
          if (Math.abs(pYear - tYear) <= 1) {
            return { match: true, verified: true, reason: 'year' };
          }
          return { match: false, verified: true, reason: 'year_mismatch' };
        }
      }
    }
  }

  // 3. Page title can expose a sequel/remake that the years did not reveal
  //    (e.g. a page titled "Toy Story 2" while we asked for Toy Story 4).
  const pageTitle = extractPageTitle(pageHtml);
  if (pageTitle && titles.length > 0) {
    const titleCheck = analyzeCandidate(pageTitle, titles, {
      year: meta.year,
      isSeries: !isMovie
    });

    if (titleCheck.ok) {
      return {
        match: true,
        verified: titleCheck.score >= 0.95 || titleCheck.yearEvidence,
        reason: 'page_title'
      };
    }

    const titleYears = new Set(collectYears(titles.join(' ')));
    const pageYears = collectYears(pageTitle).filter(y => !titleYears.has(y));
    if (isMovie && meta.year && pageYears.length > 0 &&
        !pageYears.some(y => Math.abs(y - parseInt(meta.year, 10)) <= 1)) {
      return { match: false, verified: true, reason: 'page_year_mismatch' };
    }

    const targetNumbers = numbersOf(titles.join(' '), { isSeries: false, titleYears });
    const pageNumbers = numbersOf(pageTitle, { isSeries: false, titleYears });
    if (targetNumbers.length > 0 && pageNumbers.length > 0 &&
        !numbersCompatible(targetNumbers, pageNumbers)) {
      return { match: false, verified: true, reason: 'page_part_mismatch' };
    }
  }

  return { match: true, verified: false };
}

// Terms indicating music, clips, trailers, or sports/motorsport race broadcasts that should not be treated as a movie/series
const JUNK_TITLE_REGEX = /\b(filmzene|zene|soundtrack|ost|paródia|parodia|főcímdal|focimdal|trailer|előzetes|elozetes|párbaj|parbaj|interjú|interju|dán állami|nagydíj|nagydij|időmérő|idomero|szabadedzés|szabadedzes|futam|sprintkvalifikáció|boxutca|forma-?1|formula-?1|gameplay|végigjátszás|vegigjatszas|összefoglaló|osszefoglalo)\b/i;

function isTitleMatch(targetTitle, candidateTitle, targetYear, isSeries = false) {
  if (!targetTitle || !candidateTitle) return false;
  if (JUNK_TITLE_REGEX.test(candidateTitle)) return false;
  return strictTitleMatch(targetTitle, candidateTitle, targetYear, isSeries);
}

function matchesEpisode(title, season, episode, epTitle = '') {
  if (!season && !episode) return true;
  const t = title.toLowerCase();
  const sNum = season ? parseInt(season, 10) : null;
  const eNum = episode ? parseInt(episode, 10) : null;

  // Reject immediately if an explicit "X. évad" or "Season X" in the title contradicts the requested season
  const evadMatch = t.match(/(\d+)\s*\.?\s*[eé]vad/i) || t.match(/season\s*(\d+)/i);
  if (evadMatch && sNum) {
    const s = parseInt(evadMatch[1], 10);
    if (!isNaN(s) && s !== sNum) {
      return false;
    }
  }

  // Check SxxExx or sxxexx or SxEx
  const seMatch = t.match(/s(\d+)\s*e(\d+)/i) || t.match(/(\d+)x(\d+)/i);
  if (seMatch) {
    const s = parseInt(seMatch[1], 10);
    const e = parseInt(seMatch[2], 10);
    return e === eNum && (!sNum || s === sNum || isNaN(s));
  }

  // If requesting Season > 1 and there is no SxxExx / NxM / "X. évad" in the title (unless episode title matches), reject bare "1. rész"
  if (sNum && sNum > 1 && !evadMatch) {
    if (epTitle && epTitle.length >= 4 && t.includes(epTitle.toLowerCase())) {
      return true;
    }
    return false;
  }

  // If episode title is known (e.g. "A vérdíj")
  if (epTitle && epTitle.length >= 4 && t.includes(epTitle.toLowerCase())) {
    return true;
  }

  // Check "X. rész" or "X.resz"
  const reszMatch = t.match(/(\d+)\s*\.?\s*r[eé]sz/i);
  if (reszMatch) {
    const e = parseInt(reszMatch[1], 10);
    return e === eNum;
  }

  // Check "X. epizód"
  const epMatch = t.match(/(\d+)\s*\.?\s*epiz[oó]d/i);
  if (epMatch) {
    const e = parseInt(epMatch[1], 10);
    return e === eNum;
  }

  return true;
}

/**
 * Searches Videa.hu for a movie/episode and returns validated full-length streaming links.
 */
async function scrapeVidea(meta) {
  const streams = [];
  const hu = meta.hungarianTitle || meta.englishTitle;
  if (!hu) return streams;

  const isMovie = meta.type === 'movie' || !meta.season;
  const targetYear = meta.year ? parseInt(meta.year, 10) : null;

  const searchTerms = [];
  if (meta.season && meta.episode) {
    const s = meta.season;
    const e = meta.episode;
    const sPad = String(s).padStart(2, '0');
    const ePad = String(e).padStart(2, '0');
    if (meta.episodeTitle) {
      searchTerms.push(`${hu} ${meta.episodeTitle}`);
    }
    searchTerms.push(`${hu} S${sPad}E${ePad}`);
    searchTerms.push(`${hu} ${e}. resz`);
    searchTerms.push(`${hu} ${s}x${ePad}`);
  } else {
    // Movies: Prioritize year-specific query first so remakes (e.g. 2016 vs 1960) surface first
    if (meta.year) searchTerms.push(`${hu} ${meta.year}`);
    searchTerms.push(`${hu} teljes film`);
    searchTerms.push(`${hu} teljes film magyarul`);
    searchTerms.push(hu);
  }

  const SKIP_CATEGORIES = new Set([
    'zene', 'emberek-vlogok', 'hirek-politika', 'vicces',
    'sport', 'jarmuvek', 'jatek', 'allatok', 'tudomany-technika'
  ]);
  const seenVideoIds = new Set();
  const candidateItems = [];

  // Parallel search-page fetching drops typical Videa latency from ~5s down to ~1.5s
  const searchHtmlList = await Promise.all(
    searchTerms.slice(0, 4).map(async (term) => {
      try {
        const searchUrl = `https://videa.hu/kereses/${encodeURIComponent(term)}`;
        const res = await fetch(searchUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
          signal: AbortSignal.timeout(4000)
        });
        return res.ok ? await res.text() : '';
      } catch {
        return '';
      }
    })
  );

  const linkRegex = /href=["'](https?:\/\/videa\.hu)?\/videok\/([^/"'\s]+)\/[^"'#\s]+-([A-Za-z0-9]{16})["']/g;
  for (const html of searchHtmlList) {
    if (!html) continue;
    let m;
    let addedForTerm = 0;
    linkRegex.lastIndex = 0;
    while ((m = linkRegex.exec(html)) !== null) {
      const category = m[2];
      const vid = m[3];
      if (SKIP_CATEGORIES.has(category) || seenVideoIds.has(vid)) continue;
      seenVideoIds.add(vid);
      const snippet = html.slice(Math.max(0, (m.index || 0) - 250), Math.min(html.length, (m.index || 0) + 500));
      const cardUploadYear = extractUploadYearFromText(snippet);
      candidateItems.push({ vid, cardUploadYear });
      addedForTerm++;
      if (addedForTerm >= 6 || candidateItems.length >= 22) break;
    }
    if (candidateItems.length >= 22) break;
  }

  // Parallel stream extraction across all top candidates
  const videoDataList = await Promise.all(
    candidateItems.map(async (item) => {
      const data = await extractVideaStreams(item.vid).catch(() => null);
      if (data && !data.uploadYear && item.cardUploadYear) {
        data.uploadYear = item.cardUploadYear;
      }
      return data;
    })
  );

  for (const videoData of videoDataList) {
    if (!videoData || !videoData.sources || videoData.sources.length === 0) continue;

    // 1. Strict Duration Filter (±10 min + 4% PAL speedup against official IMDb/TMDB runtime):
    if (!isValidRuntime(videoData.duration, meta)) {
      continue;
    }

    // 2. Upload-year sanity check: a video uploaded before targetYear cannot be that movie
    if (isMovie && targetYear && videoData.uploadYear && videoData.uploadYear < targetYear) {
      continue;
    }

    // 3. Title filter: ignore music / parody / clips / F1 races
    if (JUNK_TITLE_REGEX.test(videoData.videoTitle)) {
      continue;
    }

    // 4. Title relevance match: must match searched title (and ±1 year / sequel rules for movies)
    if (!isTitleMatch(hu, videoData.videoTitle, meta.year, !isMovie) && !isTitleMatch(meta.englishTitle, videoData.videoTitle, meta.year, !isMovie)) {
      continue;
    }

    // 5. Strict episode filter for series:
    if (!isMovie && !matchesEpisode(videoData.videoTitle, meta.season, meta.episode, meta.episodeTitle)) {
      continue;
    }

    const durationMins = Math.round(videoData.duration / 60);
    const yearVerified = !isMovie || !targetYear ||
      hasVerifiedYearInTitle(videoData.videoTitle, targetYear, hu) ||
      hasVerifiedYearInTitle(videoData.videoTitle, targetYear, meta.englishTitle);
    const warnBadge = (!yearVerified && isMovie && targetYear) ? ' [⚠️ Év?]' : '';
    const warnNote = (!yearVerified && isMovie && targetYear) ? ' • ⚠️ Évszám nincs a címben' : '';

    for (const vs of videoData.sources) {
      const qualLabel = vs.height >= 1080 ? '1080p FHD' : vs.height >= 720 ? '720p HD' : `${vs.height}p`;
      streams.push({
        name: `[HU] Videa ${qualLabel}${warnBadge}`,
        title: `${videoData.videoTitle}\n🇭🇺 Videa.hu • ${qualLabel} • ${durationMins} perc • Teljes film${warnNote}`,
        url: vs.url,
        quality: vs.height >= 1080 ? '1080p' : vs.height >= 720 ? '720p' : '480p',
        height: vs.height,
        source: 'videa',
        yearVerified,
        behaviorHints: {
          bingeGroup: `hu-videa-${qualLabel}`
        }
      });
    }

    const verified1080 = streams.filter(s => s.height >= 1080 && s.yearVerified !== false).length;
    if (verified1080 >= 6 || streams.length >= 16) break;
  }

  return streams;
}

module.exports = {
  scrapeVidea,
  extractVideaStreams,
  extractVideaFCodeStreams,
  isTitleMatch,
  isValidRuntime,
  hasVerifiedYearInTitle,
  extractCandidateYears,
  extractUploadYearFromText,
  checkPageMetadata,
  matchesEpisode
};
