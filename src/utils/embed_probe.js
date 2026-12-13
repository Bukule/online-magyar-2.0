'use strict';

/**
 * Domain-független beágyazás-feloldó („fingerprint” resolver).
 *
 * A hoster-tükrök (főleg a VOE-család) néhány havonta új domainre költöznek:
 * a NetMozi „Redirecting…” oldala ilyenkor egy friss, véletlenszerű címre mutat
 * (pl. loritrainingstate.com → juliaeachsomeone.com).  Ha a feloldó a domainre
 * illeszt, minden költözésnél kódot kell módosítani.
 *
 * Ez a modul ezért nem a domainből, hanem a letöltött oldal tartalmából dönt:
 *
 *   1. VOE 5-lépéses JSON payload  → decodeVoePayload (bármelyik tükrön)
 *   2. `eval(function(p,a,c,k,e,d)…)` packer → unpackPacker → m3u8/mp4
 *   3. JS/meta átirányítás („Redirecting…”) → követjük (max. 4 ugrás)
 *   4. beágyazott <iframe> → rekurzív feloldás (max. 2 szint)
 *   5. közvetlen .m3u8 / .mp4 a HTML-ben
 *
 * Így egy új tükör-domain vagy egy új „ugróoldal” nem igényel kódmódosítást.
 */

const { unpackPacker, decodeVoePayload } = require('./crypto_decoders');
const { inferHeight } = require('./netmozi_hosters');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

const MAX_REDIRECT_HOPS = 4;
const MAX_IFRAME_DEPTH = 2;

const REDIRECT_PATTERNS = [
  /window\.location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/i,
  /window\.location\.replace\(\s*['"]([^'"]+)['"]\s*\)/i,
  /window\.location\.assign\(\s*['"]([^'"]+)['"]\s*\)/i,
  /(?:document|top|parent)\.location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/i,
  /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["'][^"']*?url=([^"'>;\s]+)/i,
  /<meta[^>]+content=["'][^"']*?url=([^"'>;\s]+)["'][^>]*http-equiv=["']?refresh/i
];

const IFRAME_RE = /<iframe\b[^>]*\bsrc=["']([^"']+)["']/gi;

// A VOE a lejátszó beállításait egyetlen base64-szerű stringként, JSON-tömbben
// teszi a HTML-be.  A string maga kódolt (ROT13 + base64 + eltolás), ezért a
// formátumát nem lehet regexszel ellenőrizni – meg kell próbálni dekódolni.
const JSON_SCRIPT_RE = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;

const SAMPLE_MEDIA_RE = /Big_Buck_Bunny|sample\.(?:mp4|m3u8)|preview\.(?:mp4|m3u8)/i;

// DDoS-Guard / Cloudflare kihívás-oldal: ilyenkor a tartalom nem elemezhető,
// ezért a hívó másik tükörrel próbálkozhat.
const CHALLENGE_RE = /(?:ddos-guard|ddosguard|just a moment|cf-challenge|cf_chl_opt|checking your browser|attention required! \| cloudflare|enable javascript and cookies to continue)/i;

function safeUrl(raw) {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function absoluteUrl(raw, base) {
  if (!raw) return '';
  let u = String(raw).trim().replace(/&amp;/g, '&');
  if (u.startsWith('//')) return 'https:' + u;
  if (/^https?:\/\//i.test(u)) return u;
  if (!base) return '';
  try {
    return new URL(u, base).toString();
  } catch {
    return '';
  }
}

function originOf(raw) {
  const u = safeUrl(raw);
  return u ? u.origin : '';
}

function hostOf(raw) {
  const u = safeUrl(raw);
  return u ? u.hostname.replace(/^www\./i, '') : '';
}

// Belső hálózati címek kizárása: a feloldó a HTML-ből kapott URL-eket követi,
// ezért egy rosszindulatú oldal ne tudjon a LAN-ra vagy localhostra kérést indítani.
const PRIVATE_HOST_RE = /^(?:localhost|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|::1|\[::1\])|^172\.(?:1[6-9]|2\d|3[01])\./i;

function isFetchableUrl(rawUrl) {
  const u = safeUrl(rawUrl);
  if (!u) return false;
  if (!/^https?:$/i.test(u.protocol)) return false;
  const host = u.hostname.toLowerCase();
  if (PRIVATE_HOST_RE.test(host)) return false;
  if (/\.(?:local|internal|lan|home\.arpa)$/i.test(host)) return false;
  return true;
}

/** Igaz, ha az oldal DDoS-Guard / Cloudflare kihívás-oldal (nem valódi tartalom). */
function isBlockedPage(html) {
  const body = String(html || '');
  if (!body) return true;
  return CHALLENGE_RE.test(body.slice(0, 4000));
}

/**
 * A VOE JSON payload kiolvasása bármely `<script type="application/json">`
 * blokkból.  Csak akkor fogadja el, ha a dekódolás tényleg lejátszó-adatot ad.
 */
function extractVoePayload(html) {
  const body = String(html || '');
  if (!body || !body.includes('application/json')) return null;
  JSON_SCRIPT_RE.lastIndex = 0;
  let m;
  while ((m = JSON_SCRIPT_RE.exec(body)) !== null) {
    const raw = m[1].trim();
    if (!raw || raw.length < 40) continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const encoded = Array.isArray(parsed) && parsed.length === 1 && typeof parsed[0] === 'string'
      ? parsed[0]
      : (typeof parsed === 'string' ? parsed : '');
    if (!encoded || encoded.length < 40) continue;
    const decoded = decodeVoePayload(encoded);
    if (decoded && typeof decoded === 'object' && (decoded.source || decoded.file || decoded.direct_access_url)) {
      return decoded;
    }
  }
  return null;
}

const PACKER_SIGNATURE_RE = /}\(\s*'([\s\S]*?)',\s*(\d+),\s*(\d+),\s*'([\s\S]*?)'\.split\('\|'\)/;

/**
 * A packer kibontása óvatosan: a `c` (szótár-hossz) a HTML-ből jön, ezért
 * felső korlátot szabunk neki, hogy egy hibás oldal ne pörgessen végtelen ciklust.
 */
function tryUnpackPacker(html) {
  const body = String(html || '');
  const sig = body.match(PACKER_SIGNATURE_RE);
  if (!sig) return null;
  const wordCount = Number(sig[3]);
  if (!Number.isFinite(wordCount) || wordCount <= 0 || wordCount > 20000) return null;
  try {
    return unpackPacker(body);
  } catch {
    return null;
  }
}

/** Az első JS/meta átirányítás célja, vagy üres string. */
function findRedirectTarget(html, baseUrl = '') {
  const body = String(html || '');
  for (const re of REDIRECT_PATTERNS) {
    const m = body.match(re);
    if (!m) continue;
    const target = absoluteUrl(m[1], baseUrl);
    if (target) return target;
  }
  return '';
}

function findIframeSrc(html, pageUrl) {
  const body = String(html || '');
  const pageHost = hostOf(pageUrl);
  IFRAME_RE.lastIndex = 0;
  let m;
  while ((m = IFRAME_RE.exec(body)) !== null) {
    const src = absoluteUrl(m[1], pageUrl);
    if (!src) continue;
    if (/^javascript:/i.test(src)) continue;
    if (hostOf(src) === pageHost) continue;
    return src;
  }
  return '';
}

function findMediaUrl(text) {
  const haystack = String(text || '').replace(/\\\//g, '/');
  const re = /https?:\/\/[^\s"'`<>\\]+\.(?:m3u8|mp4)[^\s"'`<>\\]*/gi;
  const seen = new Set();
  let m;
  while ((m = re.exec(haystack)) !== null) {
    const url = m[0];
    if (seen.has(url)) continue;
    seen.add(url);
    if (SAMPLE_MEDIA_RE.test(url)) continue;
    return url;
  }
  return '';
}

/**
 * Régebbi lejátszók a videó URL-jét sima változóként adják meg
 * (`hls: "…"`, `file: "…"`), néha base64-ben.  Domain-független kiegészítés a
 * packer/payload utáni esetekre.
 */
function findPlayerSourceVar(html) {
  const body = String(html || '');
  // A kulcs lehet idézőjel nélküli objektum-tulajdonság is: `{ hls: "..." }`.
  const re = /(?:^|[^A-Za-z0-9_$])['"]?(hls|file|source|src|video_?url|mp4|playlist)['"]?\s*:\s*['"]([^'"]{16,2048})['"]/gi;
  let m;
  while ((m = re.exec(body)) !== null) {
    let value = m[2].replace(/\\\//g, '/');
    if (!/^https?:\/\//i.test(value)) {
      // Base64-ben tárolt URL (a VOE régi felépítése).
      try {
        value = Buffer.from(value, 'base64').toString('utf8').trim();
      } catch {
        continue;
      }
    }
    if (!/^https?:\/\//i.test(value)) continue;
    if (SAMPLE_MEDIA_RE.test(value)) continue;
    return value;
  }
  return '';
}

/** Az oldal tartalmából nyert feloldási mód (tesztekhez és naplózáshoz). */
function classifyEmbedHtml(html) {
  const body = String(html || '');
  if (!body) return 'empty';
  if (extractVoePayload(body)) return 'voe-payload';
  if (tryUnpackPacker(body)) return 'packer';
  if (findPlayerSourceVar(body)) return 'player-var';
  if (findRedirectTarget(body)) return 'js-redirect';
  if (findIframeSrc(body, 'https://placehold.invalid/')) return 'iframe';
  if (findMediaUrl(body)) return 'media';
  return 'unknown';
}

function qualityFromText(text, isHls) {
  const height = inferHeight(text, isHls ? 1080 : 720);
  return { height, quality: `${height}p` };
}

function mediaStreamObject(mediaUrl, { pageUrl, sourceLabel, customTitle, hosterName, isHls, titleText }) {
  const origin = originOf(pageUrl) || originOf(mediaUrl);
  const headers = { 'User-Agent': UA };
  if (origin) {
    headers.Referer = `${origin}/`;
    headers.Origin = origin;
  }
  const { height, quality } = qualityFromText(titleText || '', isHls);
  const kindLabel = isHls ? 'HLS' : 'MP4';
  return {
    name: `🇭🇺 ${sourceLabel}\n${quality} ${kindLabel}`,
    title: `🎬 ${customTitle || sourceLabel}\n📺 ${quality} ${kindLabel} (${isHls ? 'm3u8' : 'mp4'}) • 🔊 Magyar • 🌐 ${hosterName}`,
    url: mediaUrl,
    playerUrl: pageUrl || mediaUrl,
    quality,
    height,
    isHls: Boolean(isHls),
    hoster: hosterName,
    headers,
    behaviorHints: {
      notWebReady: false,
      proxyHeaders: { request: headers }
    }
  };
}

/**
 * A dekódolt VOE payload → stream-lista.  A payload szerkezete tükrönként
 * ugyanaz (source = HLS, direct_access_url = MP4), ezért domain-független.
 */
function streamsFromVoePayload(payload, { pageUrl, sourceLabel = 'NetMozi', customTitle = '', hosterName = 'VOE' } = {}) {
  const streams = [];
  if (!payload || typeof payload !== 'object') return streams;
  const origin = originOf(pageUrl);
  const headers = { 'User-Agent': UA };
  if (origin) {
    headers.Referer = `${origin}/`;
    headers.Origin = origin;
  }
  const hlsUrl = [payload.source, payload.file, payload.hls].find((u) => typeof u === 'string' && /^https?:\/\//i.test(u));
  if (hlsUrl) {
    streams.push({
      name: `🇭🇺 ${sourceLabel}\n1080p HLS`,
      title: `🎬 ${customTitle || sourceLabel}\n📺 1080p HLS (m3u8) • 🔊 Magyar • 🌐 ${hosterName} Direct`,
      url: hlsUrl,
      playerUrl: pageUrl,
      quality: '1080p',
      height: 1080,
      isHls: true,
      hoster: hosterName,
      headers,
      behaviorHints: {
        notWebReady: false,
        proxyHeaders: { request: headers }
      }
    });
  }
  const mp4Url = typeof payload.direct_access_url === 'string' && /^https?:\/\//i.test(payload.direct_access_url)
    ? payload.direct_access_url
    : '';
  if (mp4Url) {
    streams.push({
      name: `🇭🇺 ${sourceLabel}\n720p MP4`,
      title: `🎬 ${customTitle || sourceLabel}\n📺 Direct MP4 • 🔊 Magyar • 🌐 ${hosterName} Direct`,
      url: mp4Url,
      playerUrl: pageUrl,
      quality: '720p',
      height: 720,
      isHls: false,
      hoster: hosterName,
      headers,
      behaviorHints: {
        notWebReady: false,
        proxyHeaders: { request: headers }
      }
    });
  }
  return streams;
}

async function defaultFetch(url, { clientIp = null, referer = '' } = {}) {
  const headers = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'hu-HU,hu;q=0.9,en;q=0.8'
  };
  if (referer) headers.Referer = referer;
  if (clientIp) {
    headers['X-Forwarded-For'] = clientIp;
    headers['Client-IP'] = clientIp;
    headers['X-Real-IP'] = clientIp;
  }
  try {
    const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(7000) });
    const html = await res.text();
    return { ok: res.ok, status: res.status, finalUrl: res.url || url, html };
  } catch {
    return { ok: false, status: 0, finalUrl: url, html: '' };
  }
}

/**
 * Bármilyen beágyazó-link feloldása tartalom alapján.
 *
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {string} [options.sourceLabel]  pl. „NetMozi”
 * @param {string} [options.customTitle]  a film/epizód címe a streamek feliratához
 * @param {string|null} [options.clientIp]  X-Forwarded-For a régió-korlátos hosterekhez
 * @param {string} [options.hosterName]  felülírja a streameknél megjelenő hoster-nevet
 * @param {Function} [options.fetchImpl]  teszteléshez injektálható fetch
 * @param {Function} [options.onMatch]  visszahívás `(kind, pageUrl)` alakban, ha sikerült feloldani
 * @param {number} [options.maxHops]  JS-átirányítások maximális száma
 * @param {number} [options.depth]  beágyazott iframe-ek maximális mélysége
 * @returns {Promise<Array>} stream-objektumok (üres lista, ha nem oldható fel)
 */
async function resolveEmbedGeneric(rawUrl, options = {}) {
  const {
    sourceLabel = 'NetMozi',
    customTitle = '',
    clientIp = null,
    hosterName = '',
    fetchImpl = defaultFetch,
    maxHops = MAX_REDIRECT_HOPS,
    depth = MAX_IFRAME_DEPTH,
    referer = '',
    onMatch = null,
    onPage = null
  } = options;

  const notify = typeof onMatch === 'function'
    ? (kind, pageUrl) => {
      try { onMatch(kind, pageUrl); } catch { /* a hívó hibája nem állíthatja meg a feloldást */ }
    }
    : () => {};

  let url = absoluteUrl(rawUrl, '');
  if (!url || !isFetchableUrl(url)) return [];

  const visited = new Set();
  let hopsLeft = maxHops;
  let currentReferer = referer;

  while (url && !visited.has(url) && hopsLeft >= 0) {
    visited.add(url);
    const page = await fetchImpl(url, { clientIp, referer: currentReferer });
    if (!page || !page.html) return [];
    const finalUrl = page.finalUrl || url;
    const html = page.html;

    if (typeof onPage === 'function') {
      try { onPage(html, finalUrl); } catch { /* a hívó hibája nem állítja meg a feloldást */ }
    }

    // 1. VOE / VOE-család: JSON payload – tükrönként azonos szerkezet.
    const payload = extractVoePayload(html);
    if (payload) {
      notify('voe', finalUrl);
      return streamsFromVoePayload(payload, {
        pageUrl: finalUrl,
        sourceLabel,
        customTitle,
        hosterName: hosterName || 'VOE'
      });
    }

    // A nem-VOE találatoknál a hoster neve az oldal domainje (domain-lista nélkül
    // is érthető marad a lejátszóban).
    const pageHoster = hosterName || hostOf(finalUrl) || 'Online';

    // 2. Packer-elt lejátszó (Filemoon/Streamwish/Vidmoly stb. mintájára).
    const unpacked = tryUnpackPacker(html);
    if (unpacked) {
      const packedMedia = findMediaUrl(unpacked);
      if (packedMedia) {
        notify('packer', finalUrl);
        return [mediaStreamObject(packedMedia, {
          pageUrl: finalUrl,
          sourceLabel,
          customTitle,
          hosterName: pageHoster,
          isHls: /\.m3u8(?:[?#]|$)/i.test(packedMedia),
          titleText: `${html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || ''} ${packedMedia}`
        })];
      }
    }

    // 2b. Régi lejátszók videó-változója (`hls:`, `file:`, `source:` – néha base64-ben).
    const playerMedia = findPlayerSourceVar(html);
    if (playerMedia) {
      notify('player-var', finalUrl);
      return [mediaStreamObject(playerMedia, {
        pageUrl: finalUrl,
        sourceLabel,
        customTitle,
        hosterName: pageHoster,
        isHls: /\.m3u8(?:[?#]|$)/i.test(playerMedia) || /m3u8/i.test(playerMedia),
        titleText: html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || ''
      })];
    }

    // 3. „Redirecting…” / meta refresh ugróoldal – követjük.
    const redirect = findRedirectTarget(html, finalUrl);
    if (redirect && isFetchableUrl(redirect) && redirect !== finalUrl && !visited.has(redirect)) {
      currentReferer = finalUrl;
      url = redirect;
      hopsLeft -= 1;
      continue;
    }

    // 4. Beágyazott lejátszó iframe.
    const iframeSrc = depth > 0 ? findIframeSrc(html, finalUrl) : '';
    if (iframeSrc && isFetchableUrl(iframeSrc)) {
      const nested = await resolveEmbedGeneric(iframeSrc, {
        ...options,
        referer: finalUrl,
        depth: depth - 1
      });
      if (nested.length) return nested;
    }

    // 5. Közvetlen média-URL az oldalon.
    const media = findMediaUrl(html);
    if (media) {
      notify(/\.m3u8(?:[?#]|$)/i.test(media) ? 'hls' : 'mp4', finalUrl);
      return [mediaStreamObject(media, {
        pageUrl: finalUrl,
        sourceLabel,
        customTitle,
        hosterName: pageHoster,
        isHls: /\.m3u8(?:[?#]|$)/i.test(media),
        titleText: `${html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || ''} ${media}`
      })];
    }

    return [];
  }

  return [];
}

module.exports = {
  UA,
  resolveEmbedGeneric,
  extractVoePayload,
  findRedirectTarget,
  findIframeSrc,
  findMediaUrl,
  findPlayerSourceVar,
  classifyEmbedHtml,
  isBlockedPage,
  isFetchableUrl,
  tryUnpackPacker,
  streamsFromVoePayload,
  mediaStreamObject
};
