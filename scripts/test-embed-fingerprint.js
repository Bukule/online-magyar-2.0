'use strict';

/**
 * A domain-független beágyazás-feloldó tesztje.
 *
 *   node scripts/test-embed-fingerprint.js            # offline tesztek
 *   node scripts/test-embed-fingerprint.js --live URL # valódi URL feloldása
 *
 * Az offline tesztek hálózat nélkül futnak: a `fetchImpl` injektált, a VOE
 * payloadot pedig a dekóder inverzével állítjuk elő – így a domain-lista
 * nélküli felismerés (payload, packer, JS-átirányítás, iframe, média) mind
 * ellenőrizhető.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// A tükör-lista tesztje ne a valódi config-kötetet írja: külön temp fájl.
process.env.VOE_MIRROR_FILE = path.join(os.tmpdir(), `voe-mirrors-test-${process.pid}.json`);

const {
  resolveEmbedGeneric,
  classifyEmbedHtml,
  findRedirectTarget,
  findMediaUrl,
  findPlayerSourceVar,
  extractVoePayload,
  isFetchableUrl
} = require('../src/utils/embed_probe');

const { resolveAnyEmbed, voeMirrorStore } = require('../src/utils/hosters');
const { extractVoe } = require('../src/utils/hosters');

/* ------------------------------------------------------------------ */
/* Segédek: VOE-payload előállítása a dekóder inverzével               */
/* ------------------------------------------------------------------ */

function rot13(str) {
  return str.replace(/[a-zA-Z]/g, (c) => {
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
}

function encodeVoePayload(obj) {
  // JSON → base64 → reverse → +3 → base64 → zaj beszúrása → rot13
  const step1 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
  const reversed = step1.split('').reverse().join('');
  let shifted = '';
  for (let i = 0; i < reversed.length; i++) {
    shifted += String.fromCharCode(reversed.charCodeAt(i) + 3);
  }
  const step2 = Buffer.from(shifted, 'utf8').toString('base64');
  const noisy = step2.slice(0, 8) + '^^' + step2.slice(8, 24) + '!!' + step2.slice(24);
  return rot13(noisy);
}

function voePageHtml({ source, mp4, title = 'Teszt film 1080p' }) {
  const payload = encodeVoePayload({
    title,
    source,
    direct_access_url: mp4,
    direct_access_allowed: true
  });
  return `<!DOCTYPE html><html><head><title>${title} - VOE</title></head>` +
    `<body><script type="application/json">["${payload}"]</script></body></html>`;
}

const VOIX_HLS = 'https://cdn.example.test/engine/master.m3u8?t=abc&i=1.2.3.4';
const VOIX_MP4 = 'https://cdn.example.test/download/movie.mp4?t=abc';

/* ------------------------------------------------------------------ */
/* Offline tesztek                                                     */
/* ------------------------------------------------------------------ */

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('a VOE payload felismerése és dekódolása', () => {
  const html = voePageHtml({ source: VOIX_HLS, mp4: VOIX_MP4 });
  const payload = extractVoePayload(html);
  assert.ok(payload, 'a payloadot fel kell ismerni');
  assert.strictEqual(payload.source, VOIX_HLS);
  assert.strictEqual(payload.direct_access_url, VOIX_MP4);
  assert.strictEqual(classifyEmbedHtml(html), 'voe-payload');
});

test('a VOE payload domain-független: bármelyik tükrön működik', async () => {
  const html = voePageHtml({ source: VOIX_HLS, mp4: VOIX_MP4 });
  // Szándékosan „idegen” domainek, amik egyetlen listában sem szerepelnek.
  for (const host of ['https://uj-tukor-1.example/abc123456', 'https://masik-tukor.example/e/def987654']) {
    const streams = await resolveEmbedGeneric(host, {
      sourceLabel: 'NetMozi',
      customTitle: 'Pluribus S01E01',
      fetchImpl: async () => ({ ok: true, status: 200, finalUrl: host, html })
    });
    assert.strictEqual(streams.length, 2, `${host}: 2 stream kell`);
    assert.strictEqual(streams[0].url, VOIX_HLS);
    assert.strictEqual(streams[1].url, VOIX_MP4);
    assert.strictEqual(streams[0].hoster, 'VOE');
    assert.strictEqual(streams[0].isHls, true);
    assert.strictEqual(streams[1].isHls, false);
  }
});

test('„Redirecting…” oldal követése és a cél feloldása', async () => {
  const target = 'https://uj-tukor.example/n6fv07d4fhff';
  const html = voePageHtml({ source: VOIX_HLS, mp4: VOIX_MP4 });
  const stub = '<html><head><title>Redirecting...</title></head><body>' +
    `<script>window.location.href = '${target}';</script></body></html>`;
  const seen = [];
  const streams = await resolveEmbedGeneric('https://regi-tukor.example/n6fv07d4fhff', {
    sourceLabel: 'NetMozi',
    fetchImpl: async (url) => {
      seen.push(url);
      return { ok: true, status: 200, finalUrl: url, html: url === target ? html : stub };
    }
  });
  assert.strictEqual(seen.length, 2, 'két kérés: ugróoldal + cél');
  assert.strictEqual(seen[1], target);
  assert.strictEqual(streams.length, 2);
});

test('meta refresh ugróoldal követése', async () => {
  const target = 'https://celfold.example/e/xyz98765';
  const stub = `<html><head><meta http-equiv="refresh" content="0; url=${target}"></head><body>Redirecting</body></html>`;
  assert.strictEqual(findRedirectTarget(stub), target);
  const streams = await resolveEmbedGeneric('https://stub.example/start', {
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      finalUrl: url,
      html: url === target ? voePageHtml({ source: VOIX_HLS, mp4: VOIX_MP4 }) : stub
    })
  });
  assert.strictEqual(streams.length, 2);
});

test('relatív meta refresh cél feloldása az oldal URL-jéhez', () => {
  const stub = '<html><head><meta http-equiv="refresh" content="0;url=/e/abc12345"></head></html>';
  assert.strictEqual(
    findRedirectTarget(stub, 'https://hoster.example/start'),
    'https://hoster.example/e/abc12345'
  );
});

test('körkörös átirányítás nem pörög végtelen ciklusba', async () => {
  const a = 'https://a.example/x1';
  const b = 'https://b.example/x2';
  const streams = await resolveEmbedGeneric(a, {
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      finalUrl: url,
      html: `<script>window.location.href = '${url === a ? b : a}';</script>`
    }),
    maxHops: 3
  });
  assert.deepStrictEqual(streams, []);
});

test('beágyazott iframe rekurzív feloldása', async () => {
  const inner = 'https://player.example/e/abc12345';
  const wrapper = `<html><body><iframe src="//player.example/e/abc12345" allowfullscreen></iframe></body></html>`;
  const streams = await resolveEmbedGeneric('https://hoster.example/w/abc12345', {
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      finalUrl: url,
      html: url === inner ? voePageHtml({ source: VOIX_HLS, mp4: VOIX_MP4 }) : wrapper
    })
  });
  assert.strictEqual(streams.length, 2);
});

test('packer-elt lejátszó kibontása', async () => {
  const packed = `eval(function(p,a,c,k,e,d){e=function(c){return c};if(!''.replace(/^/,String)){while(c--){d[c]=k[c]||c}k=[function(e){return d[e]}];e=function(){return'\\\\w+'};c=1};while(c--){if(k[c]){p=p.replace(new RegExp('\\\\b'+e(c)+'\\\\b','g'),k[c])}}return p}('var u="0";',36,1,'${VOIX_HLS}'.split('|'),0,{}))`;
  const streams = await resolveEmbedGeneric('https://packer.example/embed/abc', {
    fetchImpl: async (url) => ({ ok: true, status: 200, finalUrl: url, html: `<html><body><script>${packed}</script></body></html>` })
  });
  assert.strictEqual(streams.length, 1);
  assert.strictEqual(streams[0].url, VOIX_HLS);
  assert.strictEqual(streams[0].isHls, true);
});

test('régi lejátszó videó-változója (sima és base64)', async () => {
  const plain = 'https://cdn.example.test/hls/live.m3u8';
  assert.strictEqual(findPlayerSourceVar(`<script>var cfg = { hls: '${plain}' };</script>`), plain);
  const b64 = Buffer.from(plain, 'utf8').toString('base64');
  assert.strictEqual(findPlayerSourceVar(`<script>var cfg = { file: '${b64}' };</script>`), plain);
  const streams = await resolveEmbedGeneric('https://regi.example/e/abc123', {
    fetchImpl: async (url) => ({ ok: true, status: 200, finalUrl: url, html: `<script>var cfg = { hls: '${plain}' };</script>` })
  });
  assert.strictEqual(streams.length, 1);
  assert.strictEqual(streams[0].url, plain);
});

test('közvetlen média-URL az oldalon', async () => {
  const html = '<html><body><video src="https://cdn.example.test/v/movie.mp4"></video></body></html>';
  assert.strictEqual(findMediaUrl(html), 'https://cdn.example.test/v/movie.mp4');
  assert.strictEqual(classifyEmbedHtml(html), 'media');
  const streams = await resolveEmbedGeneric('https://sima.example/film', {
    fetchImpl: async (url) => ({ ok: true, status: 200, finalUrl: url, html })
  });
  assert.strictEqual(streams.length, 1);
  assert.strictEqual(streams[0].isHls, false);
  assert.strictEqual(streams[0].hoster, 'sima.example', 'ismeretlen hosternél a domain a név');
});

test('ismeretlen oldal → nincs stream', async () => {
  const streams = await resolveEmbedGeneric('https://ismeretlen.example/oldal', {
    fetchImpl: async (url) => ({ ok: true, status: 200, finalUrl: url, html: '<html><body><h1>Nincs itt semmi</h1></body></html>' })
  });
  assert.deepStrictEqual(streams, []);
});

test('a feloldás jelzi a találat módját (tanuláshoz)', async () => {
  const kinds = [];
  await resolveEmbedGeneric('https://uj-tukor.example/abc123456', {
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      finalUrl: url,
      html: voePageHtml({ source: VOIX_HLS, mp4: VOIX_MP4 })
    }),
    onMatch: (kind) => kinds.push(kind)
  });
  assert.deepStrictEqual(kinds, ['voe']);
});

test('VOE: kihívás-oldal esetén tükör-fallback, tanulással', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const target = String(url);
    if (target.includes('voe.sx')) {
      return new Response('Just a moment... checking your browser before accessing', {
        status: 403,
        headers: { 'content-type': 'text/html' }
      });
    }
    if (target.includes('susanexpectcare.com')) {
      return new Response(voePageHtml({ source: VOIX_HLS, mp4: VOIX_MP4 }), {
        status: 200,
        headers: { 'content-type': 'text/html' }
      });
    }
    return new Response('<html><body><h1>Nincs itt semmi</h1></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' }
    });
  };
  try {
    const streams = await extractVoe('https://voe.sx/e/abc12345');
    assert.strictEqual(streams.length, 2, 'a tükörről 2 stream kell');
    assert.ok(
      calls.some((u) => u.includes('susanexpectcare.com/abc12345')),
      'a tükröt ugyanazzal a sluggal kell hívni'
    );

    // Ismeretlen, nem kihívás-oldalt adó domainnél nincs felesleges tükör-próba.
    const before = calls.length;
    const unknown = await extractVoe('https://ismeretlen.example/oldal123');
    assert.strictEqual(unknown.length, 0);
    assert.strictEqual(calls.length - before, 1, 'csak egy kérés történhet');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('tanult VOE-tükrök perzisztálása (config-kötet)', () => {
  const store = voeMirrorStore;
  const file = store.file();
  store.reset();
  store.remember('uj-tukor.example');
  assert.ok(fs.existsSync(file), 'a tükör-fájlnak létre kell jönnie');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(saved.mirrors.map((m) => m.host), ['uj-tukor.example']);

  // „Újraindítás” szimulációja: memória törlése, majd betöltés a fájlból.
  store.reset();
  store.load({ force: true });
  assert.deepStrictEqual(store.list(), ['uj-tukor.example']);
  // A list() magától is betölt, ha még nincs memóriában.
  store.reset();
  assert.deepStrictEqual(store.list(), ['uj-tukor.example']);
});

test('sérült tükör-fájl nem okoz hibát', () => {
  const store = voeMirrorStore;
  store.reset();
  fs.writeFileSync(store.file(), '{ ez nem json');
  store.load({ force: true });
  assert.deepStrictEqual(store.list(), []);
  fs.unlinkSync(store.file());
});

test('érvénytelen tükör-domain kiszűrése', () => {
  const store = voeMirrorStore;
  store.reset();
  store.remember('http://127.0.0.1/x');
  store.remember('localhost');
  store.remember('javascript:alert(1)');
  store.remember('valami.local');
  assert.deepStrictEqual(store.list(), []);
  try { fs.unlinkSync(store.file()); } catch { /* nincs fájl */ }
});

test('belső hálózati címeket nem követ (SSRF-védelem)', async () => {
  const stub = '<script>window.location.href = "http://127.0.0.1:7000/api/health";</script>';
  const fetched = [];
  const streams = await resolveEmbedGeneric('https://kulsos.example/start', {
    fetchImpl: async (url) => {
      fetched.push(url);
      return { ok: true, status: 200, finalUrl: url, html: stub };
    }
  });
  assert.deepStrictEqual(streams, []);
  assert.deepStrictEqual(fetched, ['https://kulsos.example/start'], 'csak a külső URL-t kérheti le');
  assert.strictEqual(isFetchableUrl('http://192.168.1.10/x'), false);
  assert.strictEqual(isFetchableUrl('http://localhost/x'), false);
  assert.strictEqual(isFetchableUrl('https://pelda.example/x'), true);
});

/* ------------------------------------------------------------------ */
/* Futtatás                                                            */
/* ------------------------------------------------------------------ */

async function runOffline() {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  OK   ${t.name}`);
    } catch (err) {
      failed += 1;
      console.error(`  FAIL ${t.name}\n       ${err.message}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} teszt sikeres`);
  return failed === 0;
}

async function runLive(url) {
  console.log(`Élő feloldás: ${url}`);
  const streams = await resolveAnyEmbed(url, 'NetMozi', 'Élő teszt', null);
  if (streams.length === 0) {
    console.error('  Nincs stream – a feloldás nem működött.');
    return false;
  }
  for (const s of streams) {
    const q = s.quality || `${s.height || '?'}p`;
    console.log(`  ${q} ${s.isHls ? 'HLS' : 'MP4'} | ${s.hoster || '?'} | ${String(s.url).slice(0, 110)}`);
  }
  return true;
}

(async () => {
  const liveIndex = process.argv.indexOf('--live');
  if (liveIndex !== -1) {
    const url = process.argv[liveIndex + 1];
    if (!url) {
      console.error('Hiányzó URL a --live kapcsoló után.');
      process.exit(2);
    }
    const ok = await runLive(url);
    process.exit(ok ? 0 : 1);
  }

  const ok = await runOffline();
  process.exit(ok ? 0 : 1);
})().catch((err) => {
  console.error('Váratlan hiba:', err && err.stack ? err.stack : err);
  process.exit(1);
});
