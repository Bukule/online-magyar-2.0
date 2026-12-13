'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'narutokun-auth-'));
process.env.NARUTO_KUN_CONFIG_DIR = dir;
process.env.NARUTO_KUN_USER = '';
process.env.NARUTO_KUN_PASS = '';

const realFetch = global.fetch;
const searchCookies = [];
let loginCount = 0;
const origin = 'https://naruto-kun.hu';
const page = 'text/html; charset=utf-8';

global.fetch = async (input, init = {}) => {
  const url = new URL(input);
  if (url.origin !== origin) return realFetch(input, init);

  const cookie = init.headers?.cookie || '';
  if (init.method === 'POST') {
    loginCount += 1;
    assert.ok(cookie.includes('guest=initial'), 'The login must follow a guest request.');
    const user = init.body.get('user_name');
    if (init.body.get('user_pass') !== 'test-password') return new Response('Bejelentkezés');
    return new Response(null, {
      status: 302,
      headers: { location: '/signed-in', 'set-cookie': 'member=' + user + '; Path=/' }
    });
  }
  if (url.pathname === '/signed-in') assert.match(cookie, /member=/);
  if (url.searchParams.has('search')) searchCookies.push(cookie);
  const signedIn = cookie.includes('member=');
  return new Response(signedIn ? 'Kijelentkezés' : 'Belépés', {
    headers: signedIn ? { 'content-type': page } : { 'content-type': page, 'set-cookie': 'guest=initial; Path=/' }
  });
};

async function main() {
  const app = require('../server');
  const { parseConfig } = require('../src/addon');
  const { scrapeNarutoKun } = require('../src/scrapers/narutokun');
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const manifest = await realFetch(base + '/manifest.json').then(response => response.json());
    assert.equal(manifest.version, require('../package.json').version);
    async function call(route, payload, headers = {}) {
      const response = await realFetch(base + '/api/narutokun/' + route, payload ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(payload)
      } : {});
      assert.match(response.headers.get('cache-control') || '', /no-store/);
      const data = await response.json();
      assert.equal('pass' in data, false);
      assert.equal('cookie' in data, false);
      return { status: response.status, data };
    }
    function account(user, options = {}) {
      return { user, pass: 'test-password', scope: 'link', ...options };
    }

    assert.equal((await call('status')).data.configured, false);
    assert.equal((await call('login', account('example', { pass: 'incorrect' }))).status, 401);
    assert.equal(fs.existsSync(path.join(dir, 'narutokun.json')), false);
    assert.equal((await call('login', account('example'), { Origin: 'https://example.test' })).status, 403);
    const [alice, bob] = await Promise.all([call('login', account('alice')), call('login', account('bob'))]);
    assert.equal(alice.status, 200);
    assert.equal(bob.status, 200);
    assert.match(alice.data.id, /^[a-f0-9]{32}$/);
    assert.notEqual(alice.data.id, bob.data.id);
    assert.equal(alice.data.loggedIn, true);
    assert.equal((await call('status')).data.configured, false);
    const configLink = Buffer.from(JSON.stringify({ nk: alice.data.id })).toString('base64url');
    assert.equal(parseConfig(configLink).narutoKunAccount, alice.data.id);

    await Promise.all([
      scrapeNarutoKun({ type: 'movie', englishTitle: 'Test title', narutoKunAccount: alice.data.id }),
      scrapeNarutoKun({ type: 'movie', englishTitle: 'Test title', narutoKunAccount: bob.data.id })
    ]);
    assert.deepEqual(new Set(searchCookies.map(cookie => cookie.match(/member=([^;]+)/)?.[1])), new Set(['alice', 'bob']));
    assert.equal(loginCount, 3);

    const failUpdate = await call('login', account('example', { id: alice.data.id, pass: 'incorrect' }));
    assert.equal(failUpdate.status, 401);
    assert.equal((await call('status?id=' + alice.data.id)).data.user, 'ali…ce');
    const change = await call('login', account('alice-two', { id: alice.data.id }));
    assert.equal(change.data.id, alice.data.id);
    const shared = await call('login', account('example', { scope: 'shared' }));
    assert.equal(shared.data.scope, 'shared');
    assert.equal((await call('status')).data.loggedIn, true);
    assert.equal((await call('logout', { scope: 'link', id: alice.data.id })).status, 200);
    assert.equal((await call('status?id=' + alice.data.id)).data.configured, false);
    assert.equal((await call('status?id=' + bob.data.id)).data.loggedIn, true);
    assert.equal((await call('logout', { scope: 'shared' })).data.configured, false);
    assert.equal(fs.existsSync(path.join(dir, 'netmozi.json')), false);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dir, 'narutokun.json')).mode & 0o777, 0o600);
    }
    console.log('Naruto-Kun: belépés, elutasítás, fiókcsere, munkamenet-elkülönítés és törlés rendben.');
  } finally {
    server.close();
    await once(server, 'close');
    fs.rmSync(dir, { recursive: true, force: true });
    global.fetch = realFetch;
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
