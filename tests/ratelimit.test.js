'use strict';
/**
 * Teaming - Rate-Limiter: Client-IP-Bestimmung (node --test, ohne Netzwerk).
 *
 * Prueft die Reihenfolge: CF-Connecting-IP (vom Proxy gesetzt) vor
 * X-Forwarded-For (client-spoofbar), ohne Vertrauensstellung Socket-Adresse.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const { createRateLimiter, clientIp, wsLimiter } = require('../ratelimit.js');

const CF = 'cf-ip';
const XFF = 'xff-ip';
const HOP = 'proxy-hop';
const SOCK = 'socket-ip';

test('clientIp bevorzugt CF-Connecting-IP vor X-Forwarded-For', () => {
  const req = {
    headers: { 'cf-connecting-ip': CF, 'x-forwarded-for': XFF + ', ' + HOP },
    socket: { remoteAddress: SOCK },
  };
  assert.strictEqual(clientIp(req, true), CF);
});

test('clientIp faellt auf X-Forwarded-For zurueck (erster Eintrag)', () => {
  const req = {
    headers: { 'x-forwarded-for': ' ' + XFF + ' , ' + HOP },
    socket: { remoteAddress: SOCK },
  };
  assert.strictEqual(clientIp(req, true), XFF);
});

test('clientIp nimmt ohne Vertrauensstellung die Socket-Adresse', () => {
  const req = {
    headers: { 'cf-connecting-ip': CF, 'x-forwarded-for': XFF },
    socket: { remoteAddress: SOCK },
  };
  assert.strictEqual(clientIp(req, false), SOCK);
});

test('clientIp liefert ohne Socket die Socket-Adresse oder unbekannt', () => {
  const req = { headers: { 'cf-connecting-ip': CF } };
  assert.strictEqual(clientIp(req, true), 'unbekannt');
  const req2 = { headers: { 'cf-connecting-ip': CF }, socket: {} };
  assert.strictEqual(clientIp(req2, false), 'unbekannt');
  assert.strictEqual(clientIp(null), 'unbekannt');
});

/* ---- createRateLimiter / wsLimiter ------------------------------------- */

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
}

/* Uhr steuern, damit Fensterablauf ohne echtes Warten pruefbar ist. */
function mitUhr(start, fn) {
  const orig = Date.now;
  let jetzt = start;
  Date.now = () => jetzt;
  const uhr = { vor(ms) { jetzt += ms; } };
  try { return fn(uhr); } finally { Date.now = orig; }
}

test('createRateLimiter: erlaubt max Treffer, danach 429 mit Retry-After', () => {
  mitUhr(1000000, () => {
    const lim = createRateLimiter({ windowMs: 60000, max: 2, key: () => 'k', meldung: 'zu viel' });
    let durch = 0;
    lim({}, fakeRes(), () => durch++);
    lim({}, fakeRes(), () => durch++);
    assert.strictEqual(durch, 2, 'erste max Treffer muessen durchgehen');
    const r = fakeRes();
    lim({}, r, () => durch++);
    assert.strictEqual(durch, 2, 'Treffer ueber max darf nicht durch');
    assert.strictEqual(r.statusCode, 429);
    assert.strictEqual(r.headers['Retry-After'], '60');
    assert.deepStrictEqual(r.body, { error: 'zu viel', retry_after: 60 });
  });
});

test('createRateLimiter: nach Ablauf des Fensters wieder erlaubt', () => {
  mitUhr(1100000, (uhr) => {
    const lim = createRateLimiter({ windowMs: 60000, max: 1, key: () => 'k' });
    let durch = 0;
    lim({}, fakeRes(), () => durch++);
    const blockiert = fakeRes();
    lim({}, blockiert, () => durch++);
    assert.strictEqual(blockiert.statusCode, 429);
    uhr.vor(30000);
    const halb = fakeRes();
    lim({}, halb, () => durch++);
    assert.strictEqual(halb.statusCode, 429, 'vor Fensterende noch gesperrt');
    assert.strictEqual(halb.headers['Retry-After'], '30');
    uhr.vor(30001);
    const frei = fakeRes();
    lim({}, frei, () => durch++);
    assert.strictEqual(frei.statusCode, 200);
    assert.strictEqual(durch, 2);
  });
});

test('createRateLimiter: verschiedene Schluessel bremsen sich nicht gegenseitig', () => {
  mitUhr(1200000, () => {
    const lim = createRateLimiter({ windowMs: 60000, max: 1, key: (req) => req.k });
    let durch = 0;
    lim({ k: 'a' }, fakeRes(), () => durch++);
    const a2 = fakeRes();
    lim({ k: 'a' }, a2, () => durch++);
    assert.strictEqual(a2.statusCode, 429);
    const b1 = fakeRes();
    lim({ k: 'b' }, b1, () => durch++);
    assert.strictEqual(b1.statusCode, 200, 'anderer Schluessel muss frei sein');
    assert.strictEqual(durch, 2);
  });
});

test('createRateLimiter: leerer Schluessel faellt auf unbekannt zurueck', () => {
  mitUhr(1300000, () => {
    const lim = createRateLimiter({ windowMs: 10000, max: 1, key: () => undefined });
    let durch = 0;
    lim({}, fakeRes(), () => durch++);
    const r = fakeRes();
    lim({}, r, () => durch++);
    assert.strictEqual(durch, 1);
    assert.strictEqual(r.statusCode, 429);
  });
});

test('createRateLimiter: Schluessel werden auf 200 Zeichen gekuerzt', () => {
  mitUhr(1400000, () => {
    const lim = createRateLimiter({ windowMs: 10000, max: 1, key: (req) => req.k });
    let durch = 0;
    lim({ k: 'a'.repeat(250) }, fakeRes(), () => durch++);
    const r = fakeRes();
    lim({ k: 'a'.repeat(200) + 'andere' }, r, () => durch++);
    assert.strictEqual(durch, 1, 'gekuerzte Schluessel teilen sich den Zaehler');
    assert.strictEqual(r.statusCode, 429);
  });
});

test('createRateLimiter: Standardwerte 60 Treffer je Minute', () => {
  mitUhr(1500000, () => {
    const lim = createRateLimiter({});
    let durch = 0;
    for (let i = 0; i < 60; i++) lim({}, fakeRes(), () => durch++);
    assert.strictEqual(durch, 60);
    const r = fakeRes();
    lim({}, r, () => durch++);
    assert.strictEqual(durch, 60);
    assert.strictEqual(r.statusCode, 429);
    assert.strictEqual(r.body.retry_after, 60);
  });
});

test('wsLimiter: begrenzt je Socket und setzt nach dem Fenster zurueck', () => {
  mitUhr(2000000, (uhr) => {
    const erlaubt = wsLimiter({ windowMs: 10000, max: 2 });
    const ws = {};
    assert.strictEqual(erlaubt(ws), true);
    assert.strictEqual(erlaubt(ws), true);
    assert.strictEqual(erlaubt(ws), false, 'dritte Nachricht im Fenster muss abgelehnt werden');
    assert.strictEqual(erlaubt({}), true, 'anderer Socket zaehlt getrennt');
    uhr.vor(10001);
    assert.strictEqual(erlaubt(ws), true, 'nach Fensterablauf wieder erlaubt');
  });
});
