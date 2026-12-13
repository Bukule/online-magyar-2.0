const { version: addonVersion } = require('../package.json');
const { getMediaMeta } = require('./utils/meta');
const { searchCatalog, getMeta, HUNGARIAN_CLASSIC_SERIES_IDS } = require('./catalog');
const { CATALOG_DEFINITIONS, getEnabledManifestCatalogs } = require('./catalogs');
const { scrapeVidea } = require('./scrapers/videa');
const { scrapeIndavideo } = require('./scrapers/indavideo');
const { scrapeJobbMintATV } = require('./scrapers/jobbmintatv');
const { scrapeFilmvilag } = require('./scrapers/filmvilag');
const { scrapeDMDAMedia } = require('./scrapers/dmdamedia');
const { scrapeMeseFilm } = require('./scrapers/mesefilm');
const { scrapeFilmezek } = require('./scrapers/filmezek');
const { scrapeHDMozi } = require('./scrapers/hdmozi');
const { scrapeMediaKlikk } = require('./scrapers/mediaklikk');
const { getSubtitles } = require('./subtitles');
const { scrapeNetMozi } = require('./scrapers/netmozi');
const netmoziAuth = require('./netmozi_config');
const { scrapeVideakid } = require('./scrapers/videakid');
const { scrapeSorozatokNet } = require('./scrapers/sorozatok_net');
const { scrapeNarutoKun } = require('./scrapers/narutokun');
const narutoKunAuth = require('./narutokun_config');
const { analyzeCandidate, episodeContradicts } = require('./utils/match');
const sourceStats = require('./source_stats');

const FAST_SCRAPER_IDS = new Set([
  'videa',
  'indavideo',
  'jobbmintatv',
  'filmvilag2',
  'mediaklikk',
  'netmozi',
  'hdmozi',
  'filmezek',
  'mesefilm',
  'videakid',
  'sorozatoknet'
]);

const ALL_SCRAPERS = [
  { id: 'videa', name: 'Videa', fn: scrapeVidea, fast: true },
  { id: 'indavideo', name: 'Indavideo', fn: scrapeIndavideo, fast: true },
  { id: 'jobbmintatv', name: 'JobbMintATV', fn: scrapeJobbMintATV, fast: true, timeoutMs: 6500 },
  { id: 'hdmozi', name: 'HDMozi', fn: scrapeHDMozi, fast: true },
  { id: 'filmvilag2', name: 'Filmvilág2', fn: scrapeFilmvilag, fast: true },
  { id: 'mediaklikk', name: 'MédiaKlikk', fn: scrapeMediaKlikk, fast: true },
  { id: 'netmozi', name: 'NetMozi', fn: scrapeNetMozi, fast: true, timeoutMs: 8000 },
  { id: 'filmezek', name: 'Filmezek', fn: scrapeFilmezek, fast: true },
  { id: 'dmdamedia', name: 'DMDAMedia', fn: scrapeDMDAMedia, fast: false },
  { id: 'mesefilm', name: 'MeseFilm', fn: scrapeMeseFilm, fast: true },
  { id: 'videakid', name: 'Videakid', fn: scrapeVideakid, fast: true, timeoutMs: 2500 },
  { id: 'sorozatoknet', name: 'Sorozatok.net', fn: scrapeSorozatokNet, fast: true },
  { id: 'narutokun', name: 'Naruto-Kun', fn: scrapeNarutoKun, fast: false },

];

const DEFAULT_CONFIG = {
  sources: ALL_SCRAPERS.map(s => s.id),
  catalogs: CATALOG_DEFINITIONS.filter(c => c.defaultEnabled && !c.id.startsWith('hu-live-')).map(c => c.id),
  qualities: ['1080p', '720p', '480p', '360p'],
  subtitles: true,
  maxResults: 25,
  // 0 = minden találat (alapértelmezés). 3 / 5 / 10 = ennyi stream a listában.
  maxStreams: 0
};

const DEFAULT_RENDER_MIGRATION_URL = '';
const DEFAULT_CDN_PUBLIC_BASE = 'https://cdn.jsdelivr.net/gh/Player798xy/nuvio-magyar-http@main/public';
// Ezek a hostok 302-vel egy CDN hostra irányítanak, de a 302 válaszon nincs
// CORS fejléc, ezért a webes/WebView2 lejátszó elakad. Szerveroldalon oldjuk fel.
const REDIRECT_HOSTS = new Set(['videa.hu', 'www.videa.hu', 'videakid.hu', 'www.videakid.hu']);
const redirectResolveCache = new Map();

async function resolveStaticRedirect(url) {
  const cached = redirectResolveCache.get(url);
  if (cached && cached.expires > Date.now()) return cached.final;
  try {
    let current = url;
    for (let hop = 0; hop < 3; hop++) {
      const res = await fetch(current, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(2500)
      });
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        current = new URL(location, current).href;
        continue;
      }
      break;
    }
    if (redirectResolveCache.size > 800) {
      redirectResolveCache.delete(redirectResolveCache.keys().next().value);
    }
    redirectResolveCache.set(url, { final: current, expires: Date.now() + 30 * 60 * 1000 });
    return current;
  } catch {
    return url;
  }
}
const VOD_STREAM_CACHE = new Map();
const INFLIGHT_VOD_SCRAPES = new Map();
const VOD_CACHE_TTL_MS = 60 * 60 * 1000;
const VOD_EMPTY_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_VOD_CACHE = 100;

function isRenderRuntime() {
  return Boolean(
    process.env.RENDER ||
    process.env.RENDER_EXTERNAL_URL ||
    process.env.RENDER_SERVICE_ID
  );
}

function isVercelRuntime() {
  return Boolean(
    process.env.VERCEL ||
    process.env.VERCEL_URL ||
    process.env.VERCEL_ENV
  );
}

function isRemoteCloudRuntime() {
  return Boolean(
    isVercelRuntime() ||
    isRenderRuntime() ||
    process.env.NETMOZI_REMOTE === '1'
  );
}

function getCdnPublicBaseUrl() {
  const custom = String(process.env.ASSET_CDN_URL || '').trim().replace(/\/+$/, '');
  if (custom === 'off' || custom === '0' || custom === 'false') return '';
  if (custom) return custom;
  return isRenderRuntime() ? DEFAULT_CDN_PUBLIC_BASE : '';
}

function rewriteStaticAssetUrl(rawUrl, cdnBase = getCdnPublicBaseUrl()) {
  if (!rawUrl || !cdnBase) return rawUrl;
  const s = String(rawUrl).trim();
  const match = s.match(/^https?:\/\/[^/]+(?:\/p\/[^/]+)?\/((?:tv-posters|tv-backgrounds|tv-logos|channels)\/[^?#\s]+\.png|logo\.png|icon\.png)(?:\?[^#\s]*)?$/i);
  if (!match) return s;
  return `${cdnBase}/${match[1]}`;
}

function rewriteMetaMediaUrls(item, cdnBase = getCdnPublicBaseUrl()) {
  if (!item || !cdnBase || typeof item !== 'object') return item;
  const copy = { ...item };
  if (copy.poster) copy.poster = rewriteStaticAssetUrl(copy.poster, cdnBase);
  if (copy.background) copy.background = rewriteStaticAssetUrl(copy.background, cdnBase);
  if (copy.logo) copy.logo = rewriteStaticAssetUrl(copy.logo, cdnBase);
  return copy;
}

function normalizeMigrationUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function getMigrationTargetUrl(config = {}) {
  const explicit = normalizeMigrationUrl(config.migrationTargetUrl || process.env.MIGRATION_NOTICE_URL || '');
  if (explicit) return explicit;
  return '';
}

function shouldShowVercelMigrationNotice(config = {}) {
  if (isRenderRuntime()) return false;
  const hostUrl = String(config.hostUrl || '').toLowerCase();
  if (hostUrl.includes('.onrender.com')) return false;
  const targetUrl = getMigrationTargetUrl(config);
  if (!targetUrl) return false;
  if (config.previewMigration) return true;
  return Boolean(isVercelRuntime() || hostUrl.includes('.vercel.app'));
}

function getRuntimeNoticeMeta(config = {}) {
  const hostUrl = String(config.hostUrl || '');
  const showMigrationBanner = shouldShowVercelMigrationNotice(config);
  const migrationTargetUrl = showMigrationBanner
    ? getMigrationTargetUrl(config)
    : normalizeMigrationUrl(process.env.MIGRATION_NOTICE_URL);
  const platform = isRenderRuntime() || hostUrl.toLowerCase().includes('.onrender.com')
    ? 'render'
    : ((isVercelRuntime() || hostUrl.toLowerCase().includes('.vercel.app')) ? 'vercel' : 'local');

  return {
    platform,
    showMigrationBanner,
    migrationTargetUrl,
    defaultRenderUrl: ''
  };
}

function buildVercelMigrationNoticeStream(config = {}) {
  const targetOrigin = getMigrationTargetUrl(config);
  const targetHost = targetOrigin.replace(/^https?:\/\//i, '');
  const vercelOrigin = String(config.hostUrl || 'http://127.0.0.1:7000').replace(/\/+$/, '');
  const params = new URLSearchParams();
  if (targetOrigin) {
    params.set('target', targetOrigin);
  }
  if (config.configSlug) {
    params.set('c', config.configSlug);
  }
  const qs = params.toString();
  const qrPageUrl = `${vercelOrigin}/uj-link.html${qs ? `?${qs}` : ''}`;
  const shortQrPath = `${vercelOrigin.replace(/^https?:\/\//i, '')}/uj-link.html`;

  return {
    name: '🟨 ÚJ SZERVER! (VÁLTS)',
    title: [
      '🟨 FIGYELEM: Ez a Vercel szerver hamarosan eléri a havi ingyenes keretet!',
      `👉 Új (korlátlan) Render cím: ${targetHost}/configure`,
      `📱 Telefonos QR-kód és 1-kattintásos telepítés: ${shortQrPath}`,
      '👇 A lejátszáshoz válassz a lenti források közül (ez csak tájékoztató).'
    ].join('\n'),
    externalUrl: qrPageUrl,
    behaviorHints: {
      notWebReady: true
    }
  };
}

function prependVercelNoticeIfNeeded(streams, config = {}) {
  if (!Array.isArray(streams) || streams.length === 0) return [];
  const cloned = streams.map(s => ({ ...s }));
  if (shouldShowVercelMigrationNotice(config)) {
    return [buildVercelMigrationNoticeStream(config), ...cloned];
  }
  return cloned;
}

function getVodCacheKey(type, id, activeScrapers, config) {
  const srcKey = activeScrapers.map(s => s.id).sort().join(',');
  const qualList = config.qualities || config.resolutions || [];
  const qualKey = Array.isArray(qualList) && qualList.length > 0
    ? [...qualList].map(q => String(q).toLowerCase()).sort().join(',')
    : 'all';
  const stageKey = config.stage || 'all';
  const hostScope = isRemoteCloudRuntime() ? 'remote' : (config.clientIp || 'local');
  const strictKey = config.strict ? 'strict' : 'safe';
  // NetMozi fiók: a belépés nélkül (vendég) kapott üres találat ne mérgezze
  // a bejelentkezett felhasználók cache-ét.
  const accountKey = config.netmoziAccount || 'default';
  const narutoKunAccount = activeScrapers.some(scraper => scraper.id === 'narutokun')
    ? narutoKunAuth.getAccount(config.narutoKunAccount)
    : null;
  const narutoKey = narutoKunAccount ? narutoKunAccount.id + ':' + narutoKunAccount.fingerprint : '';
  // A relay-URL-ek a kérés hostját tartalmazzák, ezért hostonként külön cache.
  const hostKey = String(config.hostUrl || 'local').replace(/\/+$/, '').toLowerCase();
  return `${type}|${id}|${srcKey}|${qualKey}|${stageKey}|${hostScope}|${strictKey}|${accountKey}|${narutoKey}|${hostKey}`;
}

function setVodCacheEntry(key, value) {
  if (VOD_STREAM_CACHE.size >= MAX_VOD_CACHE) {
    const oldestKey = VOD_STREAM_CACHE.keys().next().value;
    if (oldestKey !== undefined) VOD_STREAM_CACHE.delete(oldestKey);
  }
  VOD_STREAM_CACHE.set(key, {
    ts: Date.now(),
    data: value
  });
}

function parseBoolFlag(val, fallback = true) {
  if (typeof val === 'boolean') return val;
  if (val === 0 || val === '0') return false;
  if (val === 1 || val === '1') return true;
  const s = String(val || '').trim().toLowerCase();
  if (['false', 'off', 'no', 'ki', 'disabled'].includes(s)) return false;
  if (['true', 'on', 'yes', 'be', 'enabled'].includes(s)) return true;
  return fallback;
}

function normalizeMaxStreams(value) {
  if (value === null || value === undefined || value === '') return 0;
  const raw = String(value).trim().toLowerCase();
  if (['0', 'mind', 'all', 'off', 'korlatlan', 'korlátlan'].includes(raw)) return 0;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(parsed, 100);
}

function parseConfig(configStr, query = {}) {
  const config = {
    sources: [...DEFAULT_CONFIG.sources],
    catalogs: [...DEFAULT_CONFIG.catalogs],
    qualities: [...DEFAULT_CONFIG.qualities],
    subtitles: DEFAULT_CONFIG.subtitles,
    timeoutMs: 6500,
    maxResults: 25,
    maxStreams: DEFAULT_CONFIG.maxStreams,
    // Default: strict.  A stream whose year cannot be verified is not returned,
    // because that is exactly how same-title remakes (e.g. Total Recall
    // 1990/2012) leak into the list.  `?strict=0` / STRICT_MATCH=0 relaxes it.
    strict: parseBoolFlag(process.env.STRICT_MATCH, true)
  };

  if (query.strict !== undefined) {
    config.strict = parseBoolFlag(query.strict, true);
  } else if (query.szigoru !== undefined) {
    config.strict = parseBoolFlag(query.szigoru, true);
  }

  if (query.sources) {
    config.sources = String(query.sources).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  }
  if (query.resolutions || query.qualities) {
    config.qualities = String(query.resolutions || query.qualities).split(',').map(r => r.trim().toLowerCase()).filter(Boolean);
  }
  if (query.catalogs) {
    config.catalogs = String(query.catalogs).split(',').map(c => c.trim()).filter(Boolean);
  }
  if (query.subtitles !== undefined) {
    config.subtitles = parseBoolFlag(query.subtitles, true);
  } else if (query.subs !== undefined) {
    config.subtitles = parseBoolFlag(query.subs, true);
  } else if (query.noSubs !== undefined) {
    config.subtitles = !parseBoolFlag(query.noSubs, false);
  }
  if (query.stage) {
    config.stage = String(query.stage).trim().toLowerCase();
  }
  if (query.previewMigration !== undefined) {
    config.previewMigration = parseBoolFlag(query.previewMigration, false);
  }
  if (query.timeout) {
    const t = parseInt(query.timeout, 10);
    if (!isNaN(t)) config.timeoutMs = t <= 60 ? t * 1000 : t;
  }
  const limitParam = query.maxStreams ?? query.limit ?? query.talalat;
  if (limitParam !== undefined) {
    config.maxStreams = normalizeMaxStreams(limitParam);
  }
  // Linkhez kötött NetMozi fiók azonosítója (a /configure oldal generálja).
  if (query.nm) {
    const nm = String(query.nm).trim();
    if (/^[A-Za-z0-9_-]{4,64}$/.test(nm)) config.netmoziAccount = nm;
  }

  if (typeof query.nk === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(query.nk)) {
    config.narutoKunAccount = query.nk;
  }

  if (!configStr) return config;
  config.configSlug = String(configStr);

  // 1. Base64 / Base64url JSON
  try {
    const decoded = Buffer.from(configStr, 'base64url').toString('utf-8');
    if (decoded.startsWith('{') && decoded.endsWith('}')) {
      const parsed = JSON.parse(decoded);
      const qualities = parsed.qualities || parsed.resolutions;
      if (Array.isArray(parsed.sources) && parsed.sources.length) config.sources = parsed.sources;
      if (Array.isArray(parsed.catalogs) && parsed.catalogs.length) config.catalogs = parsed.catalogs;
      if (Array.isArray(qualities) && qualities.length) config.qualities = qualities;
      if (parsed.subtitles !== undefined) {
        config.subtitles = parseBoolFlag(parsed.subtitles, config.subtitles);
      } else if (parsed.subs !== undefined) {
        config.subtitles = parseBoolFlag(parsed.subs, config.subtitles);
      } else if (parsed.noSubs !== undefined) {
        config.subtitles = !parseBoolFlag(parsed.noSubs, false);
      }
      if (parsed.timeout) {
        const t = parseInt(parsed.timeout, 10);
        if (!isNaN(t)) config.timeoutMs = t <= 60 ? t * 1000 : t;
      }
      if (parsed.strict !== undefined) {
        config.strict = parseBoolFlag(parsed.strict, config.strict);
      }
      if (parsed.nm !== undefined) {
        const nm = String(parsed.nm).trim();
        if (/^[A-Za-z0-9_-]{4,64}$/.test(nm)) config.netmoziAccount = nm;
      }
      if (typeof parsed.nk === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(parsed.nk)) {
        config.narutoKunAccount = parsed.nk;
      }
      if (parsed.maxStreams !== undefined) {
        config.maxStreams = normalizeMaxStreams(parsed.maxStreams);
      } else if (parsed.limit !== undefined) {
        config.maxStreams = normalizeMaxStreams(parsed.limit);
      }
      return config;
    }
  } catch (e) {}

  // 2. Pipe/ampersand delimited key=value (e.g. sources=videa,mediaklikk|res=1080p,720p|timeout=20|cat=...)
  const parts = decodeURIComponent(configStr).split(/[|&;]/);
  for (const part of parts) {
    const [rawKey, rawVal] = part.split(/[=:]/);
    if (!rawKey || !rawVal) continue;
    const key = rawKey.trim().toLowerCase();
    const val = rawVal.trim();
    if (key === 'sources') {
      config.sources = val.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    } else if (key === 'catalogs' || key === 'cat') {
      config.catalogs = val.split(',').map(c => c.trim()).filter(Boolean);
    } else if (key === 'resolutions' || key === 'res' || key === 'qualities') {
      config.qualities = val.split(',').map(r => r.trim().toLowerCase()).filter(Boolean);
    } else if (key === 'subtitles' || key === 'subs') {
      config.subtitles = parseBoolFlag(val, true);
    } else if (key === 'nosubs') {
      config.subtitles = !parseBoolFlag(val, false);
    } else if (key === 'timeout') {
      const t = parseInt(val, 10);
      if (!isNaN(t)) config.timeoutMs = t <= 60 ? t * 1000 : t;
    } else if (key === 'strict' || key === 'szigoru') {
      config.strict = parseBoolFlag(val, config.strict);
    } else if (key === 'maxstreams' || key === 'limit' || key === 'talalatok') {
      config.maxStreams = normalizeMaxStreams(val);
    }
  }

  return config;
}

function getManifest(config = {}) {
  // A Nuvio listájában mindig csak „Online Magyar” jelenjen meg, a
  // forrásszám / minőség / felirat jelzők nélkül.
  const name = 'Online Magyar – Filmek és sorozatok';
  const desc = 'Magyar szinkronos filmek és sorozatok (Videa, Indavideo, HDMozi, Filmvilág2, JobbMintATV, NetMozi, Filmezek, DMDAMedia, MeseFilm, Videakid, Sorozatok.net, Naruto-Kun) szigorú cím-, évszám- és részellenőrzéssel, hogy ne adjon más filmhez tartozó linket. Magyar feliratok.';

  const hostUrl = config.hostUrl || process.env.HOST_URL || 'http://127.0.0.1:7000';

  const supportedIdPrefixes = [
    'tt',
    'tmdb:',
    'tvdb:',
    'kitsu:',
    'mal:',
    'anilist:',
    'anidb:',
    'tvmaze:',
    'mediaklikk:',
    'netmozi:',
    'title:'
  ];

  const resources = [
    {
      name: 'stream',
      types: ['movie', 'series'],
      idPrefixes: supportedIdPrefixes
    },
    {
      name: 'meta',
      types: ['movie', 'series'],
      idPrefixes: ['mediaklikk:', 'netmozi:', 'tmdb:', ...HUNGARIAN_CLASSIC_SERIES_IDS]
    }
  ];

  if (config.subtitles !== false) {
    resources.push({
      name: 'subtitles',
      types: ['movie', 'series'],
      idPrefixes: ['tt', 'tmdb:']
    });
  }

  resources.push({
    name: 'catalog',
    types: ['movie', 'series']
  });

  const cdnBase = getCdnPublicBaseUrl();
  const logoUrl = rewriteStaticAssetUrl(`${hostUrl}/logo.png?v=${addonVersion}`, cdnBase);

  return {
    id: 'org.nuvio.onlinemagyar.vod',
    version: addonVersion,
    name,
    description: desc,
    logo: logoUrl,
    icon: logoUrl,
    background: logoUrl,
    resources,
    types: ['movie', 'series'],
    idPrefixes: supportedIdPrefixes,
    catalogs: getEnabledManifestCatalogs(config.catalogs).filter(c => !c.id.startsWith('hu-live-')),
    behaviorHints: {
      configurable: true,
      configurationRequired: false
    }
  };
}

// Nyelvi címke a Nuvio forráslistájához: magyar szinkron vagy felirat.
function streamLanguageTag(stream) {
  if (!stream) return '';
  const text = [stream.title, stream.name, stream.candidateTitle, stream.langLabel, stream.langType]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (!text) return '';
  if (/felirat|feliratos|\bsub\b|subtitle|💬/.test(text)) return 'Felirat';
  if (/szinkron|\bdub\b|🔊|magyar hang|magyar szinkron/.test(text)) return 'Szinkron';
  if (/\beng\b|eredeti|\boriginal\b|🌐|angol/.test(text)) return 'Eredeti';
  return '';
}

// ---------------------------------------------------------------------------
// Találati limit (config) és videó méret
// ---------------------------------------------------------------------------

// A Nuvio a stream `name` mezőjét félkövéren jeleníti meg, a `title`/description
// sort sima szövegként.  Ezért a méretet a névhez fűzzük: így látható és félkövér.
function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  const gb = value / (1024 ** 3);
  if (gb >= 1) return `${gb.toFixed(gb >= 10 ? 0 : 1).replace('.', ',')} GB`;
  const mb = value / (1024 ** 2);
  return `${Math.max(1, Math.round(mb))} MB`;
}

function parseStreamDurationMinutes(stream, meta) {
  const titleMatch = String(stream?.title || '').match(/(\d{1,3})\s*perc/i);
  if (titleMatch) return parseInt(titleMatch[1], 10);
  if (Number(stream?.duration) > 0) return Math.round(Number(stream.duration) / 60);
  if (Number(meta?.runtimeMinutes) > 0) return Math.round(Number(meta.runtimeMinutes));
  return 0;
}

// Becsült átlagos bitráta a felbontás alapján (bit/s), ha nincs jobb adat.
function estimateBitrateBps(height) {
  const h = Number(height) || 0;
  if (h >= 1080) return 4500000;
  if (h >= 720) return 2500000;
  if (h >= 480) return 1200000;
  return 700000;
}

const SIZE_PROBE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SIZE_PROBE_TIMEOUT_MS = 1000;

async function probeVideoInfo(url, headers = {}, timeoutMs = SIZE_PROBE_TIMEOUT_MS) {
  const requestHeaders = { 'user-agent': SIZE_PROBE_UA, ...(headers || {}) };
  try {
    const head = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      headers: requestHeaders,
      signal: AbortSignal.timeout(timeoutMs)
    });
    const type = String(head.headers.get('content-type') || '').toLowerCase();
    if (type.includes('mpegurl') || type.includes('m3u8')) return { hls: true };
    const length = parseInt(head.headers.get('content-length') || '', 10);
    if (head.ok && Number.isFinite(length) && length > 0 &&
        (type.startsWith('video/') || type.includes('octet-stream'))) {
      return { bytes: length, exact: true };
    }
  } catch {}
  // Egyes CDN-ek tiltják a HEAD-et: 1 bájtos Range kérésből olvassuk a teljes méretet.
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { ...requestHeaders, range: 'bytes=0-0' },
      signal: AbortSignal.timeout(Math.min(1000, timeoutMs))
    });
    const type = String(res.headers.get('content-type') || '').toLowerCase();
    if (type.includes('mpegurl') || type.includes('m3u8')) return { hls: true };
    const contentRange = res.headers.get('content-range') || '';
    const totalMatch = contentRange.match(/\/(\d+)\s*$/);
    if (totalMatch && (type.startsWith('video/') || type.includes('octet-stream'))) {
      return { bytes: parseInt(totalMatch[1], 10), exact: true };
    }
  } catch {}
  return {};
}

async function enrichStreamSizes(streams, meta) {
  if (!Array.isArray(streams) || streams.length === 0) return;
  const timingStart = Date.now();
  await Promise.all(streams.map(async (stream) => {
    try {
      if (!stream || !stream.url || stream.sizeBytes) return;
      const totalMinutes = parseStreamDurationMinutes(stream, meta);
      const rawUrl = String(stream._sizeUrl || stream.url);
      if (!/^https?:\/\//i.test(rawUrl)) return;

      const headers = {
        ...(stream.headers || {}),
        ...(stream.behaviorHints?.proxyHeaders?.request || {})
      };
      const lowerUrl = rawUrl.toLowerCase();
      let bytes = 0;
      let exact = false;

      const hlsLike = /\.m3u8(\?|$)/.test(lowerUrl) || lowerUrl.includes('/proxy/hls');
      if (!hlsLike) {
        // A Videa/Videakid linkek kiterjesztés nélküliek, ezért a Content-Type
        // dönti el, hogy közvetlen videó (pontos méret) vagy HLS (becslés).
        // HLS-nél nem hívunk hálózatot: a becslés gyorsabb és úgyis "~".
        const info = await probeVideoInfo(rawUrl, headers);
        if (info.bytes > 0) {
          bytes = info.bytes;
          exact = true;
        }
      }

      // Ha nincs pontos méret (pl. HLS), a felbontás + hossz alapján becslünk.
      if (!bytes && totalMinutes > 0) {
        bytes = Math.round((estimateBitrateBps(stream.height) / 8) * totalMinutes * 60);
        exact = false;
      }
      if (!bytes || bytes <= 0) return;

      const label = `${exact ? '' : '~'}${formatBytes(bytes)}`;
      stream.sizeBytes = bytes;
      stream.sizeExact = exact;
      stream.sizeLabel = label;

      // A Nuvio saját méret-jelvénye csak pontos értéknél jelenjen meg.
      if (exact) {
        stream.behaviorHints = { ...(stream.behaviorHints || {}), videoSize: bytes };
      }

      const name = String(stream.name || '').trim();
      if (name && !name.includes(label)) {
        stream.name = `${name} • ${label}`;
      }
    } catch {}
  }));
  if (process.env.STREAM_SIZE_TIMING === '1') {
    console.log(`[Size] ${streams.length} stream mérete ${Date.now() - timingStart}ms alatt`);
  }
}

// A Vercel-figyelmeztető sor nem lejátszható (nincs url, csak externalUrl),
// ezért nem foglal helyet a limitből.
function applyStreamLimit(streams, config = {}) {
  if (!Array.isArray(streams)) return [];
  const max = Number(config.maxStreams) || 0;
  if (max <= 0) return streams;
  const notices = [];
  const playable = [];
  for (const stream of streams) {
    if (stream && stream.externalUrl && !stream.url) notices.push(stream);
    else playable.push(stream);
  }
  return [...notices, ...playable.slice(0, max)];
}

const STREAM_SOURCE_LABELS = {
  videa: 'Videa',
  indavideo: 'Indavideo',
  jobbmintatv: 'JobbMintATV',
  filmvilag2: 'Filmvilág2',
  videakid: 'Videakid',
  netmozi: 'NetMozi',
  filmezek: 'Filmezek',
  hdmozi: 'HDMozi',
  dmdamedia: 'DMDAMedia',
  mesefilm: 'MeseKincstár',
  sorozatoknet: 'Sorozatok.net',
  narutokun: 'Naruto-Kun',
  mediaklikk: 'MédiaKlikk'
};

function streamSourceLabel(stream) {
  const key = String(stream?.source || '').toLowerCase();
  if (STREAM_SOURCE_LABELS[key]) return STREAM_SOURCE_LABELS[key];
  const fromName = String(stream?.name || '').split('\n')[0]
    .replace(/^\[HU\]\s*/i, '')
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, '')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .trim();
  const label = fromName.split(/\s{2,}|·|\|/)[0].trim();
  return label || 'Online Magyar';
}

function streamResolutionLabel(stream) {
  const height = Number(stream?.height) || 0;
  if (height > 0) return `${height}p`;
  const match = String(stream?.name || '').match(/(\d{3,4})p/i);
  return match ? `${match[1]}p` : 'ismeretlen';
}

function streamHasHungarianDub(stream) {
  const text = [stream?.name, stream?.title, stream?.langLabel, stream?.langType]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return /szinkron|🔊|magyar hang/.test(text);
}

// Nuvio: a `name` félkövér, a `title` sorai simák.  Három sor:
//   1) Forrás · felbontás
//   2) Cím (év)
//   3) Méret · hossz · Magyar szinkron
function formatStreamCards(streams, meta) {
  if (!Array.isArray(streams)) return;
  const baseTitle = String(meta?.hungarianTitle || meta?.englishTitle || '').trim();
  const year = String(meta?.year || '').trim();
  for (const stream of streams) {
    if (!stream) continue;
    const source = streamSourceLabel(stream);
    const resolution = streamResolutionLabel(stream);
    const warn = stream.yearVerified === false || /⚠️/.test(String(stream.name || '')) ? ' ⚠️ Év?' : '';
    stream.name = `${source} · ${resolution}${warn}`;

    const fallbackTitle = String(stream.title || '').split('\n')[0].trim();
    const titleText = baseTitle || fallbackTitle || source;
    const titleLine = year ? `${titleText} (${year})` : titleText;

    const sizeLabel = stream.sizeLabel || 'Méret nem ismert';
    const minutes = parseStreamDurationMinutes(stream, meta);
    const parts = [sizeLabel];
    if (minutes > 0) parts.push(`${minutes} perc`);
    if (streamHasHungarianDub(stream)) parts.push('Magyar szinkron');
    stream.title = `${titleLine}\n${parts.join(' · ')}`;
  }
}

// A TMDB magyar címébe néha minősítő kerül: "A kiválasztottak (televíziós
// sorozat, 2019)".  Ezt a keresőstringből levágjuk, de csak az ismert
// minősítő mintákat – az olyan jelölőket, mint "(US)", "(UK)", meghagyjuk.
function stripTitleQualifier(rawTitle) {
  let title = String(rawTitle || '').trim();
  if (!title) return '';
  const qualifier = /\s*\((?:film|sorozat|televíziós sorozat|tévésorozat|tv[-\s]?series|tv[-\s]?show|minisorozat|dokumentumfilm|documentary|animációs sorozat|reality[-\s]?show)[^)]*\)\s*$/i;
  title = title.replace(qualifier, '').trim();
  title = title.replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').trim();
  return title;
}

// Ugyanaz a HLS/MP4 forrás gyakran több tokennel, más query-vel érkezik
// (pl. NetMozi /v/ és /e/ linkje).  A query nélküli alap-URL + felbontás
// alapján összevonjuk ezeket, hogy ne legyen 6 egyforma kártya.
function streamBaseKey(stream) {
  try {
    const parsed = new URL(String(stream.url));
    let base = `${parsed.origin}${parsed.pathname}`;
    // A relay URL-ben a valódi forrás a query-ben van; azt bontjuk ki, különben
    // minden relay-elt stream ugyanarra a "/relay" kulcsra esne.
    if (parsed.pathname.includes('/relay')) {
      const inner = parsed.searchParams.get('url');
      if (inner) {
        const innerUrl = new URL(inner);
        base = `${innerUrl.origin}${innerUrl.pathname}`;
      }
    }
    return `${base}|${stream.height || 0}`;
  } catch {
    return String(stream.url || '');
  }
}

function dedupeStreamsByBaseUrl(streams) {
  const seen = new Set();
  const out = [];
  for (const stream of streams) {
    if (!stream || !stream.url) continue;
    const key = streamBaseKey(stream);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(stream);
  }
  return out;
}

async function getStreams(type, rawId, config = {}) {
  let id = rawId || '';
  try {
    id = decodeURIComponent(id);
  } catch (e) {}
  id = id.replace(/\.json$/, '');

  if (type === 'tv' || type === 'channel' || /^(?:onlinestream|mediaklikk)-live-/.test(id)) {
    return { streams: [] };
  }
  if (!id) {
    return { streams: [] };
  }

  // 2. Handle direct MédiaKlikk video tokens & program episode IDs immediately
  if (id.startsWith('mediaklikk:video:') || id.startsWith('mediaklikk:program:')) {
    const streams = await scrapeMediaKlikk({ id, clientIp: config.clientIp });
    if (streams && streams.length > 0) {
      return {
        streams: applyStreamLimit(prependVercelNoticeIfNeeded(streams, config), config)
      };
    }
  }

  let candidateScrapers = ALL_SCRAPERS;
  let timeoutMs = config.timeoutMs || 6500;

  // On remote cloud servers (Vercel, Render), skip strictly IP-bound Self-Host-only scrapers
  if (isRemoteCloudRuntime()) {
    candidateScrapers = candidateScrapers.filter(s => s.id !== 'hdmozi' && s.id !== 'dmdamedia');
    timeoutMs = Math.min(timeoutMs, isVercelRuntime() ? 5200 : 6500);
  }

  if (config.stage === 'fast') {
    candidateScrapers = candidateScrapers.filter(s => FAST_SCRAPER_IDS.has(s.id));
    timeoutMs = Math.min(timeoutMs, 4500);
  }

  const activeScrapers = candidateScrapers.filter(s => {
    if (!config.sources || config.sources.length === 0) return true;
    return config.sources.includes(s.id);
  });

  if (activeScrapers.length === 0) {
    return { streams: [] };
  }

  const vodCacheKey = getVodCacheKey(type, id, activeScrapers, config);
  const cachedEntry = VOD_STREAM_CACHE.get(vodCacheKey);
  if (cachedEntry) {
    const ttl = (cachedEntry.data?.streams?.length || 0) > 0 ? VOD_CACHE_TTL_MS : VOD_EMPTY_CACHE_TTL_MS;
    if (Date.now() - cachedEntry.ts < ttl) {
      return {
        streams: applyStreamLimit(prependVercelNoticeIfNeeded(cachedEntry.data.streams, config), config),
        metaInfo: cachedEntry.data.metaInfo
      };
    }
    VOD_STREAM_CACHE.delete(vodCacheKey);
  }

  if (INFLIGHT_VOD_SCRAPES.has(vodCacheKey)) {
    const sharedResult = await INFLIGHT_VOD_SCRAPES.get(vodCacheKey);
    if (!sharedResult) return { streams: [] };
    return {
      streams: applyStreamLimit(prependVercelNoticeIfNeeded(sharedResult.streams, config), config),
      metaInfo: sharedResult.metaInfo
    };
  }

  const scrapePromise = netmoziAuth.runWithAccount(config.netmoziAccount, () => (async () => {
    // 3. Resolve Hungarian & English metadata from IMDb/TMDB
    const mediaMeta = await getMediaMeta(type, id);
    if (!mediaMeta) {
      return null;
    }
    const meta = { ...mediaMeta, narutoKunAccount: config.narutoKunAccount };
    meta.clientIp = config.clientIp || null;
    meta.hostUrl = config.hostUrl || null;

    // A keresőstringből kivesszük a TMDB-s minősítőt, a teljes címet viszont
    // megtartjuk az ellenőrzéshez (metaTitles).
    const originalHuTitle = meta.hungarianTitle || '';
    const originalEnTitle = meta.englishTitle || '';
    const cleanHuTitle = stripTitleQualifier(originalHuTitle);
    const cleanEnTitle = stripTitleQualifier(originalEnTitle);
    meta.hungarianTitle = cleanHuTitle || originalHuTitle;
    meta.englishTitle = cleanEnTitle || originalEnTitle;
    const fullTitleVariants = [
      cleanHuTitle && cleanHuTitle !== originalHuTitle ? originalHuTitle : '',
      cleanEnTitle && cleanEnTitle !== originalEnTitle ? originalEnTitle : ''
    ].filter(Boolean);

    // Every title we are willing to accept for this item.  Scrapers also use
    // this list in checkPageMetadata() so a page for a sequel/remake is caught.
    const metaTitles = [...new Set([
      meta.hungarianTitle,
      meta.englishTitle,
      ...fullTitleVariants,
      ...(meta.searchTitles || []),
      ...(meta.titles || []),
      ...(meta.originalTitle ? [meta.originalTitle] : [])
    ].map(t => String(t || '').trim()).filter(Boolean))];
    meta.titles = metaTitles;
    const isMovie = type === 'movie' || !meta.season;

    const fastScrapers = activeScrapers.filter(s => s.fast);
    const otherScrapers = activeScrapers.filter(s => !s.fast);
    const allStreams = [];
    // Teljes kérési keret: 10 mp (Vercel: 8 mp), ezen belül a gyors kör 8 mp.
    const hardBudgetMs = isVercelRuntime() ? 8000 : 9500;
    const totalBudgetMs = Math.min(Number(config.totalBudgetMs) || hardBudgetMs, hardBudgetMs);
    const deadlineAt = Date.now() + totalBudgetMs;
    const remainingMs = () => Math.max(400, deadlineAt - Date.now());
    const fastTimeoutMs = Math.min(timeoutMs, isVercelRuntime() ? 5200 : 7000);

    const runScraper = async (scraper, capMs) => {
      const startedAt = Date.now();
      let value = [];
      let error = '';
      let timedOut = false;
      const cap = Math.min(scraper.timeoutMs || capMs, remainingMs());
      if (process.env.STREAM_BUDGET_DEBUG === '1') {
        console.log('[budget]', scraper.id, 'cap=' + cap, 'remaining=' + remainingMs());
      }
      try {
        const timeoutPromise = new Promise(resolve => {
          const timer = setTimeout(() => {
            timedOut = true;
            resolve([]);
          }, cap);
          if (timer.unref) timer.unref();
        });
        value = await Promise.race([scraper.fn(meta), timeoutPromise]);
      } catch (err) {
        error = err && err.message ? err.message : 'error';
      }
      if (timedOut) error = 'timeout';
      if (!Array.isArray(value)) value = [];
      sourceStats.record(scraper.id, { ms: Date.now() - startedAt, count: value.length, error });
      return value;
    };

    const usableFast = fastScrapers.filter(scraper => !sourceStats.shouldSkip(scraper.id));
    const fastResults = await Promise.all(usableFast.map(scraper => runScraper(scraper, fastTimeoutMs)));
    for (const value of fastResults) allStreams.push(...value);

    const QUICK_TRUSTED_SOURCES = new Set([
      'netmozi', 'jobbmintatv', 'filmezek', 'filmvilag2', 'hdmozi',
      'dmdamedia', 'mesefilm', 'sorozatoknet', 'narutokun'
    ]);
    const hasGoodStreams =
      allStreams.filter(s => s.height >= 720 && s.yearVerified !== false && QUICK_TRUSTED_SOURCES.has(s.source)).length >= 2 ||
      allStreams.filter(s => s.yearVerified !== false && QUICK_TRUSTED_SOURCES.has(s.source)).length >= 3;
    const needsSlowSources = !hasGoodStreams ||
      (type === 'movie' && !allStreams.some(s => s.source === 'narutokun' || s.source === 'dmdamedia'));
    if (needsSlowSources && otherScrapers.length > 0 && config.stage !== 'fast' && remainingMs() > 800) {
      const usableSlow = otherScrapers.filter(scraper => !sourceStats.shouldSkip(scraper.id));
      const otherResults = await Promise.all(usableSlow.map(scraper => runScraper(scraper, timeoutMs)));
      for (const value of otherResults) allStreams.push(...value);
    }

    // Deduplicate by stream URL, reject non-direct HTML embed hosters, and apply resolution filter
    const seenUrls = new Set();
    const uniqueStreams = [];
    const activeQualities = config.qualities || config.resolutions;
    const hasQualityFilter = Array.isArray(activeQualities) && activeQualities.length > 0 && activeQualities.length < 4;
    const qualSet = hasQualityFilter ? new Set(activeQualities.map(q => String(q).toLowerCase())) : null;

    const ALWAYS_REJECT_PATTERNS = [
      'frdl.io', 'fredl.ru', 'katfile.', 'uploady.', 'rapidgator.', 'turbobit.',
      'embed.indavideo.hu/player', 'videa.hu/player'
    ];

    const HTML_EMBED_PATTERNS = [
      'filemoon.', 'voe.sx', 'voe.to', 'vidmoly.', 'streamwish.', 'streamruby.', 'rubystream.',
      'dood.', 'd000d.', 'mixdrop.', 'mxdrop.', 'byse', 'vinovo.', 'vidara.', 'luluvdo.', 'luluvid.',
      'vidoza.', 'speedfiles.', 'supervideo.'
    ];

    const rejectedCounts = {};
    const rejectedSamples = [];
    // Sources that resolve a specific item/page (not a blind community upload)
    // may be trusted when the candidate title matches exactly, even if the page
    // does not expose a release year.  Community uploads still need a year.
    const TRUSTED_EXACT_SOURCES = new Set([
      'netmozi', 'jobbmintatv', 'filmezek', 'filmvilag2', 'hdmozi',
      'dmdamedia', 'mesefilm', 'sorozatoknet', 'narutokun'
    ]);

    for (const s of allStreams) {
      if (!s || !s.url || seenUrls.has(s.url)) continue;
      const urlLower = String(s.url).toLowerCase();
      let parsedHost = '';
      let parsedPath = '';
      try {
        const parsed = new URL(s.url);
        parsedHost = parsed.hostname.toLowerCase();
        parsedPath = parsed.pathname.toLowerCase();
      } catch {}

      const isInternalProxy = parsedPath.startsWith('/proxy/hls');
      const isDirectMediaFile = parsedPath.endsWith('.m3u8') || parsedPath.endsWith('.mp4');

      // Reject webpage iframe embed URLs & download landing pages that cause infinite buffering in Nuvio
      if (
        ALWAYS_REJECT_PATTERNS.some(pat => urlLower.includes(pat)) ||
        (!isInternalProxy && !isDirectMediaFile && (
          HTML_EMBED_PATTERNS.some(pat => parsedHost.includes(pat)) ||
          (!urlLower.includes('.mp4') && !urlLower.includes('.m3u8') && !urlLower.includes('videa.hu/static/video/') && !urlLower.includes('videakid.hu/static/video/') && !urlLower.includes('indavideo.hu/') && !urlLower.includes('okcdn.ru') && !urlLower.includes('vkuser') && (parsedPath.includes('/e/') || parsedPath.includes('/embed-')))
        ))
      ) {
        continue;
      }

      if (qualSet) {
        const h = s.height || 0;
        const qStr = String(s.quality || '').toLowerCase();
        const nameStr = String(s.name || '');
        let matches = false;
        if (qualSet.has('1080p') && (h >= 1080 || qStr === '1080p' || nameStr.includes('1080'))) matches = true;
        if (qualSet.has('720p') && ((h >= 720 && h < 1080) || qStr === '720p' || nameStr.includes('720'))) matches = true;
        if (qualSet.has('480p') && ((h >= 480 && h < 720) || qStr === '480p' || nameStr.includes('480'))) matches = true;
        if (qualSet.has('360p') && ((h > 0 && h < 480) || qStr === '360p' || nameStr.includes('360') || nameStr.includes('240'))) matches = true;
        if (!matches) continue;
      }

      // ---------------------------------------------------------------------
      // STRICT CONTENT VERIFICATION
      // A scraper may return a link whose own title belongs to another film
      // (different sequel, remake, "collection" upload, ...).  Never forward
      // such a link to Nuvio.  This is the fix for the "wrong movie" bug.
      // ---------------------------------------------------------------------
      const candidateTitle = String(s.title || '').split('\n')[0].trim() ||
        String(s.candidateTitle || '').trim();

      if (!candidateTitle) {
        rejectedCounts.no_title = (rejectedCounts.no_title || 0) + 1;
        if (config.strict) continue;
        // No title to verify: keep only sources that explicitly verified the
        // page.  Otherwise the link cannot be trusted.
        if (s.yearVerified !== true) continue;
      } else {
        if (s.imdbVerified === true) {
          // A forrás a kért IMDb-azonosítót pontosan egyeztette (pl. a Filmezek
          // MovieCover = tt…): ez erősebb bizonyíték, mint a cím szöveges
          // egyezése, ezért a cím-ellenőrzést kihagyjuk (a cím lehet csonkolt).
          if (!isMovie && episodeContradicts(candidateTitle, meta.season, meta.episode, meta.episodeTitle)) {
            rejectedCounts.episode_mismatch = (rejectedCounts.episode_mismatch || 0) + 1;
            continue;
          }
          s.titleVerified = true;
          s.yearVerified = true;
          // A forrás címe lehet csonkolt/elírt (pl. "Ppponap26cam"); a
          // megjelenítéshez a kért (magyar) címet használjuk.
          const niceTitle = meta.hungarianTitle || meta.englishTitle;
          if (niceTitle) {
            const lines = String(s.title || '').split('\n');
            lines[0] = niceTitle;
            s.title = lines.join('\n');
          }
        } else {
        const verdict = analyzeCandidate(candidateTitle, metaTitles, {
          year: meta.year,
          isSeries: !isMovie
        });

        if (!verdict.ok) {
          rejectedCounts[verdict.reason || 'title_mismatch'] =
            (rejectedCounts[verdict.reason || 'title_mismatch'] || 0) + 1;
          if (rejectedSamples.length < 8) {
            rejectedSamples.push(`${s.source || '?'}: ${candidateTitle}`);
          }
          continue;
        }

        if (!isMovie && episodeContradicts(candidateTitle, meta.season, meta.episode, meta.episodeTitle)) {
          rejectedCounts.episode_mismatch = (rejectedCounts.episode_mismatch || 0) + 1;
          continue;
        }

        // Prefer the year found in the candidate title; it is independent of
        // the per-scraper `yearVerified` flag.
        const titleYearOk = Boolean(verdict.yearEvidence);
        let yearVerified = s.yearVerified === true || titleYearOk;

        const trustedSource = TRUSTED_EXACT_SOURCES.has(String(s.source || '').toLowerCase());
        if (!yearVerified && trustedSource && verdict.score >= 0.95) {
          yearVerified = true;
          s.yearEvidence = 'source_exact_title';
        }

        if (isMovie && meta.year && !yearVerified) {
          rejectedCounts.unverified_year = (rejectedCounts.unverified_year || 0) + 1;
          if (config.strict) continue;
        }

        s.titleVerified = true;
        s.yearVerified = isMovie ? yearVerified : true;
        }
      }

      // Add clear Nuvio stream warning when a video is unverified or from a community upload source
      const cleanName = String(s.name || '').replace(/\s*\[⚠️\s*Év\?\]/g, '').trim();
      const cleanTitle = String(s.title || '').replace(/\s*•\s*⚠️\s*Évszám nincs a címben/g, '').trim();

      if (s.yearVerified === false) {
        s.name = `${cleanName} [⚠️ Év?]`;
        s.title = `${cleanTitle}\n⚠️ A cím egyezik, de az évszám nincs ellenőrizve.`;
      } else {
        s.name = cleanName;
        s.title = cleanTitle;
      }
      // Never include both `title` and `description` on a Stream object:
      // Stremio's Rust engine (stremio-core) defines `#[serde(alias = "title")] pub description: Option<String>`,
      // so sending both `title` and `description` throws `duplicate field 'description'` in serde!
      delete s.description;
      s.url = String(s.url).trim().replace(/\s+/g, '%20');
      const bingeGroup = `hu-stream-${String(s.source || 'vod').toLowerCase().replace(/[^a-z0-9_-]/g, '')}-${s.height || 0}`;
      s.behaviorHints = { notWebReady: false, bingeGroup, ...(s.behaviorHints || {}) };

      seenUrls.add(s.url);
      uniqueStreams.push(s);
    }

    const rejectedTotal = Object.values(rejectedCounts).reduce((a, b) => a + b, 0);
    if (rejectedTotal > 0) {
      console.log(
        `[Verify] ${type}:${id} dropped ${rejectedTotal} candidate(s)`,
        rejectedCounts,
        rejectedSamples.length ? `| e.g. ${rejectedSamples.join(' ; ')}` : ''
      );
    }

    // A Nuvio listájában látszódjon, hogy a forrás magyar szinkronos vagy feliratos.
    for (const s of uniqueStreams) {
      const tag = streamLanguageTag(s);
      if (!tag) continue;
      const name = String(s.name || '');
      if (!name.includes(tag)) s.name = `${name} · ${tag}`;
    }

    // A Videa/Videakid statikus link 302-vel irányít a CDN-re, de a 302-n nincs
    // CORS fejléc, ezért a webes/WebView2 lejátszó elakad. Szerveroldalon
    // feloldjuk, és a végleges (CORS-os) URL-t adjuk tovább.
    //
    // A méret-próbát ugyanekkor futtatjuk (a még eredeti URL-lel), így a két
    // hálózati szakasz nem egymás után, hanem párhuzamosan fut.
    for (const s of uniqueStreams) s._sizeUrl = s.url;

    const redirectPromise = Promise.all(uniqueStreams.map(async (s) => {
      if (!s.url) return;
      let parsed;
      try { parsed = new URL(s.url); } catch { return; }
      if (!REDIRECT_HOSTS.has(parsed.hostname)) return;
      s.url = await resolveStaticRedirect(s.url);
    }));

    // Videó méret: a név sor félkövér a Nuvio listájában, ezért oda kerül.
    await Promise.all([redirectPromise, enrichStreamSizes(uniqueStreams, meta)]);
    for (const s of uniqueStreams) delete s._sizeUrl;

    // Tokenben eltérő, de ugyanarra a fájlra mutató duplikátumok összevonása.
    const dedupedStreams = dedupeStreamsByBaseUrl(uniqueStreams);
    uniqueStreams.length = 0;
    uniqueStreams.push(...dedupedStreams);

    // Háromsoros kártyaszöveg: forrás · felbontás / cím (év) / méret · hossz · szinkron.
    formatStreamCards(uniqueStreams, meta);

    // A fejlécet igénylő forrásokat (OK.ru, Videa stb.) a szerveroldali relay-en
    // keresztül adjuk tovább: a lejátszónak nem kell tiltott fejléceket küldenie,
    // és a szerver IP-je egyezik a CDN által elvárt IP-vel.
    const relayBase = String(config.hostUrl || '').replace(/\/+$/, '');
    if (relayBase) {
      for (const s of uniqueStreams) {
        if (!s.url || s.url.includes('/relay?url=')) continue;
        const headers = s.behaviorHints?.proxyHeaders?.request || s.headers || {};
        const referer = headers.Referer || headers.referer || '';
        if (!referer) continue;
        if (!/^https?:\/\//i.test(s.url)) continue;
        // Az OK.ru CDN a szerveroldali fetch-et 400-zal elutasítja; hagyjuk közvetlenül.
        if (/okcdn\.ru|vkuser\.net/i.test(s.url)) continue;
        s.url = `${relayBase}/relay?url=${encodeURIComponent(s.url)}&ref=${encodeURIComponent(referer)}`;
        if (s.behaviorHints) delete s.behaviorHints.proxyHeaders;
        delete s.headers;
      }
    }

    // Priority sorting: 1. Matched source (e.g. NetMozi if id is netmozi:), 2. Year-verified streams first, 3. Resolution height (1080p -> 720p -> 480p), 4. Direct MP4/MédiaKlikk
    uniqueStreams.sort((a, b) => {
      const isPreferredA = (id.startsWith('netmozi:') && (a.source === 'netmozi' || (a.name && a.name.includes('NetMozi')))) ||
                           (id.startsWith('mediaklikk:') && a.source === 'mediaklikk');
      const isPreferredB = (id.startsWith('netmozi:') && (b.source === 'netmozi' || (b.name && b.name.includes('NetMozi')))) ||
                           (id.startsWith('mediaklikk:') && b.source === 'mediaklikk');
      if (isPreferredA && !isPreferredB) return -1;
      if (isPreferredB && !isPreferredA) return 1;

      const verA = a.yearVerified !== false ? 1 : 0;
      const verB = b.yearVerified !== false ? 1 : 0;
      if (verB !== verA) return verB - verA;
      const heightOf = (s) => {
        if (s.height) return s.height;
        const m = String(s.url || '').match(/[w/](\d{3,4})p/i);
        return m ? parseInt(m[1], 10) : 0;
      };
      const heightA = heightOf(a);
      const heightB = heightOf(b);
      if (heightB !== heightA) return heightB - heightA;
      // Azonos minőségnél a közvetlen (Videa/Videakid/Indavideo) linkek jöjjenek előbb:
      // ezek azonnal indulnak, az OK.ru-s linkek IP-hez kötöttek és lassabban indulnak.
      const rankA = /videa\.hu\/static\/|videakid\.hu\/static\/|indavideo\.hu\//.test(String(a.url || '')) ? 0 : 1;
      const rankB = /videa\.hu\/static\/|videakid\.hu\/static\/|indavideo\.hu\//.test(String(b.url || '')) ? 0 : 1;
      if (rankA !== rankB) return rankA - rankB;
      const isDirectA = a.source === 'mediaklikk' || (a.url && (a.url.includes('videa.hu/static/') || a.url.includes('videakid.hu/static/') || a.url.includes('indavideo.hu/') || (a.url.includes('.mp4') && !a.url.includes('okcdn.ru'))));
      const isDirectB = b.source === 'mediaklikk' || (b.url && (b.url.includes('videa.hu/static/') || b.url.includes('videakid.hu/static/') || b.url.includes('indavideo.hu/') || (b.url.includes('.mp4') && !b.url.includes('okcdn.ru'))));
      if (isDirectA && !isDirectB) return -1;
      if (isDirectB && !isDirectA) return 1;
      return 0;
    });

    const cleanResult = {
      streams: uniqueStreams,
      metaInfo: {
        hungarianTitle: meta.hungarianTitle,
        englishTitle: meta.englishTitle,
        year: meta.year
      }
    };
    setVodCacheEntry(vodCacheKey, cleanResult);
    return cleanResult;
  })());

  INFLIGHT_VOD_SCRAPES.set(vodCacheKey, scrapePromise);
  try {
    const freshResult = await scrapePromise;
    if (!freshResult) return { streams: [] };
    return {
      streams: applyStreamLimit(prependVercelNoticeIfNeeded(freshResult.streams, config), config),
      metaInfo: freshResult.metaInfo
    };
  } finally {
    INFLIGHT_VOD_SCRAPES.delete(vodCacheKey);
  }
}

module.exports = {
  DEFAULT_CONFIG,
  parseConfig,
  getManifest,
  getStreams,
  handleStreamRequest: getStreams,
  searchCatalog,
  getMeta,
  getSubtitles,
  ALL_SCRAPERS,
  getRuntimeNoticeMeta,
  isRemoteCloudRuntime,
  getCdnPublicBaseUrl,
  rewriteStaticAssetUrl,
  rewriteMetaMediaUrls
};
