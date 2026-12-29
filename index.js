'use strict';

// Fastify plugin for the IPWho.org IP geolocation API.
// API reference: https://www.ipwho.org/docs

const net = require('node:net');
const fp = require('fastify-plugin');
const { version } = require('./package.json');

const API_URL = 'https://api.ipwho.org/ip/';
const FIELDS = 'geoLocation,timezone,currency,security';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

// Private, local and reserved ranges have no location, and asking about them
// still uses a lookup, so these are not sent.
const notPublic = new net.BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) {
  notPublic.addSubnet(address, bits, 'ipv4');
}
notPublic.addAddress('::', 'ipv6');
notPublic.addAddress('::1', 'ipv6');
notPublic.addSubnet('64:ff9b::', 96, 'ipv6');
notPublic.addSubnet('2001:db8::', 32, 'ipv6');
notPublic.addSubnet('fc00::', 7, 'ipv6');
notPublic.addSubnet('fe80::', 10, 'ipv6');
notPublic.addSubnet('ff00::', 8, 'ipv6');

/** An IPv6 address written the standard way (compressed, lower case, all hex). */
const standardIpv6 = (ip) => new URL(`http://[${ip}]`).hostname.slice(1, -1);

/** Returns a public IP address in plain form, or null. */
function publicIp(value) {
  let ip = String(value || '').trim();
  // Some load balancers add a port: 203.0.113.7:5555 or [2001:db8::1]:5555.
  ip = ip.replace(/^\[(.*)\](:\d+)?$/, '$1').replace(/^([\d.]+):\d+$/, '$1');
  ip = ip.split('%')[0]; // zone ID
  if (net.isIPv6(ip)) {
    // An IPv4 address written as IPv6, in any spelling, is looked up as IPv4.
    const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(standardIpv6(ip));
    if (mapped) {
      const [high, low] = [mapped[1], mapped[2]].map((group) => parseInt(group, 16));
      ip = [high >> 8, high & 255, low >> 8, low & 255].join('.');
    }
  }
  const family = net.isIP(ip);
  if (!family || notPublic.check(ip, family === 6 ? 'ipv6' : 'ipv4')) return null;
  return ip;
}

/**
 * IPv4 addresses are cached one by one. IPv6 addresses are cached by their /64,
 * the block one connection usually gets, so a visitor who changes address
 * inside it doesn't use up a lookup each time.
 */
function cacheKey(ip) {
  if (!ip.includes(':')) return ip;
  const [head, tail] = standardIpv6(ip).split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const gap = tail === undefined ? [] : Array(8 - left.length - right.length).fill('0');
  return `${[...left, ...gap, ...right].slice(0, 4).join(':')}::/64`;
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

function info(ip, data, error) {
  const geo = data?.geoLocation;
  const security = data?.security;
  return Object.freeze({
    ip,
    countryCode: geo?.countryCode ?? null,
    country: geo?.country ?? null,
    // With no country the API can still say is_in_eu: true, so it is not trusted.
    isEU: geo?.countryCode ? (geo.is_in_eu ?? null) : null,
    currency: data?.currency?.code ?? null,
    timezone: data?.timezone?.time_zone ?? null,
    isVpn: security?.isVpn ?? null,
    isTor: security?.isTor ?? null,
    data: data ?? null,
    error: error ?? null,
  });
}

/**
 * Sets `request.ipwho` on each request. It never fails the request: if there is
 * no answer, the fields are null and `error` says why.
 */
async function plugin(fastify, options) {
  const {
    apiKey = process.env.IPWHO_API_KEY,
    timeoutMs = 1500,
    cacheTtlMs = DAY,
    maxEntries = 10_000,
    getIp = (request) => request.ip,
    skip,
    onError = (error) => fastify.log.warn(error.message),
    fetch: fetchImpl = globalThis.fetch,
  } = options;

  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) {
    throw new Error('ipwho: set IPWHO_API_KEY or pass { apiKey }. Free key: https://www.ipwho.org/free-plan');
  }
  // A string from an environment variable would quietly break these.
  for (const [name, value, least] of [
    ['timeoutMs', timeoutMs, 1], ['cacheTtlMs', cacheTtlMs, 0], ['maxEntries', maxEntries, 1],
  ]) {
    if (!Number.isInteger(value) || value < least) {
      throw new TypeError(`ipwho: ${name} must be a whole number of at least ${least}`);
    }
  }
  for (const [name, value] of [['getIp', getIp], ['skip', skip], ['onError', onError], ['fetch', fetchImpl]]) {
    if (value !== undefined && typeof value !== 'function') throw new TypeError(`ipwho: ${name} must be a function`);
  }

  // cacheKey -> { result: Promise<info>, known: info | undefined, expires: number }
  const cache = new Map();
  let paused = { until: 0, code: null }; // after a refusal that would only repeat
  let warnedNoPublicIp = false;

  function report(code, status, message = `lookup failed (${code}${status ? `, HTTP ${status}` : ''})`) {
    const error = new Error(`ipwho: ${message}`);
    error.code = code;
    error.status = status;
    try {
      // An async logger that fails must not become an unhandled rejection.
      Promise.resolve(onError(error)).catch(() => {});
    } catch {
      // A broken logger must not break the request.
    }
  }

  async function call(ip, signal) {
    const res = await fetchImpl(`${API_URL}${ip}?get=${FIELDS}`, {
      // The key goes in a header, never in the URL. A redirect is refused so
      // the key can't be sent anywhere else.
      headers: { 'X-API-Key': key, 'User-Agent': `ipwho-fastify/${version}` },
      redirect: 'manual',
      signal,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  /** call() with a time limit that holds even if `fetch` ignores the signal. */
  async function callInTime(ip) {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error('timed out');
        error.name = 'TimeoutError';
        reject(error);
        controller.abort(error);
      }, timeoutMs);
    });
    try {
      return await Promise.race([call(ip, controller.signal), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Resolves to { result, ttl, answered }. A ttl of 0 means "ask again next
  // time". Never rejects.
  async function lookup(ip) {
    const fail = (code, ttl, status) => {
      report(code, status);
      return { result: info(ip, null, code), ttl, answered: false };
    };
    let status;
    let body;
    try {
      ({ status, body } = await callInTime(ip));
    } catch (error) {
      // The error object is not passed on: it could carry request details.
      return fail(error?.name === 'TimeoutError' ? 'timeout' : 'network_error', MINUTE);
    }

    if (status === 200 && body?.success === true && body.data && typeof body.data === 'object') {
      // current_time is the time of the lookup; kept in a cache it would be wrong.
      if (body.data.timezone) delete body.data.timezone.current_time;
      return { result: info(ip, deepFreeze(body.data)), ttl: cacheTtlMs, answered: true };
    }
    // Only the API's own "no such address" reply counts. Any other 404 (a proxy
    // or routing fault) is a failure that is tried again.
    if (status === 404 && body?.success === false) {
      return { result: info(ip, null, 'not_found'), ttl: cacheTtlMs, answered: true };
    }

    const code = typeof body?.error === 'string' ? body.error : status === 200 ? 'bad_response' : `http_${status}`;
    if (status === 401 || status === 403 || status === 429) {
      const wait = code === 'burst_limit_exceeded' ? SECOND : MINUTE;
      // A burst reply that arrives late must not cut a longer pause short.
      if (Date.now() + wait > paused.until) paused = { until: Date.now() + wait, code };
      return fail(code, 0, status);
    }
    return fail(code, MINUTE, status);
  }

  function find(ip) {
    const id = cacheKey(ip);
    const hit = cache.get(id);
    if (hit && hit.expires > Date.now()) return hit.result;
    // The last real answer. It is used when a new lookup can't be made, so a
    // failure doesn't turn a known country into an unknown one.
    const known = hit?.known;
    if (paused.until > Date.now()) return Promise.resolve(known ?? info(ip, null, paused.code));

    // The promise is cached, so requests that arrive together share one lookup.
    const entry = { expires: Infinity, known };
    entry.result = lookup(ip).then(({ result, ttl, answered }) => {
      entry.expires = Date.now() + ttl;
      if (answered) entry.known = result;
      return entry.known ?? result;
    });
    cache.delete(id);
    cache.set(id, entry);
    if (cache.size > maxEntries) cache.delete(cache.keys().next().value);
    return entry.result;
  }

  async function resolve(request) {
    if (skip && (await skip(request))) return info(null, null, 'skipped');
    const ip = publicIp(await getIp(request));
    if (!ip) {
      // A forwarded request with no public address usually means a proxy setting
      // is wrong, and then no visitor's country is ever known.
      if (!warnedNoPublicIp && request.headers['x-forwarded-for']) {
        warnedNoPublicIp = true;
        report('no_public_ip', undefined, 'no public address for a forwarded request. Check "trustProxy" or getIp.');
      }
      return info(null, null, 'no_public_ip');
    }
    const result = await find(ip);
    // Addresses in one IPv6 block share an answer, so put this visitor's own on it.
    return result.ip === ip ? result : Object.freeze({ ...result, ip });
  }

  fastify.decorateRequest('ipwho', null);
  fastify.addHook('onRequest', async function ipwhoLookup(request) {
    request.ipwho = await resolve(request);
  });
}

function countrySet(codes, name) {
  if (!Array.isArray(codes)) throw new TypeError(`${name}: pass an array of two-letter country codes`);
  const set = new Set();
  for (const value of codes) {
    const code = String(value).trim().toUpperCase();
    if (!code) continue;
    if (code === 'UK') throw new TypeError(`${name}: use "GB" for the United Kingdom`);
    if (code === 'EU') throw new TypeError(`${name}: "EU" is not a country. List each one, or check request.ipwho.isEU`);
    if (!/^[A-Z]{2}$/.test(code)) throw new TypeError(`${name}: "${value}" is not a two-letter country code`);
    set.add(code);
  }
  return set;
}

// How long onBlock has to send its response once it has finished.
const ON_BLOCK_WAIT = 5 * SECOND;

/**
 * Runs onBlock and makes sure the request gets answered: by what onBlock sends,
 * else by what it returns, else with an error. It is never left to hang.
 */
async function answer(onBlock, request, reply) {
  const { send } = reply;
  let sendCalled = false;
  let onSend;
  const sending = new Promise((resolve) => (onSend = resolve));
  reply.send = function watchedSend(payload) {
    sendCalled = true;
    onSend();
    return send.call(this, payload);
  };
  // A reply is "thenable". Without this, an async onBlock that returns one it
  // has not sent, such as `return reply.code(403)`, would never finish.
  reply.then = undefined;
  const answered = () => sendCalled || reply.sent || reply.raw.writableEnded;
  try {
    const value = await onBlock(request, reply);
    if (answered()) return;
    if (value !== undefined && value !== reply) {
      reply.send(value);
      return;
    }
    // Some helpers (a file or a view) send a moment after they return.
    let timer;
    await Promise.race([sending, new Promise((resolve) => (timer = setTimeout(resolve, ON_BLOCK_WAIT)))]);
    clearTimeout(timer);
    if (!answered()) throw new Error('ipwho: onBlock must send a response or return one');
  } finally {
    delete reply.send;
    delete reply.then;
  }
}

function gate(name, isBlocked, options) {
  const { unknown = 'allow', status = 403, onBlock } = options;
  if (unknown !== 'allow' && unknown !== 'block') {
    throw new TypeError(`${name}: unknown must be "allow" or "block"`);
  }
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    throw new TypeError(`${name}: status must be a whole number from 400 to 599`);
  }
  if (onBlock !== undefined && typeof onBlock !== 'function') {
    throw new TypeError(`${name}: onBlock must be a function`);
  }
  return async function ipwhoCountryGate(request, reply) {
    if (!request.ipwho) {
      throw new Error(`${name}: no lookup ran before it. Register the plugin first: fastify.register(ipwho)`);
    }
    const code = request.ipwho.countryCode;
    const blocked = code ? isBlocked(code) : unknown === 'block';
    if (!blocked) return undefined;
    reply.header('cache-control', 'private, no-store');
    if (onBlock) await answer(onBlock, request, reply);
    else reply.code(status).type('text/plain; charset=utf-8').send('Sorry, this is not available in your country.');
    return reply; // tells Fastify the request is answered
  };
}

/** A hook that refuses visitors from the listed countries. */
function blockCountries(codes, options = {}) {
  const set = countrySet(codes, 'blockCountries');
  return gate('blockCountries', (code) => set.has(code), options);
}

/** A hook that lets through only visitors from the listed countries (see `unknown`). */
function allowCountries(codes, options = {}) {
  const set = countrySet(codes, 'allowCountries');
  if (!set.size) throw new TypeError('allowCountries: the list is empty, which would block every country');
  return gate('allowCountries', (code) => !set.has(code), options);
}

// fastify-plugin makes the hook and request.ipwho apply where it is registered,
// not just inside the plugin.
const ipwho = fp(plugin, { fastify: '5.x', name: '@ipwho/fastify' });

module.exports = ipwho;
module.exports.default = ipwho;
module.exports.ipwho = ipwho;
module.exports.blockCountries = blockCountries;
module.exports.allowCountries = allowCountries;
