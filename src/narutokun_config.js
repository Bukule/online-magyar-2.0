'use strict';

const { createAccountStore } = require('./account_store');

module.exports = createAccountStore({
  configDir: process.env.NARUTO_KUN_CONFIG_DIR,
  fileName: 'narutokun.json',
  envPrefix: 'NARUTO_KUN',
  label: 'Naruto-Kun',
  accountIdBytes: 16
});
