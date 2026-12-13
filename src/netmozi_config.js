'use strict';

const { createAccountStore } = require('./account_store');

module.exports = createAccountStore({
  configDir: process.env.NETMOZI_CONFIG_DIR,
  fileName: 'netmozi.json',
  envPrefix: 'NETMOZI',
  label: 'NetMozi',
  supportsCookie: true
});
