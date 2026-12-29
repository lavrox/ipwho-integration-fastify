# Contributing to @ipwho/fastify

Notes for maintainers. To use the package, see the [README](README.md).

## Development

```bash
npm install
npm test                 # a real Fastify app against a stand-in API
npm run test:types       # the TypeScript typings
npm run test:package     # packs the tarball and installs it with Fastify 5 (needs network for npm)
```

CI (`.github/workflows/ci.yml`) runs the tests on every pull request on Node.js 20, 22 and 24, and on 22 also the typings, the package check and the example. It has no API key and makes no calls to api.ipwho.org. Nothing here has checked against the live API.

`test/reply-91.0.0.1.json` is a reply captured from the live API.

## Publishing to npm

From a fresh clone of `main`: `npm ci && npm test && npm publish --access public`. `prepublishOnly` runs the tests again. Before the first release, delete the "Until the first npm release" line from the README.

## Layout

`index.js` (the plugin and country hooks; no build step) · `index.mjs` (ES module entry) · `index.d.ts` and `index.d.mts` (types for `require` and `import`) · `test/` · `example/server.js` · `scripts/check-package.sh`.
