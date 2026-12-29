#!/usr/bin/env bash
# Packs the package and installs it into a scratch project the way a user would:
# require(), import, and a request through the plugin.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

tarball=$(cd "$root" && npm pack --silent --pack-destination "$work")

cd "$work"
echo '{"name":"consumer","private":true}' > package.json
npm install --silent --no-audit --no-fund fastify@5 "$work/$tarball"

cat > smoke.cjs <<'JS'
const assert = require('node:assert/strict');
const fastify = require('fastify')({ trustProxy: '127.0.0.1' });
const ipwho = require('@ipwho/fastify');
const { blockCountries } = require('@ipwho/fastify');
const reply = { success: true, data: { geoLocation: { countryCode: 'DE' } } };
fastify.register(ipwho, { apiKey: 'k', fetch: async () => new Response(JSON.stringify(reply)) });
fastify.register(async (app) => {
  app.get('/', async (request) => request.ipwho);
  app.get('/blocked', { onRequest: blockCountries(['DE']) }, async () => 'in');
});
(async () => {
  const headers = { 'x-forwarded-for': '91.0.0.1' };
  assert.equal((await fastify.inject({ url: '/', headers })).json().countryCode, 'DE');
  assert.equal((await fastify.inject({ url: '/blocked', headers })).statusCode, 403);
  await fastify.close();
})();
JS
node smoke.cjs
node --input-type=module -e "import ipwho, { blockCountries, allowCountries } from '@ipwho/fastify';
  if (![ipwho, blockCountries, allowCountries].every((f) => typeof f === 'function')) process.exit(1);"
# An ES module TypeScript project, against the installed package.
npm install --silent --no-audit --no-fund typescript@5.9 @types/node@22
cp "$root/test/types.mts" smoke.mts
npx tsc --noEmit --strict --target es2022 --module nodenext --types node smoke.mts
echo "package: ok"
