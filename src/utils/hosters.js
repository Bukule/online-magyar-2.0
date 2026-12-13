const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const fs = require('fs');
const path = require('path');
const { CONFIG_DIR } = require('../netmozi_config');
const { unpackPacker, resolveRpmStream } = require('./crypto_decoders');
const { extractVideaStreams, extractIndavideoStreams } = require('./videa_indavideo');
const { resolveEmbedGeneric, isBlockedPage } = require('./embed_probe');

/**
 * Universal Direct HTTP Stream Unpacker for Hungarian Aggregators
 * Converts embed links (VOE, Filemoon, Streamwish, Vidmoly, OK.ru, Mixdrop, DoodStream, Videa, Indavideo, RPM)
 * into direct `.m3u8` / `.mp4` streams with required Referer/Origin headers.
 */

async function extractVidmoly(embedUrl, sourceLabel = 'Vidmoly', customTitle = '', clientIp = null) {
  const streams = [];
  try {
    let url = embedUrl;
    const wMatch = url.match(/\/w\/([a-zA-Z0-9]+)/);
    if (wMatch) {
      url = `https://vidmoly.biz/embed-${wMatch[1]}.html`;
    } else if (url.includes('/embed-')) {
      url = url.replace(/https?:\/\/[^/]+/, 'https://vidmoly.biz');
    }
    const huIp = clientIp || '185.112.156.1';
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://vidmoly.biz/',
        'X-Forwarded-For': huIp,
        'Client-IP': huIp,
        'X-Real-IP': huIp
      },
      signal: AbortSignal.timeout(6000)
    });
    if (!res.ok) return streams;
    const html = await res.text();

    const m3u8 = html.match(/(https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/i);
    if (m3u8) {
      const reqHeaders = {
        Referer: 'https://vidmoly.biz/',
        Origin: 'https://vidmoly.biz',
        'User-Agent': UA
      };
      streams.push({
        name: `🇭🇺 ${sourceLabel}\n1080p HLS`,
        title: `🎬 ${customTitle || sourceLabel}\n📺 1080p HLS (m3u8) • 🔊 Magyar • 🌐 Vidmoly Direct`,
        url: m3u8[1],
        playerUrl: url,
        quality: '1080p',
        height: 1080,
        isHls: true,
        hoster: 'Vidmoly',
        headers: reqHeaders,
        behaviorHints: {
          notWebReady: false,
          proxyHeaders: { request: reqHeaders }
        }
      });
    }
  } catch (e) {}
  return streams;
}

// A VOE és a mögötte lévő CDN tükrözései futásidőben tanult domainek.  Ha a
// voe.sx DDoS-Guard / Cloudflare kihívást ad, ugyanazzal a sluggal ezeken a
// domaineken próbáljuk újra.  A lista magától bővül, amikor egy új tükör
// először sikeresen feloldódik – ezért tükörváltásnál nem kell kódot írni.
//
// A lista a config-kötetbe mentődik (config/voe-mirrors.json), így a konténer
// újraindítása/újraépítése után is megmarad.  A mentés best-effort: ha a kötet
// csak olvasható, a feloldás akkor is működik (memóriabeli listával).
const learnedVoeMirrors = [];
const MAX_LEARNED_MIRRORS = 12;
const MAX_MIRROR_ATTEMPTS = 4;
const STATIC_VOE_MIRRORS = ['susanexpectcare.com'];
const MIRROR_FILE_NAME = 'voe-mirrors.json';
const MIRROR_CACHE_DISABLED = process.env.VOE_MIRROR_CACHE === '0';
let mirrorCacheLoaded = false;

function hostnameOf(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

function mirrorFilePath() {
  const override = process.env.VOE_MIRROR_FILE;
  if (override && override.trim()) return path.resolve(override.trim());
  return path.join(CONFIG_DIR, MIRROR_FILE_NAME);
}

function isValidMirrorHost(host) {
  const h = String(host || '').trim().toLowerCase();
  if (!h || h.length > 253) return false;
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(h)) return false;
  if (/\.(?:local|internal|lan|localhost)$/.test(h)) return false;
  return true;
}

/** A tanult tükrök betöltése a config-kötetből (egyszer, hibatűrően). */
function loadMirrorCache({ force = false } = {}) {
  if (MIRROR_CACHE_DISABLED) return learnedVoeMirrors;
  if (mirrorCacheLoaded && !force) return learnedVoeMirrors;
  mirrorCacheLoaded = true;
  const file = mirrorFilePath();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[VOE] tükör-lista nem olvasható (${file}): ${err.message}`);
    return learnedVoeMirrors;
  }
  try {
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed.mirrors) ? parsed.mirrors : []);
    // A fájl legutóbb sikeresen használt sorrendben van; a memóriabeli lista
    // elejére a legfrissebb kerül, ezért visszafelé töltjük.
    const hosts = entries
      .map((entry) => (typeof entry === 'string' ? entry : entry && entry.host))
      .filter(isValidMirrorHost)
      .slice(-MAX_LEARNED_MIRRORS);
    for (const host of hosts.reverse()) rememberVoeMirror(host, { persist: false });
    if (learnedVoeMirrors.length > 0) {
      console.log(`[VOE] ${learnedVoeMirrors.length} tanult tükör betöltve (${file})`);
    }
  } catch (err) {
    console.warn(`[VOE] tükör-lista sérült, figyelmen kívül hagyva (${file}): ${err.message}`);
  }
  return learnedVoeMirrors;
}

/** A tanult tükrök mentése a config-kötetbe (atomikus írás, best-effort). */
function saveMirrorCache() {
  if (MIRROR_CACHE_DISABLED) return false;
  const file = mirrorFilePath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      mirrors: learnedVoeMirrors.map((host) => ({ host }))
    }, null, 2) + '\n';
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    console.warn(`[VOE] tükör-lista mentése nem sikerült (${file}): ${err.message}`);
    return false;
  }
}

function rememberVoeMirror(host, { persist = true } = {}) {
  if (!isValidMirrorHost(host)) return;
  const h = String(host).trim().toLowerCase();
  const existing = learnedVoeMirrors.indexOf(h);
  if (existing === 0) return; // már a lista elején van, nincs változás
  if (existing !== -1) learnedVoeMirrors.splice(existing, 1);
  learnedVoeMirrors.unshift(h);
  if (learnedVoeMirrors.length > MAX_LEARNED_MIRRORS) learnedVoeMirrors.length = MAX_LEARNED_MIRRORS;
  if (persist) saveMirrorCache();
}

/** Diagnosztikához: a jelenleg ismert (memóriabeli) tükrök. */
function getLearnedVoeMirrors() {
  loadMirrorCache();
  return [...learnedVoeMirrors];
}

// A VOE-videó azonosítója az URL utolsó út-szegmense: /<slug>, /e/<slug> vagy /d/<slug>.
function voeSlugOf(rawUrl) {
  try {
    const segments = new URL(rawUrl).pathname.split('/').filter(Boolean);
    const last = (segments.pop() || '').replace(/\.html?$/i, '');
    return /^[a-zA-Z0-9]{6,}$/.test(last) ? last : '';
  } catch {
    return '';
  }
}

/**
 * VOE-feloldás domain-lista nélkül.
 *
 * A tükrök (voe.sx, susanexpectcare.com, juliaeachsomeone.com, …) ugyanazt a
 * lejátszó-oldalt adják vissza, ezért a tartalmat nézzük: a beágyazott JSON
 * payloadot dekódolja a `resolveEmbedGeneric`.  Így egy új tükör-domain
 * megjelenése nem igényel módosítást.
 */
async function extractVoe(embedUrl, sourceLabel = 'VOE', customTitle = '', clientIp = null) {
  let matchedKind = '';
  let sawChallenge = false;
  const streams = await resolveEmbedGeneric(embedUrl, {
    sourceLabel,
    customTitle,
    clientIp,
    onMatch: (kind) => { matchedKind = kind; },
    onPage: (html) => { if (isBlockedPage(html)) sawChallenge = true; }
  });
  if (streams.length > 0) {
    if (matchedKind === 'voe') rememberVoeMirror(hostnameOf(embedUrl));
    return streams;
  }

  // Csak akkor próbálunk másik tükröt, ha a kért domain kihívás-oldalt adott
  // (jellemzően a voe.sx adatközponti IP-ről).  Párhuzamosan, max. 4 tükörrel,
  // hogy egy rossz domain ne lassítsa a választ.
  if (!sawChallenge) return [];
  const slug = voeSlugOf(embedUrl);
  if (!slug) return [];
  const currentHost = hostnameOf(embedUrl);
  const candidates = [...learnedVoeMirrors, ...STATIC_VOE_MIRRORS]
    .filter((host) => host && host !== currentHost)
    .slice(0, MAX_MIRROR_ATTEMPTS);
  const attempts = await Promise.all(candidates.map(async (host) => {
    const mirrored = await resolveEmbedGeneric(`https://${host}/${slug}`, { sourceLabel, customTitle, clientIp });
    return mirrored.length > 0 ? { host, streams: mirrored } : null;
  }));
  const hit = attempts.find(Boolean);
  if (!hit) return [];
  rememberVoeMirror(hit.host);
  return hit.streams;
}

async function extractPackerHoster(embedUrl, sourceLabel = 'Stream', customTitle = '', hostName = 'Hoster') {
  const streams = [];
  try {
    const r = await fetch(embedUrl, {
      headers: { 'User-Agent': UA, Referer: embedUrl },
      signal: AbortSignal.timeout(6000)
    });
    if (!r.ok) return streams;
    const html = await r.text();
    const unpacked = unpackPacker(html) || html;
    const origin = new URL(r.url || embedUrl).origin;
    const headers = { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA };

    const m3u8Matches = [...unpacked.matchAll(/(https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*)/gi)];
    const seen = new Set();
    for (const m of m3u8Matches) {
      const u = m[1].replace(/\\+/g, '');
      if (seen.has(u)) continue;
      seen.add(u);
      streams.push({
        name: `🇭🇺 ${sourceLabel}\n1080p`,
        title: `🎬 ${customTitle || sourceLabel}\n📺 HD HLS • 🔊 Magyar • 🌐 ${hostName}`,
        url: u,
        quality: 1080,
        isHls: true,
        headers
      });
    }

    if (streams.length === 0) {
      const mp4Matches = [...unpacked.matchAll(/(https?:\/\/[^\s"'<>\\]+\.mp4[^\s"'<>\\]*)/gi)];
      for (const m of mp4Matches) {
        const u = m[1].replace(/\\+/g, '');
        if (seen.has(u) || u.includes('Big_Buck_Bunny')) continue;
        seen.add(u);
        streams.push({
          name: `🇭🇺 ${sourceLabel}\n720p`,
          title: `🎬 ${customTitle || sourceLabel}\n📺 Direct MP4 • 🔊 Magyar • 🌐 ${hostName}`,
          url: u,
          quality: 720,
          headers
        });
      }
    }
  } catch {}
  return streams;
}

async function extractOkRu(embedUrl, sourceLabel = 'OK.ru', customTitle = '') {
  const streams = [];
  try {
    const url = embedUrl.startsWith('//') ? 'https:' + embedUrl : embedUrl;
    const html = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://ok.ru/' },
      signal: AbortSignal.timeout(6000)
    }).then((r) => r.text());

    const optsMatch = html.match(/data-options="([^"]+)"/i);
    if (!optsMatch) return streams;

    const decodedOpts = optsMatch[1]
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&#39;/g, "'");
    const opts = JSON.parse(decodedOpts);
    const meta = opts?.flashvars?.metadata ? JSON.parse(opts.flashvars.metadata) : null;
    if (!meta) return streams;

    const headers = { Referer: 'https://ok.ru/', Origin: 'https://ok.ru', 'User-Agent': UA };
    const qMap = { ultra: 2160, quad: 1440, full: 1080, hd: 720, sd: 480, low: 360, lowest: 240 };

    if (Array.isArray(meta.videos)) {
      for (const v of meta.videos) {
        if (!v.url) continue;
        const height = qMap[v.name] || 480;
        streams.push({
          name: `🇭🇺 ${sourceLabel}\n${height}p`,
          title: `🎬 ${customTitle || meta.movie?.title || sourceLabel}\n📺 ${height}p MP4 • 🔊 Magyar • 🌐 OK.ru Direct`,
          url: v.url,
          quality: height,
          headers
        });
      }
    } else if (meta.hlsManifestUrl) {
      streams.push({
        name: `🇭🇺 ${sourceLabel}\nHD HLS`,
        title: `🎬 ${customTitle || meta.movie?.title || sourceLabel}\n📺 HD HLS • 🔊 Magyar • 🌐 OK.ru Direct`,
        url: meta.hlsManifestUrl,
        quality: 1080,
        isHls: true,
        headers
      });
    }
    streams.sort((a, b) => b.quality - a.quality);
  } catch {}
  return streams;
}

/**
 * Main dispatcher: Given any embed URL found on a Hungarian streaming site,
 * attempts to resolve direct HTTP streams (`.m3u8` / `.mp4`).
 */
async function resolveAnyEmbed(rawUrl, sourceLabel = 'Magyar', customTitle = '', clientIp = null) {
  if (!rawUrl || typeof rawUrl !== 'string') return [];
  let url = rawUrl.trim();
  if (url.startsWith('//')) url = 'https:' + url;
  if (!url.startsWith('http')) return [];

  const lower = url.toLowerCase();

  if (lower.includes('videa.hu') || lower.includes('videakid.hu')) {
    return extractVideaStreams(url, sourceLabel, customTitle);
  }
  if (lower.includes('indavideo.hu')) {
    return extractIndavideoStreams(url, sourceLabel, customTitle);
  }
  if (lower.includes('rpmstream') || lower.includes('rpmvid') || lower.includes('rpmhub') || lower.includes('rpmshare')) {
    const rpm = await resolveRpmStream(url);
    if (rpm) {
      return [{
        name: `🇭🇺 ${sourceLabel}\n1080p`,
        title: `🎬 ${customTitle || rpm.title || sourceLabel}\n📺 1080p HLS • 🔊 Magyar • 🌐 RPM Direct`,
        url: rpm.url,
        quality: 1080,
        isHls: true,
        headers: rpm.headers
      }];
    }
    return [];
  }
  // A VOE-tükröket (és minden fel nem ismert hostert) a fájl végén, tartalom
  // alapján oldjuk fel – domainlista nélkül, hogy tükörváltásnál ne kelljen
  // kódot módosítani.
  if (lower.includes('ok.ru') || lower.includes('odnoklassniki.ru')) {
    return extractOkRu(url, sourceLabel, customTitle);
  }
  if (lower.includes('vidmoly')) {
    const vidmolyStreams = await extractVidmoly(url, sourceLabel, customTitle, clientIp);
    if (vidmolyStreams.length > 0) return vidmolyStreams;
  }
  if (
    lower.includes('filemoon') ||
    lower.includes('kerapoxy') ||
    lower.includes('streamwish') ||
    lower.includes('wishembed') ||
    lower.includes('vidoza') ||
    lower.includes('speedfiles') ||
    lower.includes('luluvdo') ||
    lower.includes('Goodstream'.toLowerCase()) ||
    lower.includes('supervideo')
  ) {
    const hostDomain = new URL(url).hostname.replace(/^www\./, '');
    return extractPackerHoster(url, sourceLabel, customTitle, hostDomain);
  }

  // Direct .m3u8 or .mp4 URL
  if (/\.m3u8(\?|$)/i.test(lower)) {
    const origin = new URL(url).origin;
    return [{
      name: `🇭🇺 ${sourceLabel}\nHD HLS`,
      title: `🎬 ${customTitle || sourceLabel}\n📺 HLS Stream • 🔊 Magyar`,
      url,
      quality: 1080,
      isHls: true,
      headers: { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA }
    }];
  }
  const { resolveExtraNetMoziHoster } = require('./netmozi_hosters');
  const extraStreams = await resolveExtraNetMoziHoster(url, sourceLabel, customTitle);
  if (extraStreams !== null && extraStreams.length > 0) {
    return extraStreams;
  }

  if (/\.mp4(\?|$)/i.test(lower)) {
    const origin = new URL(url).origin;
    const reqHeaders = { Referer: `${origin}/`, Origin: origin, 'User-Agent': UA };
    return [{
      name: `🇭🇺 ${sourceLabel}\n720p MP4`,
      title: `🎬 ${customTitle || sourceLabel}\n📺 Direct MP4 • 🔊 Magyar`,
      url,
      playerUrl: url,
      quality: '720p',
      height: 720,
      isHls: false,
      headers: reqHeaders,
      behaviorHints: {
        notWebReady: false,
        proxyHeaders: { request: reqHeaders }
      }
    }];
  }

  // Tartalom-alapú, domain-független feloldás: VOE-család (bármelyik tükör),
  // packer-elt lejátszó, „Redirecting…” ugróoldal, beágyazott iframe vagy
  // közvetlen média-URL.  Ez az ág azért van a végén, mert minden korábbi
  // ismert feloldó gyorsabb; viszont új hoster/tükör esetén is működik.
  try {
    const generic = await extractVoe(url, sourceLabel, customTitle, clientIp);
    if (generic && generic.length > 0) return generic;
  } catch (e) {}

  return [];
}

// Indításkor betöltjük a config-kötetből a korábban tanult tükröket.
loadMirrorCache();

module.exports = {
  extractVidmoly,
  extractVoe,
  extractPackerHoster,
  extractOkRu,
  resolveAnyEmbed,
  getLearnedVoeMirrors,
  // Diagnosztikához/teszthez: a perzisztens tükör-lista kezelése.
  voeMirrorStore: {
    file: () => mirrorFilePath(),
    load: (opts) => loadMirrorCache(opts),
    save: () => saveMirrorCache(),
    list: () => getLearnedVoeMirrors(),
    remember: (host) => rememberVoeMirror(host),
    reset: () => { learnedVoeMirrors.length = 0; mirrorCacheLoaded = false; }
  }
};
