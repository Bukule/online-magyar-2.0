const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('node:crypto');
const pkg = require('./package.json');
const buildCommit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(process.env.BUILD_COMMIT || '')
  ? process.env.BUILD_COMMIT
  : 'unknown';
const { createBoundedCache } = require('./src/cache');
const {
  getManifest,
  handleStreamRequest,
  parseConfig: parseAddonConfig,
  getSubtitles,
  ALL_SCRAPERS,
  getRuntimeNoticeMeta,
  getCdnPublicBaseUrl,
  rewriteStaticAssetUrl,
  rewriteMetaMediaUrls
} = require('./src/addon');
const { searchCatalog, getMeta, HUNGARIAN_CLASSIC_SERIES_IDS } = require('./src/catalog');
const { getWeeklyRotationSeed } = require('./src/catalogs');
const { getMediaMeta, getSeriesEpisodes } = require('./src/utils/meta');
const netmoziAuth = require('./src/netmozi_config');
const narutoKunAuth = require('./src/narutokun_config');
const {
  loginNarutoKun, getNarutoKunStatus, rememberNarutoKunSession, invalidateNarutoKunSession
} = require('./src/scrapers/narutokun');
const { getNetMoziStatus, ensureNetMoziLogin, invalidateNetMoziSession } = require('./src/scrapers/netmozi');
const {
  recordRequestMetric,
  isAuthorizedStatsRequest,
  getStatsSnapshot,
  exportStatsBackup,
  importStatsBackup,
  renderStatsHtml
} = require('./src/stats');

// A tanult VOE-tükrök betöltése induláskor a config-kötetből.  Erre azért van
// itt szükség, mert a hosters modult egyébként csak az első VOE-feloldás
// töltené be – így viszont a naplóban rögtön látszik, hogy visszatöltődtek-e.
try {
  require('./src/utils/hosters').getLearnedVoeMirrors();
} catch (err) {
  console.warn('[VOE] tükör-lista betöltése nem sikerült:', err && err.message);
}

const app = express();
const PORT = process.env.PORT || 7000;

// Prevent unexpected upstream disconnects or pipe errors from crashing the server
process.on('uncaughtException', (err) => {
  console.warn('[Server Warning] Uncaught exception:', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.warn('[Server Warning] Unhandled rejection:', reason);
});

// Enable CORS for Stremio & Nuvio Web/Mobile clients (full wildcard header support)
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: '*'
}));
app.options('*', cors());

// Diagnosztikai kérésnapló (csak REQUEST_LOG=1 esetén, teszt konténerhez).
if (process.env.REQUEST_LOG === '1') {
  app.use((req, res, next) => {
    if (!req.path.includes('/stream/') && !req.path.includes('/meta/')) return next();
    const startedAt = Date.now();
    res.on('finish', () => {
      console.log(`[req] ${req.method} ${req.originalUrl} -> ${res.statusCode} ${Date.now() - startedAt}ms`);
    });
    next();
  });
}

const LEGACY_PUBLIC_HOSTS = new Set([
  'nuvio-magyar-http.onrender.com',
  'nuvio-magyar-http.vercel.app'
]);

const GITHUB_REPO_URL = 'https://github.com/Player798xy/nuvio-magyar-http';
const VERCEL_CLONE_URL = 'https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FPlayer798xy%2Fnuvio-magyar-http';

function getNormalizedRequestHost(req) {
  return String(req.headers['x-forwarded-host'] || req.get('host') || '')
    .split(',')[0]
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '');
}

function isLegacyAuthorPublicHost(req) {
  if (process.env.PUBLIC_SHUTDOWN === '1') return true;
  if (process.env.ALLOW_LEGACY_PUBLIC_HOST === '1') return false;
  if (process.env.RENDER_SERVICE_ID === 'srv-dbtghautlv9c73fajam0') return true;
  if (String(process.env.RENDER_EXTERNAL_URL || '').toLowerCase().includes('nuvio-magyar-http.onrender.com')) return true;
  if (String(process.env.VERCEL_PROJECT_PRODUCTION_URL || '').toLowerCase() === 'nuvio-magyar-http.vercel.app') return true;
  const host = getNormalizedRequestHost(req);
  if (LEGACY_PUBLIC_HOSTS.has(host)) return true;
  return host.startsWith('nuvio-magyar-http-') && host.endsWith('.vercel.app');
}

function buildPublicShutdownHtml() {
  return `<!DOCTYPE html>
<html lang="hu">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Nyilvános szerver leállítva — Magyar Streaming Pro</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #070707; color: #ececec; display: grid; place-items: center; min-height: 100vh; padding: 20px; }
    .card { max-width: 620px; background: #121212; border: 1px solid #2b2b2b; border-radius: 12px; padding: 28px; line-height: 1.55; }
    h1 { font-size: 22px; margin: 0 0 12px; color: #ff6b6b; }
    p { margin: 0 0 14px; color: #c8c8c8; font-size: 15px; }
    strong { color: #ffffff; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 18px; }
    a.btn { display: inline-block; padding: 10px 16px; border-radius: 7px; font-weight: 700; font-size: 14px; text-decoration: none; }
    .btn-vercel { background: #ffffff; color: #050505; }
    .btn-gh { background: #10b981; color: #032016; }
  </style>
</head>
<body>
  <main class="card">
    <h1>⛔ Nyilvános szerver véglegesen leállítva</h1>
    <p>
      A fejlesztő a továbbiakban <strong>nem hosztol nyilvános szervert</strong> (a publikus Render és Vercel linkek megszűntek).
    </p>
    <p>
      A kód nyílt forráskódú (MIT): <strong>bárki szabadon nyithat magának saját ingyenes Vercelt</strong>, vagy futtathatja otthon saját gépen / Dockerrel a GitHub repóból.
    </p>
    <p style="font-size:13.5px;color:#9a9a9a">
      <strong>English:</strong> Public hosting has been permanently discontinued. Anyone is free to deploy their own private Vercel instance or self-host via Docker/Node.js from GitHub.
    </p>
    <div class="actions">
      <a class="btn btn-vercel" href="${VERCEL_CLONE_URL}" target="_blank" rel="noopener">▲ Saját Vercel indítása (1 kattintás)</a>
      <a class="btn btn-gh" href="${GITHUB_REPO_URL}" target="_blank" rel="noopener">GitHub &amp; Docker Útmutató →</a>
    </div>
  </main>
</body>
</html>`;
}

function isVercelRequest(req) {
  if (process.env.RENDER || process.env.RENDER_EXTERNAL_URL || process.env.RENDER_SERVICE_ID) return false;
  const host = getNormalizedRequestHost(req);
  return Boolean(process.env.VERCEL || process.env.VERCEL_URL || host.includes('.vercel.app'));
}

// Block author's retired public hosts while allowing private user-hosted / own Vercel forks
app.use((req, res, next) => {
  if (isLegacyAuthorPublicHost(req)) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');

    if (req.path === '/api/health') {
      return res.json({
        status: 'discontinued',
        publicHosting: false,
        version: pkg.version || '2.7.0',
        github: GITHUB_REPO_URL,
        timestamp: new Date().toISOString()
      });
    }

    if (req.path === '/manifest.json' || req.path.endsWith('/manifest.json')) {
      return res.json({
        id: 'hu.nuvio.magyar.streams',
        version: pkg.version || '2.7.0',
        name: 'Magyar Streaming Pro [Nyilvános szerver leállítva]',
        description: `A publikus hosztolás megszűnt. Nyiss saját ingyenes Vercel vagy Docker példányt: ${GITHUB_REPO_URL}`,
        logo: `${GITHUB_REPO_URL}/raw/main/public/logo.png`,
        resources: ['stream'],
        types: ['movie', 'series', 'tv'],
        catalogs: [],
        behaviorHints: { configurable: false, configurationRequired: false }
      });
    }

    if (req.path.includes('/stream/')) {
      return res.json({
        streams: [{
          name: '⛔ Nyilvános szerver leállítva',
          title: [
            'A fejlesztő többé nem hosztol nyilvános szervert.',
            'Szabadon nyithatsz saját ingyenes Vercelt vagy Docker szervert:',
            GITHUB_REPO_URL
          ].join('\n'),
          externalUrl: GITHUB_REPO_URL,
          behaviorHints: { notWebReady: true }
        }]
      });
    }

    if (
      req.path.endsWith('.json') ||
      req.path.startsWith('/catalog/') ||
      req.path.includes('/catalog/') ||
      req.path.startsWith('/meta/') ||
      req.path.includes('/meta/') ||
      req.path.startsWith('/subtitles/') ||
      req.path.includes('/subtitles/') ||
      req.path.startsWith('/api/')
    ) {
      return res.status(410).json({
        error: 'Public hosting discontinued. Deploy your own Vercel or self-host instance.',
        github: GITHUB_REPO_URL,
        deployVercel: VERCEL_CLONE_URL
      });
    }

    if (req.path === '/robots.txt') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.send('User-agent: *\nDisallow: /\n');
    }

    return res.status(410).type('html').send(buildPublicShutdownHtml());
  }

  const accessKey = String(process.env.ACCESS_KEY || '').trim();
  if (accessKey) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (req.path !== '/api/health') {
      const expectedPrefix = `/p/${accessKey}`;
      const hasExactPrefix = req.path === expectedPrefix || req.path.startsWith(`${expectedPrefix}/`);
      if (!hasExactPrefix) {
        return res.status(404).type('text/plain').send('Not Found');
      }
      req._privatePrefix = expectedPrefix;
      const remainder = req.url.slice(expectedPrefix.length);
      req.url = remainder.startsWith('/') ? remainder : (remainder.startsWith('?') ? `/${remainder}` : `/${remainder}`);
    }
  }

  if (req.path === '/uj-link' || req.path === '/uj-link.html' || req.path === '/tamogatas' || req.path === '/tamogatas.html') {
    res.setHeader('X-Robots-Tag', 'noindex, follow');
  } else if (isVercelRequest(req) && (req.path === '/' || req.path === '/configure' || req.path.endsWith('/configure'))) {
    res.setHeader('X-Robots-Tag', 'noindex, follow');
  }

  // Offload heavy static PNG TV artwork & icons on cloud runtimes to jsDelivr CDN
  const cdnBase = getCdnPublicBaseUrl();
  if (cdnBase && req.method === 'GET') {
    const assetMatch = req.path.match(/^\/((?:tv-posters|tv-backgrounds|tv-logos|channels)\/[a-zA-Z0-9._-]+\.png|logo\.png|icon\.png)$/i);
    if (assetMatch && fs.existsSync(path.join(__dirname, 'public', assetMatch[1]))) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.redirect(302, `${cdnBase}/${assetMatch[1]}`);
    }
  }

  res.on('finish', () => {
    recordRequestMetric({ req, res, clientIp: getClientIp(req) });
  });
  next();
});

// Serve static landing & configuration page + logos + channel icons (index: false lets private prefix rewriter handle /)
const liveOnlyPath = /^\/(?:api\/live(?:\/|$)|hls\/live(?:\/|$)|(?:playlist|tv)\.(?:m3u8?|xspf)$|(?:channels|tv-poster|tv-background|tv-logo|tv-posters|tv-backgrounds|tv-logos)\/|live_(?:stream_speed_benchmark|tv_1080p_audit)\.xlsx$)/i;
app.use((req, res, next) => {
  if (liveOnlyPath.test(req.path)) return res.sendStatus(404);
  next();
});
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  etag: true,
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
    }
  }
}));

// Explicit static routes for Vercel Serverless compatibility
app.get('/logo.png', (req, res) => {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'logo.png'));
});

app.get('/icon.png', (req, res) => {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'icon.png'));
});

app.get('/logo.svg', (req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'logo.svg'));
});

app.get('/favicon.ico', (req, res) => {
  res.setHeader('Content-Type', 'image/x-icon');
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'favicon.ico'));
});

/**
 * Helper to parse optional configuration from URL segment or query string
 */
function parseConfig(configParam, query = {}) {
  return parseAddonConfig(configParam, query);
}

/**
 * Helper to resolve public Host URL from request
 */
function getHostUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || `127.0.0.1:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}${req._privatePrefix || ''}`;
}

/**
 * Extracts real client IP from Vercel / Reverse Proxy headers
 */
function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) {
    const ip = String(xff).split(',')[0].trim().replace(/^::ffff:/, '');
    if (ip && ip !== '127.0.0.1' && ip !== '::1') return ip;
  }
  const realIp = (req.headers['x-real-ip'] || '').replace(/^::ffff:/, '').trim();
  if (realIp && realIp !== '127.0.0.1' && realIp !== '::1') return realIp;
  return null;
}

// 1. Default Manifest Route
app.get('/manifest.json', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'public, max-age=21600, s-maxage=43200, stale-while-revalidate=86400');
  const config = parseConfig(null, req.query);
  config.hostUrl = getHostUrl(req);
  res.json(getManifest(config));
});

// 2. Configured Manifest Route (/:config/manifest.json)
app.get('/:config/manifest.json', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'public, max-age=21600, s-maxage=43200, stale-while-revalidate=86400');
  const config = parseConfig(req.params.config, req.query);
  config.hostUrl = getHostUrl(req);
  res.json(getManifest(config));
});

/**
 * Ensures strict Stremio stremio-core MetaPreview schema compliance
 * Never allows null posters, numeric releaseInfo, or missing id/type/name
 */
function sanitizeMetaPreview(item, defaultType = 'movie') {
  if (!item || !item.id || !item.name) return null;
  const id = String(item.id).trim();
  const name = String(item.name).trim();
  const type = String(item.type || defaultType).trim();
  if (!id || !name || !type) return null;

  const yearVal = item.releaseInfo || item.year;
  const releaseInfo = yearVal ? String(yearVal).trim() : undefined;

  let poster = item.poster ? String(item.poster).trim() : null;
  if (poster && (!poster.startsWith('http://') && !poster.startsWith('https://'))) {
    poster = null;
  }
  if (!poster && id.startsWith('tt')) {
    poster = `https://images.metahub.space/poster/medium/${id}/img`;
  }

  let background = item.background ? String(item.background).trim() : null;
  if (background && (!background.startsWith('http://') && !background.startsWith('https://'))) {
    background = null;
  }
  if (!background && poster) {
    background = poster;
  }

  const meta = {
    id,
    type,
    name
  };

  if (poster) meta.poster = poster;
  if (background) meta.background = background;
  if (item.logo) meta.logo = String(item.logo);
  if (item.description) meta.description = String(item.description);
  if (releaseInfo) {
    meta.releaseInfo = releaseInfo;
    meta.year = releaseInfo;
  }
  if (item.imdbRating) meta.imdbRating = String(item.imdbRating);
  if (item.posterShape) meta.posterShape = item.posterShape;
  if (item.genres && Array.isArray(item.genres)) meta.genres = item.genres.map(String);
  if (item.behaviorHints && typeof item.behaviorHints === 'object') meta.behaviorHints = item.behaviorHints;

  return meta;
}

// Pre-serialized HTTP catalog response cache (24h browse / weekly rotation key + 304 ETag hits)
const CATALOG_BROWSE_CACHE_MS = 24 * 60 * 60 * 1000;
const CATALOG_SEARCH_CACHE_MS = 30 * 60 * 1000;
const CATALOG_EMPTY_CACHE_MS = 2 * 60 * 1000;
const CATALOG_RESPONSE_CACHE = createBoundedCache({ maxEntries: 80, ttlMs: CATALOG_BROWSE_CACHE_MS });

// 3. Catalog Routes (Enables searching and browsing Hungarian movies/series in Nuvio & Stremio)
function isLiveRequest(type, id = '') {
  return ['tv', 'channel'].includes(type) || /^(?:hu-live-|(?:mediaklikk|onlinestream)-live-)/i.test(id);
}

async function handleCatalog(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  const { type, id } = req.params;
  const cleanId = (id || '').replace(/\.json$/, '');
  if (isLiveRequest(type, cleanId)) return res.status(404).json({ metas: [] });
  const extraStr = (req.params.extra || '').replace(/\.json$/, '');

  let searchQuery = req.query.search || '';
  let skip = parseInt(req.query.skip || '0', 10) || 0;

  if (extraStr) {
    const params = new URLSearchParams(extraStr);
    if (params.has('search')) {
      searchQuery = params.get('search');
    } else if (extraStr.startsWith('search=')) {
      searchQuery = decodeURIComponent(extraStr.slice('search='.length).split('&')[0]);
    }
    if (params.has('skip')) {
      skip = parseInt(params.get('skip'), 10) || 0;
    } else if (extraStr.includes('skip=')) {
      const m = extraStr.match(/skip=(\d+)/);
      if (m) skip = parseInt(m[1], 10) || 0;
    }
  }

  const cdnBase = getCdnPublicBaseUrl();
  const hostUrl = getHostUrl(req);
  const normSearch = String(searchQuery || '').trim().toLowerCase();
  const cacheHostKey = cdnBase ? `cdn:${cdnBase}` : `host:${hostUrl}`;
  const weekSeed = getWeeklyRotationSeed();
  const respCacheKey = `${type}:${cleanId}:${skip}:${normSearch}:w${weekSeed}:${cacheHostKey}`;

  try {
    const entry = await CATALOG_RESPONSE_CACHE.getOrLoad(
      respCacheKey,
      async () => {
        const rawMetas = await searchCatalog(type, searchQuery, cleanId, { skip, search: searchQuery, hostUrl });
        const metas = (rawMetas || [])
          .map(m => sanitizeMetaPreview(m, type))
          .filter(Boolean)
          .map(m => rewriteMetaMediaUrls(m, cdnBase));
        const json = JSON.stringify({ metas });
        const etag = `W/"${crypto.createHash('sha1').update(json).digest('hex').slice(0, 16)}"`;
        const cacheControl = metas.length === 0
          ? 'public, max-age=120, s-maxage=300'
          : (normSearch
              ? 'public, max-age=1800, s-maxage=7200, stale-while-revalidate=86400'
              : 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800');
        return { json, etag, cacheControl, count: metas.length };
      },
      {
        ttlMs: (val) => (val?.count > 0 ? (normSearch ? CATALOG_SEARCH_CACHE_MS : CATALOG_BROWSE_CACHE_MS) : CATALOG_EMPTY_CACHE_MS),
        shouldCache: (val) => Boolean(val && typeof val.json === 'string')
      }
    );

    res.setHeader('Cache-Control', entry.cacheControl);
    res.setHeader('ETag', entry.etag);
    const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
    if (ifNoneMatch && (ifNoneMatch === entry.etag || ifNoneMatch.replace(/^W\//, '') === entry.etag.replace(/^W\//, ''))) {
      return res.status(304).end();
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.send(entry.json);
  } catch (err) {
    console.error('[Server] Catalog error:', err);
    res.json({ metas: [] });
  }
}

app.get(['/catalog/:type/:id.json', '/catalog/:type/:id'], handleCatalog);
app.get(['/catalog/:type/:id/:extra.json', '/catalog/:type/:id/:extra'], handleCatalog);
app.get(['/:config/catalog/:type/:id.json', '/:config/catalog/:type/:id'], handleCatalog);
app.get(['/:config/catalog/:type/:id/:extra.json', '/:config/catalog/:type/:id/:extra'], handleCatalog);

// 4. Meta Route (Provides episode lists and details for Hungarian series/movies)
async function handleMeta(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  const { type, prefix } = req.params;
  const combinedId = prefix ? `${prefix}/${req.params.id || ''}` : (req.params.id || '');
  let rawId = combinedId.replace(/\.json$/, '');
  try {
    rawId = decodeURIComponent(rawId);
  } catch (e) {}

  if (isLiveRequest(type, rawId)) return res.status(404).json({ meta: null });

  // Offload standard IMDb tt... metadata directly to Cinemeta (0 bytes JSON + 0 outbound scraper traffic)
  const imdbBaseMatch = rawId.match(/^(tt\d+)(?::\d+:\d+)?$/i);
  if (imdbBaseMatch && !HUNGARIAN_CLASSIC_SERIES_IDS.has(imdbBaseMatch[1])) {
    const cinemetaType = type === 'series' ? 'series' : 'movie';
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=604800');
    return res.redirect(302, `https://v3-cinemeta.strem.io/meta/${cinemetaType}/${imdbBaseMatch[1]}.json`);
  }

  try {
    const metaObj = await getMeta(type, rawId, getHostUrl(req));
    if (metaObj) {
      const m = metaObj.meta ? { ...metaObj.meta } : { ...metaObj };
      if (!m.id) m.id = rawId;
      if (!m.type) m.type = type;
      if (m.releaseInfo !== undefined && m.releaseInfo !== null) {
        m.releaseInfo = String(m.releaseInfo);
      }
      if (m.poster && !String(m.poster).startsWith('http')) delete m.poster;
      if (m.background && !String(m.background).startsWith('http')) delete m.background;
      if (Array.isArray(m.videos)) {
        m.videos = m.videos.map(v => {
          const cleanV = { ...v };
          cleanV.title = String(cleanV.title || cleanV.name || 'Epizód');
          // Stremio Rust engine (stremio-core) defines `#[serde(alias = "name")] pub title: String` on Video.
          // Having both `title` and `name` causes serde to fail with `duplicate field 'title'`!
          delete cleanV.name;
          delete cleanV.number;
          if (cleanV.season !== undefined) cleanV.season = Math.max(1, Number(cleanV.season) || 1);
          if (cleanV.episode !== undefined) cleanV.episode = Math.max(1, Number(cleanV.episode) || 1);
          if (!cleanV.released) {
            const sNum = cleanV.season || 1;
            const epNum = cleanV.episode || 1;
            cleanV.released = new Date(Date.UTC(2020, (sNum - 1) % 12, Math.min(28, epNum), 12, 0, 0)).toISOString();
          }
          return cleanV;
        });
      }
      res.setHeader('Cache-Control', 'public, max-age=7200, s-maxage=86400, stale-while-revalidate=604800');
      return res.json({ meta: rewriteMetaMediaUrls(m, getCdnPublicBaseUrl()) });
    }
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=300');
    res.json({ meta: null });
  } catch (err) {
    console.error('[Server] Meta error:', err);
    res.json({ meta: null });
  }
}

app.get(['/meta/:type/:id.json', '/meta/:type/:id'], handleMeta);
app.get(['/meta/:type/:prefix/:id.json', '/meta/:type/:prefix/:id'], handleMeta);
app.get(['/:config/meta/:type/:id.json', '/:config/meta/:type/:id'], handleMeta);
app.get(['/:config/meta/:type/:prefix/:id.json', '/:config/meta/:type/:prefix/:id'], handleMeta);

// 4b. Subtitles Routes (Hungarian OpenSubtitles v3 + TMDB->IMDb Bridge)
async function handleSubtitles(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  const configParam = req.params.config || req.query.config || null;
  const config = parseConfig(configParam, req.query);
  if (config.subtitles === false) {
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
    return res.json({ subtitles: [] });
  }

  const { type, id } = req.params;
  let cleanId = String(id || '').replace(/\.json$/i, '');
  try {
    cleanId = decodeURIComponent(cleanId);
  } catch {}

  try {
    const subtitles = await getSubtitles(type, cleanId);
    res.setHeader(
      'Cache-Control',
      subtitles.length > 0
        ? 'public, max-age=3600, s-maxage=21600, stale-while-revalidate=86400'
        : 'public, max-age=300, s-maxage=900'
    );
    res.json({ subtitles });
  } catch (err) {
    console.error('[Server] Subtitles error:', err);
    res.json({ subtitles: [] });
  }
}

const subtitleRoutes = [
  '/subtitles/:type/:id.json',
  '/subtitles/:type/:id',
  '/subtitles/:type/:id/:extra.json',
  '/subtitles/:type/:id/:extra'
];
const configuredSubtitleRoutes = [
  '/:config/subtitles/:type/:id.json',
  '/:config/subtitles/:type/:id',
  '/:config/subtitles/:type/:id/:extra.json',
  '/:config/subtitles/:type/:id/:extra'
];
app.get(subtitleRoutes, handleSubtitles);
app.get(configuredSubtitleRoutes, handleSubtitles);

// 5. Default and Configured Stream Routes (/stream/:type/:id.json)
async function handleStream(req, res) {
  try {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    const { config: configParam, type, prefix } = req.params;
    let rawId = prefix ? `${prefix}/${req.params.id || ''}` : (req.params.id || '');
    let cleanId = rawId.replace(/\.json$/, '');
    try {
      cleanId = decodeURIComponent(cleanId);
    } catch (e) {}

    const config = parseConfig(configParam, req.query);
    config.hostUrl = getHostUrl(req);
    config.clientIp = getClientIp(req);
    if (isLiveRequest(type, cleanId)) return res.status(404).json({ streams: [] });
    const result = await handleStreamRequest(type, cleanId, config);
    const cleanStreams = (result.streams || []).map(s => {
      const copy = { ...s };
      // Stremio Rust engine (stremio-core) defines `#[serde(alias = "title")] pub description: Option<String>` on Stream.
      // Having both `title` and `description` causes serde to fail with `duplicate field 'description'`!
      if (copy.title && copy.description) {
        delete copy.description;
      }
      return copy;
    });

    res.locals.statStreamType = 'stream_vod';
    if (result.metaInfo && (result.metaInfo.hungarianTitle || result.metaInfo.englishTitle)) {
      const mTitle = result.metaInfo.hungarianTitle || result.metaInfo.englishTitle;
      const mYear = result.metaInfo.year ? ` (${result.metaInfo.year})` : '';
      res.locals.statLabel = `${mTitle}${mYear}`;
    }

    if (config.previewMigration || config.narutoKunAccount || cleanStreams.some(stream => stream.source === 'narutokun')) {
      res.setHeader('Cache-Control', 'no-store');
    } else if (cleanStreams.length === 0) {
      res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=120, stale-while-revalidate=300');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=600, s-maxage=1800, stale-while-revalidate=3600');
    }

    if (process.env.REQUEST_LOG === '1') {
      console.log(`[stream] ${type} ${cleanId} -> ${cleanStreams.length} stream`);
    }
    res.json({ streams: cleanStreams });
  } catch (err) {
    console.error('[Server] Stream error:', err);
    res.json({ streams: [] });
  }
}

const streamRoutes = [
  '/stream/:type/:id.json',
  '/stream/:type/:id',
  '/stream/:type/:prefix/:id.json',
  '/stream/:type/:prefix/:id'
];
const configuredStreamRoutes = [
  '/:config/stream/:type/:id.json',
  '/:config/stream/:type/:id',
  '/:config/stream/:type/:prefix/:id.json',
  '/:config/stream/:type/:prefix/:id'
];
app.get(streamRoutes, handleStream);
app.get(configuredStreamRoutes, handleStream);

// 7. Live TV HLS Master Playlist Rewriter (Orders 1080p Full HD first so Nuvio starts in 1080p)

// 7b. Zero-Proxy Redirect Endpoint (legacy /proxy/hls URLs redirect directly with 0 server transfer)
app.all(['/proxy/hls.m3u8', '/proxy/hls'], (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).send('Method Not Allowed');
  }

  const targetUrl = String(req.query.url || '').trim();
  if (!/^https?:\/\//i.test(targetUrl)) {
    return res.status(400).send('#EXTM3U\n#EXT-X-ERROR: Missing or invalid url param\n');
  }

  return res.redirect(302, targetUrl);
});

// 7c. NetMozi relay: szerveroldali HLS/MP4 proxy gyorsítótárral. A cloudwindow CDN
// lassan indul, ezért a szegmenseket a szerver tölti le és a LAN-ról azonnal adja.
const RELAY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const relayCache = new Map();
let relayCacheBytes = 0;
const RELAY_TTL_MS = 10 * 60 * 1000;
const RELAY_MAX_BYTES = 192 * 1024 * 1024;

async function relayFetchCached(target, referer) {
  const cached = relayCache.get(target);
  if (cached && cached.expires > Date.now()) return cached;
  const headers = { 'user-agent': RELAY_UA };
  if (referer) headers.referer = referer;
  const upstream = await fetch(target, { headers, redirect: 'follow', signal: AbortSignal.timeout(30000) });
  const type = upstream.headers.get('content-type') || '';
  const buffer = Buffer.from(await upstream.arrayBuffer());
  const entry = { status: upstream.status, type, buffer, expires: Date.now() + RELAY_TTL_MS };
  relayCache.set(target, entry);
  relayCacheBytes += buffer.length;
  while (relayCacheBytes > RELAY_MAX_BYTES && relayCache.size > 1) {
    const [key, value] = relayCache.entries().next().value;
    relayCache.delete(key);
    relayCacheBytes -= value.buffer.length;
  }
  return entry;
}

app.get('/relay', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();
  const target = String(req.query.url || '').trim();
  const referer = String(req.query.ref || '').trim();
  if (!/^https?:\/\//i.test(target)) return res.status(400).send('#EXTM3U\n#EXT-X-ERROR: bad url\n');
  try {
    const headers = { 'user-agent': RELAY_UA };
    if (referer) headers.referer = referer;
    if (req.headers.range) headers.range = req.headers.range;
    const upstream = await fetch(target, { headers, redirect: 'follow', signal: AbortSignal.timeout(30000) });
    const type = (upstream.headers.get('content-type') || '').toLowerCase();
    // Az OK.ru (és társai) m3u8-at adhat nak extension nélkül is: a content-type dönt.
    const isPlaylist = /mpegurl/.test(type) || /\.m3u8(?:[?#]|$)/i.test(target);
    if (isPlaylist) {
      const text = await upstream.text();
      if (!text.trimStart().startsWith('#EXTM3U')) {
        return res.status(502).send('#EXTM3U\n#EXT-X-ERROR: not a playlist\n');
      }
      relayCache.set(target, { status: 200, type: 'application/vnd.apple.mpegurl', buffer: Buffer.from(text, 'utf8'), expires: Date.now() + RELAY_TTL_MS });
      const base = new URL(target);
      const origin = `${req.protocol}://${req.get('host')}`;
      const rewritten = text.split('\n').map(line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return line;
        let absolute;
        try { absolute = new URL(trimmed, base).href; } catch (e) { return line; }
        return `${origin}/relay?url=${encodeURIComponent(absolute)}&ref=${encodeURIComponent(referer)}`;
      }).join('\n');
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      return res.send(rewritten);
    }
    if (/\.(ts|m4s)(?:[?#]|$)/i.test(target)) {
      const buffer = Buffer.from(await upstream.arrayBuffer());
      relayCache.set(target, { status: 200, type: type || 'video/mp2t', buffer, expires: Date.now() + RELAY_TTL_MS });
      res.setHeader('content-type', type || 'video/mp2t');
      res.setHeader('content-length', buffer.length);
      return res.end(buffer);
    }
    res.status(upstream.status);
    res.setHeader('content-type', type || 'application/octet-stream');
    for (const name of ['content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    return res.end();
  } catch (e) {
    return res.status(502).send('relay error');
  }
});

// 8. Episodes API for Season/Episode selector
app.get('/api/episodes', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const id = (req.query.id || '').trim();
  if (!id) return res.status(400).json({ error: 'Missing id param' });
  if (isLiveRequest(null, id)) return res.status(404).json({ meta: null });
  try {
    let targetId = id;
    if (!id.startsWith('tt') && !id.startsWith('tmdb:') && !id.startsWith('mediaklikk:') && !id.startsWith('netmozi:') && !id.startsWith('tvdb:')) {
      const seriesResults = await searchCatalog('series', id);
      const cleanQ = id.toLowerCase().trim();
      const best = (seriesResults || []).find(s => s.name.toLowerCase().includes(cleanQ)) || seriesResults?.[0];
      if (best && best.id) {
        targetId = best.id;
      }
    }
    const data = await getSeriesEpisodes(targetId);
    if (data) {
      res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800');
      return res.json(data);
    }
    res.json({ meta: null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function scoreSearchRelevance(itemTitle, query, itemId = '') {
  if (!itemTitle || !query) return 0;
  const normTitle = (itemTitle || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const normQuery = query.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  let baseScore = 0;
  if (normTitle === normQuery) baseScore = 1000;
  else if (normTitle.startsWith(normQuery)) baseScore = 500;
  else if (normTitle.includes(normQuery)) baseScore = 300;
  else {
    const cleanT = normTitle.replace(/[^a-z0-9]/g, '');
    const cleanQ = normQuery.replace(/[^a-z0-9]/g, '');
    if (cleanT === cleanQ) baseScore = 1000;
    else if (cleanT.includes(cleanQ)) baseScore = 850;
    else if (cleanQ.includes(cleanT)) baseScore = 750;
    else {
      let fusedBonus = 0;
      if (cleanQ.includes('hoho') && cleanT.includes('hoho')) fusedBonus += 300;
      if (cleanQ.includes('horgasz') && cleanT.includes('horgasz')) fusedBonus += 500;
      if (fusedBonus > 0) return fusedBonus;

      const queryWords = normQuery.split(/\s+/).filter(w => w.length > 1);
      if (queryWords.length === 0) return 0;

      let matchedWords = 0;
      for (const w of queryWords) {
        if (normTitle.includes(w)) matchedWords++;
      }

      if (matchedWords === queryWords.length) {
        baseScore = 200 + (matchedWords * 25);
      } else {
        baseScore = matchedWords * 10;
      }
    }
  }

  if (itemId && itemId.startsWith('tt')) {
    baseScore += 50;
  }

  return baseScore;
}

// 9. Search API for web landing page
app.get('/api/search', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=1800, s-maxage=7200, stale-while-revalidate=86400');
  const query = req.query.q || '';
  const filterType = req.query.type;
  const sendCdnResults = (items) => {
    const cdnBase = getCdnPublicBaseUrl();
    return res.json({ results: cdnBase ? (items || []).map(m => rewriteMetaMediaUrls(m, cdnBase)) : items });
  };
  try {
    if (isLiveRequest(filterType)) return res.json({ results: [] });
    if (filterType === 'movie') {
      const results = await searchCatalog('movie', query);
      return sendCdnResults(results);
    }
    if (filterType === 'classics') {
      const results = await searchCatalog('series', query, 'hu-mediaklikk-classics');
      return sendCdnResults(results);
    }
    if (filterType === 'series') {
      const results = await searchCatalog('series', query);
      return sendCdnResults(results);
    }

    const [movieResults, seriesResults] = await Promise.all([
      searchCatalog('movie', query),
      searchCatalog('series', query)
    ]);

    if (!query) {
      const topPicks = [
        seriesResults.find(x => x.id === 'tt0154077'),
        seriesResults.find(x => x.id === 'tt0861751'),
        movieResults.find(x => x.id === 'tt0179955'),
        movieResults.find(x => x.id === 'tt0121403'),
        seriesResults.find(x => x.id === 'tt0129719'),
        seriesResults.find(x => x.id === 'tt0056789'),
        movieResults.find(x => x.id === 'tt0131636'),
        seriesResults.find(x => x.id === 'tt8111088'),
        movieResults.find(x => x.id === 'tt0257290'),
        seriesResults.find(x => x.id === 'tt0136650'),
      ].filter(Boolean);

      const seen = new Set(topPicks.map(x => x.id));
      const combined = [...topPicks];
      for (const item of [...seriesResults, ...movieResults]) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          combined.push(item);
        }
      }
      return sendCdnResults(combined);
    }

    const seen = new Set();
    const combined = [];
    for (const item of [...seriesResults, ...movieResults]) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        combined.push(item);
      }
    }
    if (query) {
      combined.sort((a, b) => scoreSearchRelevance(b.name, query, b.id) - scoreSearchRelevance(a.name, query, a.id));
    }
    sendCdnResults(combined);
  } catch (err) {
    res.status(500).json({ error: err.message, results: [] });
  }
});

// 10. Diagnostic & Live Test API for the web landing page
app.get('/api/test', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  let id = (req.query.id || 'tt0179955').trim();
  const typeParam = req.query.type;
  if (isLiveRequest(typeParam, id)) return res.status(404).json({ streams: [] });
  const reqSeason = req.query.season ? parseInt(req.query.season, 10) : null;
  const reqEpisode = req.query.episode ? parseInt(req.query.episode, 10) : null;
  const config = parseConfig(null, req.query);
  config.hostUrl = getHostUrl(req);
  config.clientIp = getClientIp(req);

  const startMs = Date.now();

  let matchedItem = null;
  if (!id.startsWith('tt') && !id.startsWith('tmdb:') && !id.startsWith('mediaklikk:') && !id.startsWith('netmozi:') && !id.startsWith('tvdb:')) {
    try {
      const [movies, series] = await Promise.all([
        typeParam === 'series' ? Promise.resolve([]) : searchCatalog('movie', id),
        typeParam === 'movie' ? Promise.resolve([]) : searchCatalog('series', id)
      ]);
      const cleanId = id.toLowerCase().trim();
      const exactMovie = (movies || []).find(m => m.name.toLowerCase().includes(cleanId));
      const exactSeries = (series || []).find(s => s.name.toLowerCase().includes(cleanId));

      matchedItem = typeParam === 'series'
        ? (exactSeries || series?.[0])
        : typeParam === 'movie'
        ? (exactMovie || movies?.[0])
        : (exactMovie || exactSeries || movies?.[0] || series?.[0]);

      if (matchedItem) {
        id = matchedItem.id;
      }
    } catch (e) {}
  }

  const isSeries = typeParam === 'series' ||
    (matchedItem && matchedItem.type === 'series') ||
    (id.includes(':') && !id.startsWith('mediaklikk:program:')) ||
    id.startsWith('mediaklikk:program:') ||
    id.startsWith('netmozi:series:');

  let seriesBaseId = null;
  let targetSeason = reqSeason || 1;
  let targetEpisode = reqEpisode || 1;

  if (isSeries) {
    if (id.startsWith('mediaklikk:program:')) {
      const parts = id.split(':');
      if (parts.length >= 5) {
        seriesBaseId = parts.slice(0, parts.length - 2).join(':');
        targetSeason = reqSeason || parseInt(parts[parts.length - 2], 10) || 1;
        targetEpisode = reqEpisode || parseInt(parts[parts.length - 1], 10) || 1;
      } else {
        seriesBaseId = id;
      }
      id = `${seriesBaseId}:${targetSeason}:${targetEpisode}`;
    } else if (id.startsWith('netmozi:series:')) {
      const parts = id.split(':');
      seriesBaseId = `netmozi:series:${parts[2]}`;
      if (parts.length >= 5 && /^\d+$/.test(parts[3]) && /^\d+$/.test(parts[4])) {
        targetSeason = reqSeason || parseInt(parts[3], 10) || 1;
        targetEpisode = reqEpisode || parseInt(parts[4], 10) || 1;
      }
      id = `${seriesBaseId}:${targetSeason}:${targetEpisode}`;
    } else if (id.startsWith('tt') || id.startsWith('tmdb:') || id.startsWith('tvdb:')) {
      const parts = id.split(':');
      seriesBaseId = parts[0];
      if (id.startsWith('tmdb:')) seriesBaseId = `tmdb:${parts[1]}`;
      if (id.startsWith('tvdb:')) seriesBaseId = `tvdb:${parts[1]}`;
      if (parts.length >= 3 && /^\d+$/.test(parts[parts.length - 2]) && /^\d+$/.test(parts[parts.length - 1])) {
        targetSeason = reqSeason || parseInt(parts[parts.length - 2], 10) || 1;
        targetEpisode = reqEpisode || parseInt(parts[parts.length - 1], 10) || 1;
      }
      id = `${seriesBaseId}:${targetSeason}:${targetEpisode}`;
    } else {
      seriesBaseId = id.split(':')[0];
      id = `${seriesBaseId}:${targetSeason}:${targetEpisode}`;
    }
  }

  const type = isSeries ? 'series' : (typeParam || 'movie');
  try {
    const [result, seriesMeta] = await Promise.all([
      handleStreamRequest(type, id, config),
      isSeries && seriesBaseId ? getSeriesEpisodes(seriesBaseId) : Promise.resolve(null)
    ]);
    const durationMs = Date.now() - startMs;
    const seriesEpisodes = seriesMeta ? {
      id: seriesBaseId,
      name: seriesMeta.name,
      seasons: seriesMeta.seasons,
      currentSeason: targetSeason,
      currentEpisode: targetEpisode
    } : null;

    res.json({
      ...result,
      queryId: id,
      matchedItem,
      seriesEpisodes,
      durationMs
    });
  } catch (err) {
    res.status(500).json({ error: err.message, streams: [] });
  }
});

// 11. Provider Diagnostic / Tester Endpoint
app.get('/api/provider-test', async (req, res) => {
  const providerId = (req.query.provider || '').toLowerCase().trim();
  const rawTitle = (req.query.title || 'Macskafogó').trim();
  const type = req.query.type || 'movie';
  const season = req.query.season ? parseInt(req.query.season, 10) : null;
  const episode = req.query.episode ? parseInt(req.query.episode, 10) : null;
  const clientIp = getClientIp(req);

  const scraper = ALL_SCRAPERS.find(s => s.id === providerId);
  if (!scraper) {
    return res.status(400).json({
      ok: false,
      error: `Ismeretlen szolgáltató: ${providerId}`,
      available: ALL_SCRAPERS.map(s => s.id)
    });
  }

  const t0 = Date.now();
  try {
    const meta = {
      hungarianTitle: rawTitle,
      englishTitle: rawTitle,
      searchTitles: [rawTitle],
      narutoKunAccount: parseConfig(null, req.query).narutoKunAccount,
      type,
      season,
      episode,
      hostUrl: getHostUrl(req),
      clientIp
    };

    const streams = await Promise.race([
      scraper.fn(meta),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Időtúllépés (15s)')), 15000))
    ]);

    const durationMs = Date.now() - t0;
    res.json({
      ok: true,
      provider: scraper.id,
      name: scraper.name,
      title: rawTitle,
      count: (streams || []).length,
      durationMs,
      streams: streams || []
    });
  } catch (err) {
    const durationMs = Date.now() - t0;
    res.json({
      ok: false,
      provider: scraper.id,
      name: scraper.name,
      title: rawTitle,
      count: 0,
      durationMs,
      error: err.message,
      streams: []
    });
  }
});

// Runtime & Migration Metadata API (used by configurator & /uj-link migration page)
app.get('/api/runtime-info', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const cfg = parseConfig(null, req.query);
  cfg.hostUrl = getHostUrl(req);
  if (cfg.previewMigration) {
    res.setHeader('Cache-Control', 'no-store');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400');
  }
  res.json(getRuntimeNoticeMeta(cfg));
});

// Static Migration & Ko-fi TV QR Pages
app.get(['/uj-link', '/uj-link.html'], (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, follow');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'uj-link.html'));
});

app.get(['/tamogatas', '/tamogatas.html'], (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800');
  res.sendFile(path.join(__dirname, 'public', 'tamogatas.html'));
});

// SEO: robots.txt & sitemap.xml for private / custom self-hosted deployments
app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
  if (isVercelRequest(req)) {
    return res.send('User-agent: *\nDisallow: /\n');
  }
  const hostUrl = getHostUrl(req);
  res.send(`User-agent: *\nAllow: /\n\nSitemap: ${hostUrl}/sitemap.xml\n`);
});

app.get('/sitemap.xml', (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
  if (isVercelRequest(req)) {
    res.setHeader('X-Robots-Tag', 'noindex, follow');
  }
  const hostUrl = getHostUrl(req);
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${hostUrl}/</loc>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>${hostUrl}/configure</loc>
    <changefreq>weekly</changefreq>
    <priority>0.9</priority>
  </url>
</urlset>
`);
});

// Private Usage Statistics Dashboard & JSON API (/api/stats)
app.get('/api/sources', (req, res) => {
  try {
    res.json({ sources: require('./src/source_stats').snapshot() });
  } catch (e) {
    res.status(500).json({ sources: [], error: e.message });
  }
});

app.get('/api/stats', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  if (!isAuthorizedStatsRequest(req)) {
    return res.status(401).json({ error: 'Unauthorized (invalid or missing STATS_KEY)' });
  }

  try {
    const snapshot = await getStatsSnapshot();
    const wantsHtml = req.query.format === 'html' || (req.query.format !== 'json' && String(req.headers.accept || '').includes('text/html'));
    if (wantsHtml) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(renderStatsHtml(snapshot, String(req.query.key || '')));
    }
    res.json(snapshot);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Download full anonymous stats backup JSON
app.get('/api/stats/backup', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  if (!isAuthorizedStatsRequest(req)) {
    return res.status(401).json({ error: 'Unauthorized (invalid or missing STATS_KEY)' });
  }

  const backup = exportStatsBackup();
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="nuvio-stats-backup-${backup.dayKey}.json"`);
  res.send(JSON.stringify(backup, null, 2));
});

// Restore previously saved stats backup JSON (strictly requires configured STATS_KEY)
app.post('/api/stats/import', express.json({ limit: '512kb' }), (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  const configuredKey = String(process.env.STATS_KEY || '').trim();
  if (!configuredKey) {
    return res.status(403).json({ error: 'Set STATS_KEY environment variable before importing stats backups' });
  }
  if (!isAuthorizedStatsRequest(req)) {
    return res.status(401).json({ error: 'Unauthorized (invalid STATS_KEY)' });
  }

  try {
    const restored = importStatsBackup(req.body);
    res.json(restored);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// NetMozi belépés a config menüből
//
// A /configure oldalon megadott NetMozi fiók a konténer config/netmozi.json
// fájljába kerül.  Kétféle hatókör:
//   - link  : csak az adott manifest link használja (a config `nm` mezője),
//   - shared: a konténer közös fiókja, minden linkhez.
// Így több felhasználó is használhatja ugyanazt a konténert a saját NetMozi
// fiókjával, illetve egy közös fiókkal is működhet a megosztott link.
// ---------------------------------------------------------------------------
function isPrivateNetworkAddress(rawIp) {
  const ip = String(rawIp || '').replace(/^::ffff:/, '').replace(/^\[|\]$/g, '');
  if (!ip) return false;
  if (ip === '::1' || ip === '127.0.0.1' || ip === 'localhost') return true;
  if (/^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true; // Tailscale / CGNAT
  if (/^(fc|fd|fe80)/i.test(ip)) return true; // IPv6 ULA / link-local
  return false;
}

function isTrustedConfigRequest(req, allowRemote = process.env.NETMOZI_CONFIG_ALLOW_REMOTE === '1') {
  if (allowRemote) return true;
  const origin = String(req.headers.origin || '');
  if (origin) {
    try {
      if (new URL(origin).host !== String(req.headers.host || '')) return false;
    } catch (_) {
      return false;
    }
  }
  const remote = (req.socket && (req.socket.remoteAddress || req.socket.localAddress)) || req.ip || '';
  return isPrivateNetworkAddress(remote);
}

function rejectUntrustedConfigRequest(res) {
  res.status(403).json({
    error: 'A NetMozi beállítás csak a helyi hálózatról (LAN/loopback) módosítható. Távoli eléréshez állítsd be a NETMOZI_CONFIG_ALLOW_REMOTE=1 környezeti változót.'
  });
  return false;
}

app.get('/api/netmozi/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const rawId = typeof req.query.id === 'string' ? req.query.id.trim() : '';
  if (rawId && !/^[A-Za-z0-9_-]{4,64}$/.test(rawId)) {
    return res.status(400).json({ error: 'Érvénytelen fiók-azonosító.' });
  }
  return res.json(getNetMoziStatus(rawId || undefined));
});

app.post('/api/netmozi/login', express.json({ limit: '8kb' }), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (!isTrustedConfigRequest(req)) return rejectUntrustedConfigRequest(res);

  const body = req.body || {};
  const user = String(body.user || body.username || '').trim();
  const pass = typeof body.pass === 'string' ? body.pass : String(body.password || '');
  // Böngészőből átvett munkamenet-süti (a NetMozi login reCAPTCHA-s, ezért ez
  // a legmegbízhatóbb út: a felhasználó a saját böngészőjében lép be).
  const cookie = String(body.cookie || '').trim().slice(0, 6000);
  if (cookie && /[\r\n]/.test(cookie)) {
    return res.status(400).json({ error: 'A süti egysoros formában másolandó (nincs benne sortörés).' });
  }
  if (cookie && !cookie.includes('=')) {
    return res.status(400).json({ error: 'A süti formátuma hibás (pl. „ca=…; cb=…; c=…”).' });
  }
  const scope = body.scope === 'shared' ? 'shared' : 'link';
  if (!cookie && (!user || !pass)) {
    return res.status(400).json({ error: 'Adj meg felhasználónevet és jelszót, vagy másold be a böngészőből a munkamenet-sütit.' });
  }

  let account;
  let previous = null;
  const replaceId = /^[A-Za-z0-9_-]{4,64}$/.test(String(body.id || '').trim())
    ? String(body.id).trim()
    : '';
  const creds = { user, pass, cookie };
  try {
    if (scope === 'shared') {
      account = netmoziAuth.saveDefaultAccount(creds);
    } else if (replaceId && netmoziAuth.getAccount(replaceId)) {
      // Ugyanaz a link, új belépési adatok: a fiók-azonosító marad, így a
      // korábban megosztott link továbbra is működik.
      previous = netmoziAuth.getAccount(replaceId);
      account = netmoziAuth.updateAccount(replaceId, creds);
    } else {
      account = netmoziAuth.createAccount(creds);
    }
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    await ensureNetMoziLogin({ accountId: account.id, force: true });
  } catch (_) {}

  const status = getNetMoziStatus(account.id);
  if (!status.loggedIn) {
    // Hibás belépésnél ne maradjon mentve rossz fiók (a link ne mutasson rá).
    if (previous) {
      try {
        netmoziAuth.updateAccount(account.id, {
          user: previous.user,
          pass: previous.pass,
          cookie: previous.cookie
        });
      } catch (_) {}
    } else if (scope === 'link') {
      netmoziAuth.removeAccount(account.id);
    } else {
      netmoziAuth.clearDefaultAccount();
    }
    invalidateNetMoziSession(account.id);
    return res.status(400).json({
      error: status.lastError || 'A NetMozi belépés nem sikerült.',
      ...getNetMoziStatus(account.id)
    });
  }

  return res.json({
    ok: true,
    scope,
    id: scope === 'link' ? account.id : null,
    ...status
  });
});

app.post('/api/netmozi/logout', express.json({ limit: '8kb' }), (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (!isTrustedConfigRequest(req)) return rejectUntrustedConfigRequest(res);

  const body = req.body || {};
  const id = String(body.id || '').trim();
  const scope = body.scope === 'shared' ? 'shared' : (id ? 'link' : 'shared');

  if (scope === 'link') {
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) {
      return res.status(400).json({ error: 'Érvénytelen fiók-azonosító.' });
    }
    netmoziAuth.removeAccount(id);
    invalidateNetMoziSession(id);
    return res.json({ ok: true, removed: true, ...getNetMoziStatus() });
  }

  netmoziAuth.clearDefaultAccount();
  invalidateNetMoziSession(netmoziAuth.DEFAULT_ACCOUNT);
  return res.json({ ok: true, removed: true, ...getNetMoziStatus(netmoziAuth.DEFAULT_ACCOUNT) });
});

function protectNarutoKunConfig(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (!isTrustedConfigRequest(req, false)) {
    return res.status(403).json({ error: 'A Naruto-Kun fiók a helyi hálózatról vagy a tailnetből állítható be.' });
  }
  next();
}

function isNarutoKunAccountId(id) {
  return typeof id === 'string' && id !== narutoKunAuth.DEFAULT_ACCOUNT && /^[A-Za-z0-9_-]{4,64}$/.test(id);
}

app.get('/api/narutokun/status', protectNarutoKunConfig, (req, res) => {
  const id = req.query.id;
  if (id !== undefined && !isNarutoKunAccountId(id)) {
    return res.status(400).json({ error: 'Érvénytelen fiókazonosító.' });
  }
  res.json(getNarutoKunStatus(id));
});

app.post('/api/narutokun/login', protectNarutoKunConfig, express.json({ limit: '8kb' }), async (req, res) => {
  const { user, pass, scope, id } = req.body || {};
  if (typeof user !== 'string' || !user.trim() || typeof pass !== 'string' || !pass) {
    return res.status(400).json({ error: 'Adj meg Naruto-Kun felhasználónevet és jelszót.' });
  }
  if ((scope !== 'shared' && scope !== 'link') || (id !== undefined && (scope !== 'link' || !isNarutoKunAccountId(id)))) {
    return res.status(400).json({ error: 'Érvénytelen fiókbeállítás.' });
  }
  const previous = id ? narutoKunAuth.getAccount(id) : null;
  if (id && !previous) return res.status(404).json({ error: 'A linkhez tartozó fiók nem található.' });

  const credentials = { user: user.trim(), pass };
  let session;
  try {
    session = await loginNarutoKun(credentials);
  } catch (_) {
    return res.status(502).json({ error: 'A Naruto-Kun nem válaszolt. Próbáld újra később.' });
  }
  if (!session) {
    return res.status(401).json({ error: 'A Naruto-Kun nem igazolta a bejelentkezést. Ellenőrizd a belépést az oldalon.' });
  }

  try {
    if (id && narutoKunAuth.getAccount(id)?.fingerprint !== previous.fingerprint) {
      return res.status(409).json({ error: 'A fiók időközben megváltozott. Frissítsd az oldalt.' });
    }
    const account = scope === 'shared'
      ? narutoKunAuth.saveDefaultAccount(credentials)
      : id ? narutoKunAuth.updateAccount(id, credentials) : narutoKunAuth.createAccount(credentials);
    rememberNarutoKunSession(account, session);
    return res.json({ ok: true, id: scope === 'link' ? account.id : null, ...getNarutoKunStatus(account.id) });
  } catch (_) {
    return res.status(500).json({ error: 'A Naruto-Kun beállítását nem sikerült menteni.' });
  }
});

app.post('/api/narutokun/logout', protectNarutoKunConfig, express.json({ limit: '8kb' }), (req, res) => {
  const { scope, id } = req.body || {};
  if ((scope === 'link' && !isNarutoKunAccountId(id)) || (scope !== 'shared' && scope !== 'link')) {
    return res.status(400).json({ error: 'Érvénytelen fiókbeállítás.' });
  }
  try {
    if (scope === 'link') narutoKunAuth.removeAccount(id);
    else narutoKunAuth.clearDefaultAccount();
    invalidateNarutoKunSession(scope === 'link' ? id : narutoKunAuth.DEFAULT_ACCOUNT);
    return res.json({ ok: true, ...getNarutoKunStatus() });
  } catch (_) {
    return res.status(500).json({ error: 'A Naruto-Kun beállítását nem sikerült törölni.' });
  }
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: pkg.version || '2.7.0',
    commit: buildCommit,
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

let cachedIndexHtml = null;
function sendConfiguratorHtml(req, res) {
  if (!cachedIndexHtml) {
    cachedIndexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  }
  const prefix = req._privatePrefix || '';
  if (!prefix) {
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800');
    return res.type('html').send(cachedIndexHtml);
  }
  res.setHeader('Cache-Control', 'private, no-store');
  const rewritten = cachedIndexHtml.replace(
    /(href|src)="\/(logo\.svg|logo\.png|favicon\.ico|configure|playlist\.xspf|playlist\.m3u|live_stream_speed_benchmark\.xlsx|live_tv_1080p_audit\.xlsx)/g,
    `$1="${prefix}/$2`
  );
  return res.type('html').send(rewritten);
}

// Configure & Index Routes
app.get(['/configure', '/:config/configure'], (req, res) => {
  return sendConfiguratorHtml(req, res);
});

// Catch-all route to serve index.html for root
app.get('/', (req, res) => {
  return sendConfiguratorHtml(req, res);
});

if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`\n======================================================`);
    console.log(`🚀 Online Magyar addon is running!`);
    console.log(`📡 Local Port: http://localhost:${PORT}`);
    console.log(`📋 Manifest URL: http://localhost:${PORT}/manifest.json`);
    console.log(`⚙️ Configurator: http://localhost:${PORT}/configure`);
    console.log(`======================================================\n`);
  });

  const shutdown = (signal) => {
    console.log(`\n[Server] ${signal} received, closing HTTP server...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = app;
