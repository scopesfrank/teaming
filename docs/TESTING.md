# Testing

## Run the full suite locally

```bash
npm ci
npm test          # node --test
```

`npm test` runs everything under `tests/`. It covers two levels:

- **Server level** (`api.test.js`, `security.test.js`, `medien.test.js`): starts the real
  server on a random port with a temporary database and exercises the HTTP API, WebSocket
  relay and security controls (headers, input validation, rate limiting, origin checks).
- **DOM/UI level** (`a11y.test.js`, `beitritt-dialog.test.js`, `chat-layout.test.js`,
  `links.test.js`, `ui-*.test.js`): drives a headless Chrome over the DevTools protocol and
  therefore needs a local Chrome/Chromium.

## CI

`.github/workflows/ci.yml` runs the **server-level** tests on a clean runner (`npm ci` + the
non-browser test files). The DOM/UI tests need a local headless browser and are run locally.

## Release gate

`npm run gate` (`scripts/gate.cjs`) performs a static self-check of the repository
(no secrets, gitignore hygiene, security expectations). It is a local/manual step for a
release and is **not** wired into CI - `ci.yml` runs only `npm ci` plus the server-level test files.
