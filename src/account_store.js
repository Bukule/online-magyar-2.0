'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');

const DEFAULT_ACCOUNT = 'default';
const MAX_ACCOUNTS = 500;

function createAccountStore({ configDir, fileName, envPrefix, label, supportsCookie = false, accountIdBytes = 6 }) {
  const CONFIG_DIR = configDir ? path.resolve(configDir) : path.join(__dirname, '..', 'config');
  const CONFIG_FILE = path.join(CONFIG_DIR, fileName);

  // A kéréshez tartozó fiók-azonosítót a HTTP réteg állítja be, így a
  // scraper-láncban nem kell minden függvényen átadni.
  const accountContext = new AsyncLocalStorage();

  const state = {
    loaded: false,
    mtimeMs: -1,
    size: -1,
    data: { version: 1, default: null, accounts: {} }
  };

  function currentAccountId() {
    const store = accountContext.getStore();
    const id = store && store.accountId;
    return typeof id === 'string' && id ? id : DEFAULT_ACCOUNT;
  }

  function runWithAccount(accountId, fn) {
    const id = typeof accountId === 'string' && accountId.trim() ? accountId.trim() : DEFAULT_ACCOUNT;
    return accountContext.run({ accountId: id }, fn);
  }

  function normalizeCredential(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const user = String(raw.user || raw.username || '').trim();
    const pass = typeof raw.pass === 'string' ? raw.pass
      : (typeof raw.password === 'string' ? raw.password : '');
    const cookie = supportsCookie ? String(raw.cookie || '').trim() : '';
    if (!user && !cookie) return null;
    if (!pass && !cookie) return null;
    return {
      user,
      pass,
      cookie,
      createdAt: raw.createdAt || null,
      updatedAt: raw.updatedAt || null
    };
  }

  function normalizeStore(parsed) {
    const data = { version: 1, default: null, accounts: {} };
    if (!parsed || typeof parsed !== 'object') return data;
    data.default = normalizeCredential(parsed.default);
    const accounts = parsed.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {};
    for (const [id, value] of Object.entries(accounts)) {
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) continue;
      const cred = normalizeCredential(value);
      if (cred) data.accounts[id] = cred;
    }
    return data;
  }

  function ensureLoaded() {
    let stat = null;
    try {
      stat = fs.statSync(CONFIG_FILE);
    } catch (_) {
      stat = null;
    }
    const mtimeMs = stat ? stat.mtimeMs : -1;
    const size = stat ? stat.size : -1;
    if (state.loaded && mtimeMs === state.mtimeMs && size === state.size) return;

    state.loaded = true;
    state.mtimeMs = mtimeMs;
    state.size = size;

    if (!stat) {
      state.data = { version: 1, default: null, accounts: {} };
      return;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      state.data = normalizeStore(parsed);
    } catch (e) {
      console.warn('[' + label + '] A config fájl nem olvasható:', e.message);
      state.data = { version: 1, default: null, accounts: {} };
    }
  }

  function persist(data) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    const tmp = `${CONFIG_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch (_) {}
    fs.renameSync(tmp, CONFIG_FILE);
    try {
      fs.chmodSync(CONFIG_FILE, 0o600);
    } catch (_) {}

    state.data = data;
    state.loaded = true;
    try {
      const stat = fs.statSync(CONFIG_FILE);
      state.mtimeMs = stat.mtimeMs;
      state.size = stat.size;
    } catch (_) {
      state.mtimeMs = -1;
      state.size = -1;
    }
  }

  function envAccount() {
    const user = String(process.env[envPrefix + '_USER'] || '').trim();
    const pass = String(process.env[envPrefix + '_PASS'] || '');
    const cookie = String((supportsCookie ? process.env[envPrefix + '_COOKIE'] : '') || '').trim();
    const cred = normalizeCredential({ user, pass, cookie });
    return cred;
  }

  function fingerprint(cred) {
    return crypto
      .createHash('sha1')
      .update(`${cred.user}\u0000${cred.pass}\u0000${cred.cookie}`)
      .digest('hex')
      .slice(0, 16);
  }

  /**
   * A kért fiók adatai (vagy null, ha nincs beállítva).
   * A `source` megmondja, honnan jött: 'config' (fájl) vagy 'env'.
   */
  function getAccount(accountId) {
    ensureLoaded();
    const id = accountId || currentAccountId();

    if (id === DEFAULT_ACCOUNT) {
      const fromFile = state.data.default;
      if (fromFile) {
        return {
          id,
          ...fromFile,
          source: 'config',
          scope: 'shared',
          fingerprint: fingerprint(fromFile)
        };
      }
      const fromEnv = envAccount();
      if (fromEnv) {
        return {
          id,
          ...fromEnv,
          source: 'env',
          scope: 'shared',
          fingerprint: fingerprint(fromEnv)
        };
      }
      return null;
    }

    const stored = Object.hasOwn(state.data.accounts, id) ? state.data.accounts[id] : null;
    if (!stored) return null;
    return {
      id,
      ...stored,
      source: 'config',
      scope: 'link',
      fingerprint: fingerprint(stored)
    };
  }

  function saveDefaultAccount({ user, pass, cookie = '' }) {
    ensureLoaded();
    const cred = normalizeCredential({ user, pass, cookie });
    if (!cred) throw new Error('A felhasználónév és a jelszó megadása kötelező.');
    const now = new Date().toISOString();
    const next = {
      version: 1,
      default: { ...cred, updatedAt: now },
      accounts: { ...state.data.accounts }
    };
    persist(next);
    return getAccount(DEFAULT_ACCOUNT);
  }

  function createAccount({ user, pass, cookie = '' }) {
    ensureLoaded();
    const cred = normalizeCredential({ user, pass, cookie });
    if (!cred) throw new Error('A felhasználónév és a jelszó megadása kötelező.');

    const accounts = { ...state.data.accounts };
    if (Object.keys(accounts).length >= MAX_ACCOUNTS) {
      const oldest = Object.entries(accounts)
        .sort((a, b) => String(a[1].createdAt || '').localeCompare(String(b[1].createdAt || '')))[0];
      if (oldest) delete accounts[oldest[0]];
    }

    let id = crypto.randomBytes(accountIdBytes).toString('hex');
    while (accounts[id]) id = crypto.randomBytes(accountIdBytes).toString('hex');

    const now = new Date().toISOString();
    accounts[id] = { ...cred, createdAt: now, updatedAt: now };
    persist({ version: 1, default: state.data.default, accounts });
    return getAccount(id);
  }

  function updateAccount(accountId, { user, pass, cookie = '' }) {
    ensureLoaded();
    const id = String(accountId || '').trim();
    if (!id || id === DEFAULT_ACCOUNT) throw new Error('Érvénytelen fiók-azonosító.');
    if (!Object.hasOwn(state.data.accounts, id)) throw new Error('A fiók nem található.');
    const cred = normalizeCredential({ user, pass, cookie });
    if (!cred) throw new Error('A felhasználónév és a jelszó megadása kötelező.');

    const accounts = {
      ...state.data.accounts,
      [id]: { ...cred, createdAt: state.data.accounts[id].createdAt || null, updatedAt: new Date().toISOString() }
    };
    persist({ version: 1, default: state.data.default, accounts });
    return getAccount(id);
  }

  function removeAccount(accountId) {
    ensureLoaded();
    const id = String(accountId || '').trim();
    if (!id || id === DEFAULT_ACCOUNT) return false;
    if (!Object.hasOwn(state.data.accounts, id)) return false;
    const accounts = { ...state.data.accounts };
    delete accounts[id];
    persist({ version: 1, default: state.data.default, accounts });
    return true;
  }

  function clearDefaultAccount() {
    ensureLoaded();
    if (!state.data.default) return false;
    persist({ version: 1, default: null, accounts: { ...state.data.accounts } });
    return true;
  }

  function maskUser(user) {
    const value = String(user || '').trim();
    if (!value) return '';
    if (value.length <= 4) return `${value[0] || ''}***`;
    return `${value.slice(0, 3)}…${value.slice(-2)}`;
  }

  /** Csak a beállítási felületnek: fióklista jelszó nélkül. */
  function listAccounts() {
    ensureLoaded();
    return Object.entries(state.data.accounts).map(([id, cred]) => ({
      id,
      user: maskUser(cred.user),
      createdAt: cred.createdAt || null
    }));
  }

  return {
    DEFAULT_ACCOUNT,
    CONFIG_DIR,
    CONFIG_FILE,
    currentAccountId,
    runWithAccount,
    getAccount,
    saveDefaultAccount,
    createAccount,
    updateAccount,
    removeAccount,
    clearDefaultAccount,
    listAccounts,
    maskUser
  };
}

module.exports = { createAccountStore };
