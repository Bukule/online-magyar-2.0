/**
 * Közös hoster-feloldó a page-scraperekhez.
 * A scraperek eddig csak a saját ismert hostereiket (Videa/Indavideo/OK.ru)
 * oldották fel; ez a modul a többit (VOE, Vidmoly, Byse, StreamRuby, Vidara)
 * a meglévő feloldókkal próbálja meg.
 */

const { resolveExtraNetMoziHoster } = require('./netmozi_hosters');
const { resolveAnyEmbed } = require('./hosters');

function withTimeout(promise, ms) {
  return Promise.race([
    Promise.resolve(promise).catch(() => []),
    new Promise(resolve => {
      const timer = setTimeout(() => resolve([]), ms);
      if (timer.unref) timer.unref();
    })
  ]);
}

async function resolveGenericHoster(embedUrl, sourceLabel, title, clientIp = null, opts = {}) {
  if (!embedUrl || !/^https?:\/\//i.test(embedUrl)) return [];
  const timeoutMs = opts.timeoutMs || 5000;

  const [extra, embedded] = await Promise.all([
    withTimeout(Promise.resolve().then(() => resolveExtraNetMoziHoster(embedUrl, sourceLabel, title)), timeoutMs),
    withTimeout(Promise.resolve().then(() => resolveAnyEmbed(embedUrl, sourceLabel, title, clientIp)), timeoutMs)
  ]);

  const out = [];
  const seen = new Set();
  for (const stream of [...(Array.isArray(extra) ? extra : []), ...(Array.isArray(embedded) ? embedded : [])]) {
    if (!stream || !stream.url || seen.has(stream.url)) continue;
    // Képet/oldalt ne adjunk vissza streamként.
    if (/\.(?:png|jpe?g|webp|gif|svg)(?:[?#]|$)/i.test(stream.url)) continue;
    seen.add(stream.url);
    out.push(stream);
  }
  return out;
}

module.exports = { resolveGenericHoster };
