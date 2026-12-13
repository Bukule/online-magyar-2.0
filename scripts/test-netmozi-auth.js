'use strict';

/**
 * A NetMozi fióktár (config/netmozi.json) és a linkenkénti belépés tesztje.
 *
 *   node scripts/test-netmozi-auth.js          # csak offline tároló-teszt
 *   node scripts/test-netmozi-auth.js --live   # valódi NetMozi belépés is
 *
 * A --live mód a .env fájlból (vagy a környezeti változókból) olvasott
 * fiókkal próbál belépni, de ideiglenes config könyvtárba dolgozik.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netmozi-auth-'));
process.env.NETMOZI_CONFIG_DIR = tmpDir;
// A héjból érkező fiókot csak a --live módhoz őrizzük meg.
const shellUser = process.env.NETMOZI_USER || '';
const shellPass = process.env.NETMOZI_PASS || '';
const shellCookie = process.env.NETMOZI_COOKIE || '';
delete process.env.NETMOZI_USER;
delete process.env.NETMOZI_PASS;
delete process.env.NETMOZI_COOKIE;

const store = require('../src/netmozi_config');

let passed = 0;
let failed = 0;

function check(name, condition, extra = '') {
  if (condition) {
    passed += 1;
    console.log(`PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

(async () => {
  check('üres tároló: nincs fiók', store.getAccount() === null);

  process.env.NETMOZI_USER = 'envuser';
  process.env.NETMOZI_PASS = 'envpass';
  const envAccount = store.getAccount();
  check('környezeti változó fallback', envAccount && envAccount.source === 'env' && envAccount.user === 'envuser');

  store.saveDefaultAccount({ user: 'fileuser', pass: 'filepass' });
  const defAccount = store.getAccount();
  check('fájlban mentett közös fiók felülírja a env-et', defAccount && defAccount.source === 'config' && defAccount.user === 'fileuser');

  const fileMode = fs.statSync(store.CONFIG_FILE).mode & 0o777;
  check('config/netmozi.json létrejött', fs.existsSync(store.CONFIG_FILE));
  check('fájl jogosultsága nem nyilvános (vagy Windows)', process.platform === 'win32' || (fileMode & 0o077) === 0, `mode=${fileMode.toString(8)}`);

  const link = store.createAccount({ user: 'linkuser', pass: 'linkpass' });
  check('link fiók azonosító formátuma', /^[A-Za-z0-9_-]{4,64}$/.test(link.id), link.id);
  check('link fiók hatóköre', link.scope === 'link');

  const scoped = store.runWithAccount(link.id, () => store.getAccount());
  check('AsyncLocalStorage: link fiók a kérésben', scoped && scoped.id === link.id && scoped.user === 'linkuser');
  check('AsyncLocalStorage nélkül a közös fiók él', store.getAccount().id === 'default');

  const saved = JSON.parse(fs.readFileSync(store.CONFIG_FILE, 'utf8'));
  check('fájl tartalma: közös + link fiók', saved.default.user === 'fileuser' && saved.accounts[link.id].user === 'linkuser');

  const exampleUsername = 'sample_viewer_42';
  check('felhasználónév maszkolása', store.maskUser(exampleUsername) === 'sam…42');
  check('fióklista jelszó nélkül', store.listAccounts().length === 1 && !('pass' in store.listAccounts()[0]));

  const updated = store.updateAccount(link.id, { user: 'linkuser2', pass: 'linkpass2' });
  check('link fiók frissítése azonosító megtartásával', updated.id === link.id && updated.user === 'linkuser2');

  check('link fiók törlése', store.removeAccount(link.id) === true);
  check('törölt link fiók nem elérhető', store.getAccount(link.id) === null);

  store.clearDefaultAccount();
  check('közös fiók törlése után újra a env él', store.getAccount().source === 'env');

  if (process.argv.includes('--live')) {
    const envFile = path.join(__dirname, '..', '.env');
    let liveUser = shellUser;
    let livePass = shellPass;
    let liveCookie = shellCookie;
    if (fs.existsSync(envFile)) {
      for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
        if (!m) continue;
        if (m[1] === 'NETMOZI_USER') liveUser = m[2];
        else if (m[1] === 'NETMOZI_PASS') livePass = m[2];
        else if (m[1] === 'NETMOZI_COOKIE') liveCookie = m[2];
      }
    }
    const user = liveUser;
    const pass = livePass;
    if (!user || (!pass && !liveCookie)) {
      console.log('SKIP  --live: nincs NETMOZI_USER / NETMOZI_PASS');
    } else {
      process.env.NETMOZI_USER = user;
      process.env.NETMOZI_PASS = pass;
      if (liveCookie) process.env.NETMOZI_COOKIE = liveCookie;
      const { ensureNetMoziLogin, getNetMoziStatus } = require('../src/scrapers/netmozi');
      const account = store.createAccount({ user, pass, cookie: liveCookie });
      await ensureNetMoziLogin({ accountId: account.id, force: true });
      const status = getNetMoziStatus(account.id);
      check('valódi NetMozi belépés (link fiók)', status.loggedIn === true, status.lastError || '');
      console.log(`INFO  belépve: ${status.user} · ${status.lastLoginAt || '-'}`);

      const scopedStatus = await store.runWithAccount(account.id, async () => {
        const { ensureNetMoziLogin: ensure } = require('../src/scrapers/netmozi');
        const jar = await ensure();
        return { size: jar.size, status: getNetMoziStatus() };
      });
      check('kérés-kontextusban ugyanaz a fiók (süti jar)', scopedStatus.size > 0, `cookies=${scopedStatus.size}`);

      store.removeAccount(account.id);
      check('--live fiók törlése', store.getAccount(account.id) === null);
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (_) {}
  process.exit(failed === 0 ? 0 : 1);
})().catch(err => {
  console.error('TESZT HIBA:', err);
  process.exit(1);
});
