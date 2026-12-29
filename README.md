# @ipwho/fastify

IP geolocation plugin for [Fastify](https://fastify.dev), using the [IPWho.org](https://www.ipwho.org) IP geolocation API. Register it and each request carries the visitor's country, currency, time zone and VPN and Tor flags. Block or allow countries with one hook.

One dependency, `fastify-plugin`. Fastify 5, tested on Node.js 20, 22 and 24. JavaScript (`require` or `import`), with TypeScript types.

## Install

```bash
npm install @ipwho/fastify
```

Until the first npm release, install from GitHub: `npm install github:lavrox/ipwho-integration-fastify`.

## Set up

Get an API key from the [free plan](https://www.ipwho.org/free-plan) (2,000 lookups a day, no card), and keep it on your server:

```bash
export IPWHO_API_KEY=your-key
```

## Use

```js
const fastify = require('fastify')({
  // trustProxy: '127.0.0.1', // ONLY behind your own proxy: see "Behind a proxy"
});
const ipwho = require('@ipwho/fastify');
const { blockCountries, allowCountries } = require('@ipwho/fastify');

fastify.register(ipwho); // sets request.ipwho

fastify.get('/', async (request) => {
  const { countryCode, currency, timezone, isVpn } = request.ipwho;
  return { countryCode, currency, timezone, isVpn };
});

// One route.
fastify.get('/shop', { onRequest: blockCountries(['AQ']) }, async () => 'Shop open.');

// A group of routes.
fastify.register(async (members) => {
  members.addHook('onRequest', allowCountries(['AU', 'NZ']));
  members.get('/', async () => 'Members.');
}, { prefix: '/members' });

fastify.listen({ port: 3000 });
```

With ES modules: `import ipwho, { blockCountries, allowCountries } from '@ipwho/fastify';`

With TypeScript, `request.ipwho` is typed as possibly `null`, so write `request.ipwho?.countryCode`.

## What `request.ipwho` holds

For the address `91.0.0.1`:

| Field | Example | |
| --- | --- | --- |
| `ip` | `"91.0.0.1"` | The public address that was looked up. |
| `countryCode` | `"DE"` | Two-letter country code. |
| `country` | `"Germany"` | |
| `isEU` | `true` | Is the country in the EU. |
| `currency` | `"EUR"` | The currency of the country. |
| `timezone` | `"Europe/Berlin"` | IANA time zone name. |
| `isVpn` | `false` | VPN flag. |
| `isTor` | `false` | Tor flag. |
| `data` | `{ geoLocation, timezone, currency, security }` | The API's reply, with its own key names (for example `postal_Code`). |
| `error` | `null` | Why there is no answer, if there is none. |

Any field can be `null`. `region` and `city` often are. Location from an IP address is an estimate, and a visitor using a VPN can appear to be in another country. The VPN and Tor flags are basic signals, not a fraud check.

## Block or allow countries

```js
fastify.addHook('onRequest', blockCountries(['AQ']));       // the whole app: 403 for these
blockCountries(['AQ'], { status: 451 });                    // your own status
allowCountries(['AU'], { unknown: 'block' });               // only these
blockCountries(['AQ'], {
  onBlock: (request, reply) => reply.redirect('/not-available'), // your own response
});
```

Each makes a hook for `onRequest` or `preHandler`. `onBlock` sends a response or returns what to send; if it does neither within 5 seconds of finishing, the request fails with an error. Register `ipwho` before you add them: a rule with no lookup before it fails the request with an error. If an app-wide rule redirects, make sure the rule does not also cover the page it redirects to. A refusal is marked `Cache-Control: private, no-store`. If a CDN or page cache answers without running your app, your rules don't run, so don't let it cache the pages you guard.

## When there is no answer

**By default, a visitor whose country is unknown is let through**, by both `blockCountries` and `allowCountries`. This includes the case where your daily lookups have run out. Pass `unknown: 'block'` to refuse unknown visitors instead. That also refuses visitors on your own machine or private network, and every new visitor while lookups can't be made.

A country that is already known stays known: if a later lookup for that address fails or is refused, the last answer is used.

A failed lookup never fails the request (an error thrown by your own `getIp` or `skip` goes to Fastify's error handler). `request.ipwho.error` says what happened:

| `error` | Meaning |
| --- | --- |
| `no_public_ip` | The address is private, local or missing. Nothing was sent. |
| `not_found` | The API does not recognise the address. |
| `skipped` | Your `skip` function returned true. |
| `timeout`, `network_error`, `bad_response`, `http_500`, `runtime_unavailable` and similar | The lookup failed. It is tried again after a minute. |
| `invalid_api_key`, `missing_entitlement`, `rate_limit_exceeded`, `burst_limit_exceeded` and other [API refusals](https://www.ipwho.org/docs/gettingstarted/errors) (401, 403, 429) | The API refused. The plugin stops calling for a minute (a second for the burst limit), then tries again. |

Failures are logged with `fastify.log.warn`. Fastify's logger is off unless you turn it on (`logger: true`), so turn it on or pass `onError` to see them. Your key is never in them.

## Behind a proxy

The plugin looks up `request.ip`, which follows Fastify's [`trustProxy`](https://fastify.dev/docs/latest/Reference/Server/#trustproxy) option. Behind a proxy or load balancer, set it to the addresses or ranges of the proxies you control:

```js
require('fastify')({ trustProxy: '127.0.0.1' });              // a proxy on the same machine
require('fastify')({ trustProxy: ['10.0.0.0/8', 'loopback'] }); // your own ranges
```

Do not use a number: current Fastify 5 releases trust no proxy when `trustProxy` is a number. Too narrow, and every visitor looks like your proxy: they all get no country, or the proxy's country, and no error says so. Too wide, or `true`, and a visitor can choose their own address and get past your rules. With no proxy, leave it unset. On a host that puts the address in its own header, pass `getIp`:

```js
fastify.register(ipwho, { getIp: (request) => request.headers['cf-connecting-ip'] }); // only if every request comes through Cloudflare
```

The guide to [a visitor's real IP address](https://www.ipwho.org/guides/get-visitor-ip-address) covers common hosts.

## Lookups and caching

Each new visitor address uses one lookup (IPv6 addresses in the same /64 share one). The answer is kept in memory for 24 hours, and requests that arrive together share one lookup. A restart empties the cache, and each process keeps its own. Every request where the plugin is registered is looked up, including static files and unknown paths: register it inside a scope, or use `skip`, to leave some out. Bots have IP addresses too, so count their traffic when you choose a plan.

## Options

| Option | Default | |
| --- | --- | --- |
| `apiKey` | `process.env.IPWHO_API_KEY` | Sent in the `X-API-Key` header, never in the URL. |
| `timeoutMs` | `1500` | Longest a request waits for a lookup. |
| `cacheTtlMs` | 24 hours | How long an answer is kept. |
| `maxEntries` | `10000` | Most addresses kept in memory. |
| `getIp(request)` | `request.ip` | Where the visitor's address comes from. |
| `skip(request)` | none | Return true to make no lookup. Country rules then treat the country as unknown. |
| `onError(error)` | `fastify.log.warn` | Has `error.code` and `error.status`. |
| `fetch` | global `fetch` | For tests or an outbound proxy. |

## Privacy

The plugin sends visitors' IP addresses to IPWho.org. IP addresses can be personal data, so say so in your privacy notice.

## Links

- [IPWho.org](https://www.ipwho.org)
- [Free API key](https://www.ipwho.org/free-plan)
- [API documentation](https://www.ipwho.org/docs)
- [Block or redirect visitors by country in Node.js](https://www.ipwho.org/guides/block-countries-nodejs)
- [Source](https://github.com/lavrox/ipwho-integration-fastify)

Built and run by [Lavrox](https://lavrox.com). MIT licence.
