'use strict';

function readHttpsOrigin(name, fallback) {
  const value = process.env[name]?.trim() || fallback;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(name + ' must be a valid HTTPS origin');
  }
  if (url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error(name + ' must be an HTTPS origin without credentials, path, query or fragment');
  }
  return url.origin;
}

const NETMOZI_BASE = readHttpsOrigin('NETMOZI_BASE', 'https://netmozi.com');
const MINDJART_BASE = readHttpsOrigin('MINDJART_BASE', 'https://mindjart.megnezed.com');

module.exports = { NETMOZI_BASE, MINDJART_BASE };
