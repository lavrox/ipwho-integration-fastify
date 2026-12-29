'use strict';

// A real Fastify app, with a stand-in for the API. No key, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const Fastify = require('fastify');
const plugin = require('@ipwho/fastify');
const { ipwho, blockCountries, allowCountries } = require('@ipwho/fastify');
const { version } = require('@ipwho/fastify/package.json');

// A reply captured from GET /ip/91.0.0.1?get=geoLocation,timezone,currency,security
const GERMANY = require('./reply-91.0.0.1.json');

const json = (status, body) => new Response(JSON.stringify(body), { status });
const quiet = () => {};
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

function fakeApi(reply = () => json(200, GERMANY)) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return reply(url, init, calls.length);
  };
  return { calls, fetch };
}

const options = (api, extra) => ({ apiKey: 'test-key', fetch: api.fetch, onError: quiet, ...extra });

/**
 * A real app with the plugin registered. inject() connects from 127.0.0.1, which
 * is trusted as the proxy. `get(ip, url)` sends the address a proxy would add.
 */
async function serve(t, opts, setup = () => {}) {
  const app = Fastify({ trustProxy: '127.0.0.1' });
  t.after(() => app.close());
  await app.register(ipwho, opts);
  await setup(app);
  app.setNotFoundHandler(async (request) => request.ipwho);
  await app.ready();
  const get = (ip, url = '/') => app.inject({ url, headers: ip ? { 'x-forwarded-for': ip } : {} });
  get.body = async (ip, url) => (await get(ip, url)).json();
  get.app = app;
  return get;
}

test('sets country, currency, time zone and VPN/Tor flags', async (t) => {
  const get = await serve(t, options(fakeApi()));
  const body = await get.body('91.0.0.1');
  assert.equal(body.ip, '91.0.0.1');
  assert.equal(body.countryCode, 'DE');
  assert.equal(body.country, 'Germany');
  assert.equal(body.isEU, true);
  assert.equal(body.currency, 'EUR');
  assert.equal(body.timezone, 'Europe/Berlin');
  assert.equal(body.isVpn, false);
  assert.equal(body.isTor, false);
  assert.equal(body.error, null);
  assert.equal(body.data.geoLocation.postal_Code, '40211'); // the API's own key names
  assert.equal('current_time' in body.data.timezone, false);
});

test('works over a real connection, on routes and in the hooks after it', async (t) => {
  const api = fakeApi();
  const app = Fastify({ trustProxy: 'loopback' });
  t.after(() => app.close());
  await app.register(plugin, options(api)); // the default export
  app.addHook('preHandler', async (request) => assert.equal(request.ipwho.countryCode, 'DE'));
  app.get('/', async (request) => ({ countryCode: request.ipwho.countryCode }));
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  const res = await fetch(base, { headers: { 'X-Forwarded-For': '91.0.0.1' } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { countryCode: 'DE' });
});

test('registered inside a scope, it stays in that scope', async (t) => {
  const api = fakeApi();
  const app = Fastify({ trustProxy: '127.0.0.1' });
  t.after(() => app.close());
  await app.register(async (scope) => {
    await scope.register(ipwho, options(api));
    scope.get('/in', async (request) => ({ code: request.ipwho.countryCode }));
  });
  app.get('/out', async (request) => ({ has: 'ipwho' in request }));
  const headers = { 'x-forwarded-for': '91.0.0.1' };
  assert.deepEqual((await app.inject({ url: '/in', headers })).json(), { code: 'DE' });
  assert.deepEqual((await app.inject({ url: '/out', headers })).json(), { has: false });
  assert.equal(api.calls.length, 1);
});

test('an address with no known country gives nulls, not "in the EU"', async (t) => {
  // The shape returned for 2606:4700:4700::1111 on 29 December 2026.
  const api = fakeApi(() =>
    json(200, { success: true, data: { currency: null, geoLocation: { countryCode: null, country: null, is_in_eu: true } } }),
  );
  const get = await serve(t, options(api));
  const body = await get.body('2606:4700:4700::1111');
  assert.equal(body.countryCode, null);
  assert.equal(body.isEU, null);
  assert.equal(body.currency, null);
  assert.equal(body.timezone, null);
  assert.equal(body.isVpn, null);
  assert.equal(body.error, null);
});

test('sends the key in a header only, and refuses redirects', async (t) => {
  const api = fakeApi();
  const get = await serve(t, options(api));
  await get('91.0.0.1');
  const [{ url, init }] = api.calls;
  assert.equal(url, 'https://api.ipwho.org/ip/91.0.0.1?get=geoLocation,timezone,currency,security');
  assert.equal(init.headers['X-API-Key'], 'test-key');
  assert.equal(init.headers['User-Agent'], `ipwho-fastify/${version}`);
  assert.equal(init.redirect, 'manual');
  assert.ok(init.signal instanceof AbortSignal);
});

test('one lookup for repeat and simultaneous requests from one address', async (t) => {
  const api = fakeApi(async () => {
    await wait(30);
    return json(200, GERMANY);
  });
  const get = await serve(t, options(api));
  await Promise.all([get('91.0.0.1'), get('91.0.0.1'), get('91.0.0.1')]);
  await get('91.0.0.1');
  assert.equal(api.calls.length, 1);
});

test('looks an address up again when the cache time is over', async (t) => {
  const api = fakeApi();
  const get = await serve(t, options(api, { cacheTtlMs: 1 }));
  await get('91.0.0.1');
  await wait(10);
  await get('91.0.0.1');
  assert.equal(api.calls.length, 2);
});

test('keeps at most maxEntries addresses', async (t) => {
  const api = fakeApi();
  const get = await serve(t, options(api, { maxEntries: 1 }));
  await get('91.0.0.1');
  await get('91.0.0.2');
  await get('91.0.0.1');
  assert.equal(api.calls.length, 3);
});

test('private, local and reserved addresses are not sent to the API', async (t) => {
  const api = fakeApi();
  const get = await serve(t, options(api));
  for (const ip of [undefined, '10.0.0.1', '100.64.0.1', '172.31.0.1', '192.168.1.5', '192.0.2.1', '198.51.100.7',
    '203.0.113.9', '255.255.255.255', '::1', 'fd00::1', 'fe80::1%eth0', '2001:db8::1', '64:ff9b::5b00:1',
    '::ffff:127.0.0.1', '::ffff:a00:1', '0:0:0:0:0:ffff:c0a8:0101', 'garbage']) {
    assert.equal((await get.body(ip)).error, 'no_public_ip', String(ip));
  }
  assert.equal(api.calls.length, 0);
});

test('cleans ports and every IPv4-mapped spelling, and handles IPv6', async (t) => {
  const api = fakeApi();
  const get = await serve(t, options(api));
  assert.equal((await get.body('91.0.0.1:5555')).ip, '91.0.0.1');
  assert.equal((await get.body('::ffff:91.0.0.2')).ip, '91.0.0.2');
  assert.equal((await get.body('0:0:0:0:0:FFFF:91.0.0.3')).ip, '91.0.0.3');
  assert.equal((await get.body('::ffff:5b00:4')).ip, '91.0.0.4');
  assert.equal((await get.body('::ffff:5b00:5')).ip, '91.0.0.5'); // not one shared "IPv6 block"
  assert.equal((await get.body('[2a02:8100::1]:443')).ip, '2a02:8100::1');
  assert.equal(api.calls.length, 6);
});

test('IPv6 addresses in one /64 share a lookup, each keeping its own ip', async (t) => {
  const api = fakeApi();
  const get = await serve(t, options(api));
  assert.equal((await get.body('2a02:8100:1:2::1')).ip, '2a02:8100:1:2::1');
  const second = await get.body('2a02:8100:0001:0002:ffff:ffff:ffff:ffff');
  assert.equal(second.ip, '2a02:8100:0001:0002:ffff:ffff:ffff:ffff');
  assert.equal(second.countryCode, 'DE');
  assert.equal(api.calls.length, 1);
  await get('2a02:8100:1:3::1');
  await get('2a02:8100::1');
  assert.equal(api.calls.length, 3);
});

test('a visitor cannot pick their address past the trusted proxy', async (t) => {
  const get = await serve(t, options(fakeApi()));
  assert.equal((await get.body('8.8.4.4, 91.0.0.1')).ip, '91.0.0.1');
});

test('without trustProxy the header is ignored', async (t) => {
  const api = fakeApi();
  const app = Fastify();
  t.after(() => app.close());
  await app.register(ipwho, options(api));
  app.get('/', async (request) => request.ipwho);
  const res = await app.inject({ url: '/', headers: { 'x-forwarded-for': '91.0.0.1' } });
  assert.equal(res.json().error, 'no_public_ip');
  assert.equal(api.calls.length, 0);
});

// The README warns about this. If it fails, Fastify has changed: update the README.
test('this Fastify trusts no proxy when trustProxy is a number', async (t) => {
  const app = Fastify({ trustProxy: 1 });
  t.after(() => app.close());
  app.get('/', async (request) => ({ ip: request.ip }));
  const res = await app.inject({ url: '/', headers: { 'x-forwarded-for': '91.0.0.1' } });
  assert.equal(res.json().ip, '127.0.0.1');
});

test('getIp replaces request.ip, and may be async, as may skip', async (t) => {
  const get = await serve(t, options(fakeApi(), {
    getIp: async (request) => request.headers['x-real-ip'] || '91.0.0.9',
    skip: async (request) => request.url === '/health',
  }));
  assert.equal((await get.body()).ip, '91.0.0.9');
  assert.equal((await get.body(undefined, '/health')).error, 'skipped');
});

test('skip makes no lookup', async (t) => {
  const api = fakeApi();
  const get = await serve(t, options(api, { skip: (request) => request.url === '/health' }));
  assert.equal((await get.body('91.0.0.1', '/health')).error, 'skipped');
  assert.equal(api.calls.length, 0);
});

test('an error thrown by getIp goes to the error handler', async (t) => {
  const get = await serve(t, options(fakeApi(), { getIp: () => { throw new Error('boom'); } }));
  assert.equal((await get('91.0.0.1')).statusCode, 500);
});

test('failures never fail the request, and say why', async (t) => {
  const cases = [
    ['not_found', () => json(404, { success: false, message: 'Reserved range/Invalid IP address' })],
    ['invalid_api_key', () => json(401, { error: 'invalid_api_key' })],
    ['missing_entitlement', () => json(403, { error: 'missing_entitlement' })],
    ['rate_limit_exceeded', () => json(429, { error: 'rate_limit_exceeded' })],
    ['runtime_unavailable', () => json(503, { error: 'runtime_unavailable' })],
    ['http_500', () => json(500, { success: false, message: 'lookup error' })],
    ['http_404', () => new Response('<html>not found</html>', { status: 404 })],
    ['http_302', () => new Response(null, { status: 302, headers: { location: 'https://example.com' } })],
    ['bad_response', () => new Response('<html>', { status: 200 })],
    ['network_error', () => Promise.reject(new TypeError('fetch failed'))],
  ];
  for (const [code, reply] of cases) {
    const get = await serve(t, options(fakeApi(reply)));
    const res = await get('91.0.0.1');
    assert.equal(res.statusCode, 200, code);
    const body = res.json();
    assert.equal(body.error, code);
    assert.equal(body.countryCode, null, code);
    assert.equal(body.data, null, code);
  }
});

test('a slow API is given up on after timeoutMs, even if fetch ignores the signal', async (t) => {
  const api = fakeApi(() => new Promise(() => {}));
  const get = await serve(t, options(api, { timeoutMs: 20 }));
  assert.equal((await get.body('91.0.0.1')).error, 'timeout');
  assert.equal(api.calls[0].init.signal.aborted, true);
});

test('after a refusal it stops calling for a while', async (t) => {
  for (const status of [401, 403, 429]) {
    const api = fakeApi(() => json(status, { error: 'rate_limit_exceeded' }));
    const get = await serve(t, options(api));
    await get('91.0.0.1');
    assert.equal((await get.body('91.0.0.2')).error, 'rate_limit_exceeded');
    assert.equal(api.calls.length, 1, String(status));
  }
});

test('after a burst limit it calls again about a second later', async (t) => {
  const api = fakeApi((url, init, n) => (n === 1 ? json(429, { error: 'burst_limit_exceeded' }) : json(200, GERMANY)));
  const get = await serve(t, options(api));
  await get('91.0.0.1');
  await wait(1100);
  assert.equal((await get.body('91.0.0.1')).countryCode, 'DE');
});

test('a known country is kept when a later lookup fails or is refused', async (t) => {
  for (const status of [500, 429]) {
    const api = fakeApi((url, init, n) => (n === 1 ? json(200, GERMANY) : json(status, { error: 'rate_limit_exceeded' })));
    const get = await serve(t, options(api, { cacheTtlMs: 1 }), (app) => {
      app.addHook('onRequest', blockCountries(['DE']));
    });
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await get('91.0.0.1')).statusCode, 403, `${status}, request ${i + 1}`);
      await wait(10);
    }
  }
});

test('a late burst reply does not shorten a longer pause', async (t) => {
  const api = fakeApi(async (url, init, n) => {
    await wait(n === 1 ? 20 : 60);
    return json(429, { error: n === 1 ? 'rate_limit_exceeded' : 'burst_limit_exceeded' });
  });
  const get = await serve(t, options(api));
  await Promise.all([get('91.0.0.1'), get('91.0.0.2')]);
  assert.equal(api.calls.length, 2);
  await wait(1100);
  assert.equal((await get.body('91.0.0.3')).error, 'rate_limit_exceeded');
  assert.equal(api.calls.length, 2);
});

test('an async onError that rejects does not crash or fail the request', async (t) => {
  const onError = async () => {
    throw new Error('logger down');
  };
  const get = await serve(t, options(fakeApi(() => json(500, {})), { onError }));
  assert.equal((await get('91.0.0.1')).statusCode, 200);
  await wait(20); // an unhandled rejection would fail this test
});

test('errors reported to onError never contain the key', async (t) => {
  const seen = [];
  const api = fakeApi(() => Promise.reject(new TypeError('bad header: secret-key-123')));
  const get = await serve(t, { apiKey: 'secret-key-123', fetch: api.fetch, onError: (e) => seen.push(e) });
  await get('91.0.0.1');
  assert.equal(seen.length, 1);
  assert.doesNotMatch(`${seen[0].message} ${seen[0].stack} ${JSON.stringify(seen[0])}`, /secret-key-123/);
});

test("failures go to Fastify's logger by default, without the key", async (t) => {
  const lines = [];
  const app = Fastify({ trustProxy: '127.0.0.1', logger: { stream: { write: (line) => lines.push(line) } } });
  t.after(() => app.close());
  const api = fakeApi(() => json(500, {}));
  await app.register(ipwho, { apiKey: 'secret-key-123', fetch: api.fetch });
  app.get('/', async () => 'ok');
  await app.inject({ url: '/', headers: { 'x-forwarded-for': '91.0.0.1' } });
  assert.match(lines.join(''), /ipwho: lookup failed \(http_500, HTTP 500\)/);
  assert.doesNotMatch(lines.join(''), /secret-key-123/);
});

test('a throwing onError does not fail the request', async (t) => {
  const onError = () => {
    throw new Error('logger down');
  };
  const get = await serve(t, options(fakeApi(() => json(500, {})), { onError }));
  assert.equal((await get('91.0.0.1')).statusCode, 200);
});

test('warns once when a forwarded request has no public address', async (t) => {
  const seen = [];
  const get = await serve(t, options(fakeApi(), { onError: (e) => seen.push(e.message) }));
  await get(undefined);
  assert.equal(seen.length, 0); // local development: nothing forwarded, nothing to say
  await get('10.0.0.1');
  await get('10.0.0.2');
  assert.equal(seen.length, 1);
  assert.match(seen[0], /trustProxy/);
});

test('blockCountries works per route, per scope and across the app', async (t) => {
  const get = await serve(t, options(fakeApi()), async (app) => {
    app.get('/blocked', { onRequest: blockCountries(['de']) }, async () => 'in');
    app.get('/legal', { preHandler: blockCountries(['DE'], { status: 451 }) }, async () => 'in');
    app.get('/other', { onRequest: blockCountries(['FR']) }, async () => 'in');
    app.get('/custom', { onRequest: blockCountries(['DE'], { onBlock: (request, reply) => reply.redirect('/sorry') }) }, async () => 'in');
    app.get('/custom-async', {
      onRequest: blockCountries(['DE'], {
        onBlock: async (request, reply) => {
          await wait(5);
          reply.code(418).send({ country: request.ipwho.countryCode });
        },
      }),
    }, async () => 'in');
    await app.register(async (shop) => {
      shop.addHook('onRequest', blockCountries(['DE']));
      shop.get('/', async () => 'in');
    }, { prefix: '/shop' });
  });
  const blocked = await get('91.0.0.1', '/blocked');
  assert.equal(blocked.statusCode, 403);
  assert.equal(blocked.headers['cache-control'], 'private, no-store');
  assert.equal(blocked.body, 'Sorry, this is not available in your country.');
  assert.equal((await get('91.0.0.1', '/legal')).statusCode, 451);
  assert.equal((await get('91.0.0.1', '/other')).body, 'in');
  const custom = await get('91.0.0.1', '/custom');
  assert.equal(custom.statusCode, 302);
  assert.equal(custom.headers.location, '/sorry');
  assert.equal(custom.headers['cache-control'], 'private, no-store');
  const slow = await get('91.0.0.1', '/custom-async');
  assert.equal(slow.statusCode, 418);
  assert.deepEqual(slow.json(), { country: 'DE' });
  assert.equal((await get('91.0.0.1', '/shop')).statusCode, 403);
  assert.equal((await get('91.0.0.1', '/elsewhere')).statusCode, 200);
});

/** One refused request with this onBlock. `reached` says if the handler ran. */
async function refusedWith(t, onBlock, setup = () => {}) {
  let reached = false;
  const get = await serve(t, options(fakeApi()), (app) => {
    setup(app);
    app.get('/', { onRequest: blockCountries(['DE'], { onBlock }) }, async () => {
      reached = true;
      return 'in';
    });
  });
  const res = await get('91.0.0.1');
  assert.equal(reached, false);
  return res;
}

test('what onBlock returns without sending is sent', { timeout: 4000 }, async (t) => {
  assert.equal((await refusedWith(t, () => 'no entry')).body, 'no entry');
  assert.deepEqual((await refusedWith(t, () => ({ blocked: true }))).json(), { blocked: true });
  const later = await refusedWith(t, async (request, reply) => {
    reply.code(451);
    await wait(5);
    return { blocked: true };
  });
  assert.equal(later.statusCode, 451);
  assert.equal(later.headers['cache-control'], 'private, no-store');
});

test('onBlock that sends is answered once, however it returns', { timeout: 4000 }, async (t) => {
  // An onSend hook that takes its time: reply.sent is still false after send().
  const slowSend = (app) => app.addHook('onSend', async (request, reply, payload) => {
    await wait(20);
    return payload;
  });
  const cases = [
    (request, reply) => { reply.send('sent'); },
    (request, reply) => reply.send('sent'),
    async (request, reply) => reply.send('sent'),
    async (request, reply) => { await reply.send('sent'); },
    (request, reply) => { reply.send('sent'); return 'not this'; },
  ];
  for (const onBlock of cases) assert.equal((await refusedWith(t, onBlock, slowSend)).body, 'sent', String(onBlock));
});

test('onBlock may send a moment after it returns, as file and view helpers do', { timeout: 4000 }, async (t) => {
  const res = await refusedWith(t, async (request, reply) => {
    setTimeout(() => reply.code(410).send('later'), 30);
    return reply;
  });
  assert.equal(res.statusCode, 410);
  assert.equal(res.body, 'later');
});

test('onBlock that never answers is an error, not a hung request', { timeout: 9000 }, async (t) => {
  const results = await Promise.all([
    refusedWith(t, () => {}),
    refusedWith(t, async (request, reply) => reply.code(403)),
    refusedWith(t, (request, reply) => reply.code(403)),
  ]);
  // Fastify's error handler keeps an error status that was already set.
  assert.deepEqual(results.map((res) => res.statusCode), [500, 403, 403]);
  for (const res of results) {
    assert.match(res.body, /onBlock must send a response or return one/);
    assert.equal(res.headers['cache-control'], 'private, no-store');
  }
});

test('a refused request does not reach the handler', async (t) => {
  let reached = 0;
  const get = await serve(t, options(fakeApi()), (app) => {
    app.addHook('onRequest', blockCountries(['DE']));
    app.get('/', async () => (reached += 1));
  });
  assert.equal((await get('91.0.0.1')).statusCode, 403);
  assert.equal(reached, 0);
});

test('allowCountries lets through only the listed countries', async (t) => {
  const get = await serve(t, options(fakeApi()), (app) => {
    app.get('/eu', { onRequest: allowCountries(['DE', 'FR']) }, async () => 'in');
    app.get('/au', { onRequest: allowCountries(['AU']) }, async () => 'in');
  });
  assert.equal((await get('91.0.0.1', '/eu')).statusCode, 200);
  assert.equal((await get('91.0.0.1', '/au')).statusCode, 403);
});

test('an unknown country is let through, unless unknown is "block"', async (t) => {
  const get = await serve(t, options(fakeApi(() => json(500, {}))), (app) => {
    app.get('/lenient', { onRequest: [allowCountries(['AU']), blockCountries(['DE'])] }, async () => 'in');
    app.get('/strict', { onRequest: blockCountries(['DE'], { unknown: 'block' }) }, async () => 'in');
  });
  assert.equal((await get('91.0.0.1', '/lenient')).statusCode, 200);
  assert.equal((await get('91.0.0.1', '/strict')).statusCode, 403);
});

test('rules added after register() work without await', async (t) => {
  const app = Fastify({ trustProxy: '127.0.0.1' });
  t.after(() => app.close());
  app.register(ipwho, options(fakeApi()));
  app.addHook('onRequest', blockCountries(['FR']));
  app.register(async (scope) => scope.get('/', { onRequest: blockCountries(['DE']) }, async () => 'in'));
  const res = await app.inject({ url: '/', headers: { 'x-forwarded-for': '91.0.0.1' } });
  assert.equal(res.statusCode, 403);
});

test('a country rule without a lookup before it is an error, not a silent pass', async (t) => {
  // Not registered at all.
  const bare = Fastify();
  t.after(() => bare.close());
  bare.get('/', { onRequest: blockCountries(['DE']) }, async () => 'in');
  const missing = await bare.inject('/');
  assert.equal(missing.statusCode, 500);
  assert.match(missing.body, /fastify\.register\(ipwho\)/);

  // Added before the plugin was registered.
  const early = Fastify();
  t.after(() => early.close());
  early.addHook('onRequest', blockCountries(['DE']));
  early.register(ipwho, options(fakeApi()));
  early.register(async (scope) => scope.get('/', async () => 'in'));
  assert.equal((await early.inject('/')).statusCode, 500);
});

test('setup mistakes fail at start', async (t) => {
  const previous = process.env.IPWHO_API_KEY;
  delete process.env.IPWHO_API_KEY;
  t.after(() => {
    if (previous !== undefined) process.env.IPWHO_API_KEY = previous;
  });
  const start = async (opts) => {
    const app = Fastify();
    t.after(() => app.close());
    app.register(ipwho, opts);
    await app.ready();
  };
  await assert.rejects(start(), /IPWHO_API_KEY/);
  await assert.rejects(start({ apiKey: '  ' }), /IPWHO_API_KEY/);
  for (const bad of [{ timeoutMs: '1500' }, { timeoutMs: NaN }, { timeoutMs: 0 }, { cacheTtlMs: '50' },
    { maxEntries: NaN }, { maxEntries: 0 }, { getIp: 'x-real-ip' }, { skip: true }]) {
    await assert.rejects(start({ apiKey: 'k', ...bad }), TypeError, Object.keys(bad)[0]);
  }
  process.env.IPWHO_API_KEY = 'from-env';
  await start();
  delete process.env.IPWHO_API_KEY;

  assert.throws(() => blockCountries('DE'), /array/);
  assert.throws(() => blockCountries(['Germany']), /two-letter/);
  assert.throws(() => blockCountries(['UK']), /GB/);
  assert.throws(() => blockCountries(['EU']), /not a country/);
  assert.throws(() => allowCountries([]), /empty/);
  assert.throws(() => blockCountries(['DE'], { unknown: 'deny' }), /unknown/);
  assert.throws(() => blockCountries(['DE'], { status: '403' }), /status/);
  assert.throws(() => blockCountries(['DE'], { onBlock: '/sorry' }), /onBlock/);
  assert.doesNotThrow(() => blockCountries(''.split(',')));
});

test('works when imported as an ES module', async () => {
  const esm = await import('@ipwho/fastify');
  assert.equal(esm.default, ipwho);
  assert.equal(esm.ipwho, ipwho);
  assert.equal(esm.blockCountries, blockCountries);
  assert.equal(esm.allowCountries, allowCountries);
});
