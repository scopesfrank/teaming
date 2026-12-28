'use strict';
/**
 * Teaming - Rate-Limiter: Client-IP-Bestimmung (node --test, ohne Netzwerk).
 *
 * Prueft die Reihenfolge: CF-Connecting-IP (vom Proxy gesetzt) vor
 * X-Forwarded-For (client-spoofbar), ohne Vertrauensstellung Socket-Adresse.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const { clientIp } = require('../ratelimit.js');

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
