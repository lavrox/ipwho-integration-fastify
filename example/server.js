'use strict';

// Run from the repository root:
//   npm install
//   IPWHO_API_KEY=your-key TRUSTED_PROXY=127.0.0.1 npm run example
//   curl -H 'X-Forwarded-For: 91.0.0.1' http://localhost:3000/
// TRUSTED_PROXY=127.0.0.1 lets the header above stand in for a visitor's address
// while you test. In production, list the addresses of your own proxies.
const Fastify = require('fastify');
const ipwho = require('@ipwho/fastify');
const { blockCountries, allowCountries } = require('@ipwho/fastify');

async function main() {
  const fastify = Fastify({ logger: true, trustProxy: process.env.TRUSTED_PROXY || false });
  await fastify.register(ipwho, { skip: (request) => request.url === '/favicon.ico' });

  fastify.get('/', async (request) => {
    const { countryCode, currency, timezone, isVpn, isTor, error } = request.ipwho;
    return { countryCode, currency, timezone, isVpn, isTor, error };
  });

  // Refused for the listed countries.
  fastify.get('/shop', { onRequest: blockCountries((process.env.BLOCKED_COUNTRIES || 'AQ').split(',')) }, async (request) => {
    return `Shop open. Prices in ${request.ipwho.currency || 'USD'}.\n`;
  });

  // Only for Australia and New Zealand, and refused when the country is unknown.
  fastify.get('/anz', { onRequest: allowCountries(['AU', 'NZ'], { unknown: 'block' }) }, async () => 'Kia ora, and g’day.\n');

  await fastify.listen({ port: Number(process.env.PORT || 3000) });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
