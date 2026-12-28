'use strict';
/**
 * Teaming — Sicherheit & Robustheit (node --test).
 *
 * Prüft die Härtung gegen typische Angriffe:
 *  - Sicherheits-Header (CSP, nosniff, Frame-Schutz, Referrer-Policy)
 *  - keine Interna in Fehlerantworten (kein Stacktrace), ungültiges JSON -> 400
 *  - Brute-Force-Bremse beim Login (429 + Retry-After)
 *  - Signaturschlüssel: altes Standardgeheimnis wird nicht mehr akzeptiert
 *  - Supervisor: reservierte Adresse, Erkennung per supervisor.json (Name + E-Mail)
 *  - Auslieferung: supervisor.json / .teaming-secret sind nicht abrufbar
 *  - WebSocket: fremde Herkunft wird abgewiesen
 *  - Eingabeprüfung: ungültige E-Mail, überlange Felder
 *
 * Hinweis: E-Mail-Adressen werden programmatisch zusammengesetzt (kein Literal
 * im Quelltext).
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');

process.env.TEAMING_HTTP = '1';
const { createServer } = require('../server');
const { makeSupervisor } = require('../scripts/make-supervisor');

const AT = String.fromCharCode(64);
const DOMAIN = 'teaming' + String.fromCharCode(46) + 'test';
const em = (lokal) => lokal + AT + DOMAIN;
const PASSWORD = 'geheim123';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-sec-'));
const SUPER_DATEI = path.join(TMP, 'supervisor.json');
const SUP_MAIL = em('leitung');

let srv, base, auth;
const offene = [];

before(async () => {
  fs.writeFileSync(SUPER_DATEI, JSON.stringify({ name: 'Leitung Person', email: SUP_MAIL }), 'utf8');
  srv = createServer({
    dbPath: path.join(TMP, 'sec.db'),
    jwtSecret: 'test-secret-sec',
    supervisorDatei: SUPER_DATEI,
    limits: { register: 100 },   /* Login-Bremse bleibt bei 10, Registrierungen nur für diesen Testlauf erhöht */
  });
  const addr = await srv.start(0);
  base = 'http://localhost:' + addr.port;

  srv2 = srv;   /* Alias für die Lesbarkeit */
  const r = await post('/api/register', { name: 'Normalo', email: em('normal'), password: PASSWORD });
  assert.strictEqual(r.status, 201);
  auth = { Authorization: 'Bearer ' + (await r.json()).token };
});

let srv2;
after(async () => {
  for (const ws of offene) { try { ws.close(); } catch (e) {} }
  await srv.close();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
});

function post(pfad, body, headers = {}) {
  return fetch(base + pfad, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
}
function roh(pfad, body, headers = {}) {
  return fetch(base + pfad, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
}

test('Sicherheits-Header sind gesetzt (Seite und API)', async () => {
  for (const pfad of ['/', '/api/me']) {
    const res = await fetch(base + pfad, { headers: auth });
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'self'/);
    assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.strictEqual(res.headers.get('referrer-policy'), 'no-referrer');
    assert.strictEqual(res.headers.get('x-powered-by'), null, 'x-powered-by verrät den Server');
  }
});

test('Unbekannter API-Pfad liefert JSON statt HTML', async () => {
  const res = await fetch(base + '/api/gibtsnicht');
  assert.strictEqual(res.status, 404);
  assert.match(res.headers.get('content-type') || '', /application\/json/);
  assert.ok((await res.json()).error);
});

test('Ungültiges JSON -> 400 ohne Stacktrace', async () => {
  const res = await roh('/api/login', '{kaputt');
  assert.strictEqual(res.status, 400);
  const text = await res.text();
  assert.ok(!/ at |node:internal|SyntaxError/.test(text), 'Antwort enthält Interna: ' + text.slice(0, 200));
  assert.match(text, /ungültige Anfrage|error/);
});

test('Eingabeprüfung: E-Mail-Format und Feldlängen', async () => {
  const schlechteMail = await post('/api/register', { name: 'X', email: 'keine-adresse', password: PASSWORD });
  assert.strictEqual(schlechteMail.status, 400);
  const langesPasswort = await post('/api/register', { name: 'X', email: em('lang'), password: 'a'.repeat(300) });
  assert.strictEqual(langesPasswort.status, 400);
  const langerName = await post('/api/register', { name: 'n'.repeat(500), email: em('name'), password: PASSWORD });
  assert.strictEqual(langerName.status, 201, 'überlanger Name wird gekürzt, nicht abgelehnt');
});

test('Login-Bremse: nach 10 Fehlversuchen 429 mit Retry-After', async () => {
  const mail = em('bremse');
  await post('/api/register', { name: 'Bremse', email: mail, password: PASSWORD });
  let letzte = null;
  for (let i = 0; i < 10; i++) letzte = await post('/api/login', { email: mail, password: 'falsch' });
  assert.strictEqual(letzte.status, 401);
  const gesperrt = await post('/api/login', { email: mail, password: 'falsch' });
  assert.strictEqual(gesperrt.status, 429, '11. Versuch muss gebremst werden');
  assert.ok(Number(gesperrt.headers.get('retry-after')) > 0);
  /* Auch das richtige Kennwort wird während der Sperre nicht durchgelassen. */
  const richtig = await post('/api/login', { email: mail, password: PASSWORD });
  assert.strictEqual(richtig.status, 429);
});

test('Token mit dem früheren Standardgeheimnis wird abgewiesen', async () => {
  const gefaelscht = jwt.sign({ id: 1, name: 'Angreifer', email: em('boese') }, 'teaming-dev-secret-change-me', { expiresIn: '1h' });
  const res = await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + gefaelscht } });
  assert.strictEqual(res.status, 401, 'gefälschtes Token wurde akzeptiert');
});

test('Supervisor: reservierte Adresse kann sich nicht selbst registrieren', async () => {
  const res = await post('/api/register', { name: 'Eindringling', email: SUP_MAIL, password: PASSWORD });
  assert.strictEqual(res.status, 403);
});

test('Supervisor: per supervisor.json benanntes Konto gilt als Supervisor', async () => {
  const r = makeSupervisor(srv.db, SUP_MAIL, PASSWORD);
  assert.ok(r.id > 0);
  const login = await post('/api/login', { email: SUP_MAIL, password: PASSWORD });
  assert.strictEqual(login.status, 200);
  const body = await login.json();
  assert.strictEqual(body.user.supervisor, true);
  assert.deepStrictEqual(body.user.supervisor_ref, { name: 'Leitung Person', email: SUP_MAIL });

  const token = body.token;
  const me = await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + token } });
  assert.strictEqual((await me.json()).user.supervisor, true);

  /* Verwaltung nur für den Supervisor */
  const rooms = await fetch(base + '/api/supervisor/rooms', { headers: { Authorization: 'Bearer ' + token } });
  assert.strictEqual(rooms.status, 200);
  const fremd = await fetch(base + '/api/supervisor/rooms', { headers: auth });
  assert.strictEqual(fremd.status, 403);
});

test('Supervisor-Dateien werden nicht ausgeliefert', async () => {
  for (const pfad of ['/supervisor.json', '/.teaming-secret', '/supervisor.example.json']) {
    const res = await fetch(base + pfad);
    assert.strictEqual(res.status, 404, pfad + ' ist abrufbar!');
  }
});

test('WebSocket: fremde Herkunft wird abgewiesen, eigene akzeptiert', async () => {
  const mail = em('sock');
  const reg = await post('/api/register', { name: 'Sock', email: mail, password: PASSWORD });
  const token = (await reg.json()).token;
  const wsUrl = base.replace('http', 'ws') + '/ws?token=' + encodeURIComponent(token);

  const fremd = new WebSocket(wsUrl, { headers: { origin: 'https://boese.example' } });
  offene.push(fremd);
  const fremdCode = await new Promise((res, rej) => {
    fremd.on('close', (code) => res(code));
    fremd.on('error', rej);
    setTimeout(() => rej(new Error('fremde Herkunft wurde nicht geschlossen')), 5000);
  });
  assert.strictEqual(fremdCode, 1008);

  const eigen = new WebSocket(wsUrl, { headers: { origin: base } });
  offene.push(eigen);
  const hello = await new Promise((res, rej) => {
    eigen.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'hello') res(m); });
    eigen.on('error', rej);
    setTimeout(() => rej(new Error('eigene Herkunft wurde nicht akzeptiert')), 5000);
  });
  assert.strictEqual(hello.user.name, 'Sock');
});

test('WebSocket: mic-state, video-state und leave brauchen Raumzugriff', async () => {
  const regChef = await post('/api/register', { name: 'Raumchef', email: em('chef'), password: PASSWORD });
  const regFremd = await post('/api/register', { name: 'Fremd', email: em('fremd'), password: PASSWORD });
  assert.strictEqual(regChef.status, 201);
  assert.strictEqual(regFremd.status, 201);
  const chef = await regChef.json();
  const fremd = await regFremd.json();

  const angelegt = await post('/api/rooms', { name: 'Geschlossen' }, { Authorization: 'Bearer ' + chef.token });
  assert.strictEqual(angelegt.status, 201);
  const roomId = (await angelegt.json()).room.id;

  const oeffne = (token) => new Promise((res, rej) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/ws?token=' + encodeURIComponent(token), { headers: { origin: base } });
    offene.push(ws);
    ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'hello') res(ws); });
    ws.on('error', rej);
    setTimeout(() => rej(new Error('hello blieb aus')), 5000);
  });
  const warte = async (bedingung, ms = 3000) => {
    const ende = Date.now() + ms;
    while (Date.now() < ende) {
      if (bedingung()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Bedingung nicht erfüllt');
  };

  const wsChef = await oeffne(chef.token);
  const wsFremd = await oeffne(fremd.token);
  const beimChef = [];
  const beimFremd = [];
  wsChef.on('message', (d) => beimChef.push(JSON.parse(d.toString())));
  wsFremd.on('message', (d) => beimFremd.push(JSON.parse(d.toString())));

  wsChef.send(JSON.stringify({ type: 'enter', room_id: roomId }));
  await warte(() => beimChef.some((m) => m.type === 'presence-list' && m.room_id === roomId));

  wsFremd.send(JSON.stringify({ type: 'mic-state', room_id: roomId, on: true }));
  wsFremd.send(JSON.stringify({ type: 'video-state', room_id: roomId, on: false }));
  wsFremd.send(JSON.stringify({ type: 'leave', room_id: roomId }));

  await warte(() => beimFremd.filter((m) => m.type === 'error').length >= 3);
  await new Promise((r) => setTimeout(r, 200));

  assert.strictEqual(beimFremd.filter((m) => m.type === 'error').length, 3, 'jede Nachricht muss einen Fehler ergeben');
  assert.deepStrictEqual(beimFremd.filter((m) => m.type !== 'error' && m.type !== 'hello'), [], 'Nicht-Mitglied bekommt keine Raum-Nachrichten');
  assert.deepStrictEqual(beimChef.filter((m) => m.type === 'mic-state' || m.type === 'video-state'), [], 'kein Broadcast an Mitglieder');
});

test('Bildschirmfreigabe endet mit Verbindungsabbruch oder leave des Teilenden', async () => {
  const regTeiler = await post('/api/register', { name: 'Teiler', email: em('teiler'), password: PASSWORD });
  const regGast = await post('/api/register', { name: 'Gast', email: em('gast'), password: PASSWORD });
  assert.strictEqual(regTeiler.status, 201);
  assert.strictEqual(regGast.status, 201);
  const teiler = await regTeiler.json();
  const gast = await regGast.json();

  const angelegt = await post('/api/rooms', { name: 'Bildschirm' }, { Authorization: 'Bearer ' + teiler.token });
  assert.strictEqual(angelegt.status, 201);
  const roomId = (await angelegt.json()).room.id;
  const mitglied = await post('/api/rooms/' + roomId + '/members', { email: em('gast') }, { Authorization: 'Bearer ' + teiler.token });
  assert.strictEqual(mitglied.status, 201);

  const oeffne = (token) => new Promise((res, rej) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/ws?token=' + encodeURIComponent(token), { headers: { origin: base } });
    offene.push(ws);
    ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'hello') res(ws); });
    ws.on('error', rej);
    setTimeout(() => rej(new Error('hello blieb aus')), 5000);
  });
  const warte = async (bedingung, ms = 3000) => {
    const ende = Date.now() + ms;
    while (Date.now() < ende) {
      if (bedingung()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Bedingung nicht erfüllt');
  };
  const sammle = (ws) => { const liste = []; ws.on('message', (d) => liste.push(JSON.parse(d.toString()))); return liste; };
  const eintritt = async (ws, liste) => {
    ws.send(JSON.stringify({ type: 'enter', room_id: roomId }));
    await warte(() => liste.some((m) => m.type === 'presence-list' && m.room_id === roomId));
  };

  /* Fall 1: Verbindung des Teilenden bricht ab, ohne dass er sich abmeldet. */
  const wsTeiler = await oeffne(teiler.token);
  const beimTeiler = sammle(wsTeiler);
  await eintritt(wsTeiler, beimTeiler);

  const wsZuschauer = await oeffne(gast.token);
  const beimZuschauer = sammle(wsZuschauer);
  await eintritt(wsZuschauer, beimZuschauer);

  wsTeiler.send(JSON.stringify({ type: 'sharing', room_id: roomId, sharing: true, stream_id: 'strom-1' }));
  await warte(() => beimZuschauer.some((m) => m.type === 'sharing' && m.sharing === true));
  wsTeiler.close();
  await warte(() => beimZuschauer.some((m) => m.type === 'sharing' && m.sharing === false));

  const wsNeu = await oeffne(gast.token);
  const beimNeu = sammle(wsNeu);
  await eintritt(wsNeu, beimNeu);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepStrictEqual(beimNeu.filter((m) => m.type === 'sharing' && m.sharing === true), [], 'Neuankömmling darf keine beendete Freigabe gemeldet bekommen');

  /* Fall 2: Teilender verlässt den Raum per leave. */
  const wsTeiler2 = await oeffne(teiler.token);
  const beimTeiler2 = sammle(wsTeiler2);
  await eintritt(wsTeiler2, beimTeiler2);
  wsTeiler2.send(JSON.stringify({ type: 'sharing', room_id: roomId, sharing: true, stream_id: 'strom-2' }));
  await warte(() => beimZuschauer.filter((m) => m.type === 'sharing' && m.sharing === true).length >= 2);
  wsTeiler2.send(JSON.stringify({ type: 'leave', room_id: roomId }));
  await warte(() => beimZuschauer.filter((m) => m.type === 'sharing' && m.sharing === false).length >= 2);

  const wsNeu2 = await oeffne(gast.token);
  const beimNeu2 = sammle(wsNeu2);
  await eintritt(wsNeu2, beimNeu2);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepStrictEqual(beimNeu2.filter((m) => m.type === 'sharing' && m.sharing === true), [], 'nach leave darf keine Freigabe gemeldet werden');
});

test('WebSocket: ueberlange Frames und ungueltige Signal-Daten werden abgewiesen', async () => {
  const regA = await post('/api/register', { name: 'SigChef', email: em('sigchef'), password: PASSWORD });
  const regB = await post('/api/register', { name: 'SigPeer', email: em('sigpeer'), password: PASSWORD });
  assert.strictEqual(regA.status, 201);
  assert.strictEqual(regB.status, 201);
  const a = await regA.json();
  const b = await regB.json();
  const authA = { Authorization: 'Bearer ' + a.token };
  const roomId = (await (await post('/api/rooms', { name: 'Signal-Raum' }, authA)).json()).room.id;
  const add = await post('/api/rooms/' + roomId + '/members', { email: em('sigpeer') }, authA);
  assert.strictEqual(add.status, 201);

  const oeffne = (token) => new Promise((res, rej) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/ws?token=' + encodeURIComponent(token), { headers: { origin: base } });
    offene.push(ws);
    ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.type === 'hello') res(ws); });
    ws.on('error', rej);
    setTimeout(() => rej(new Error('hello blieb aus')), 5000);
  });
  const warte = async (bedingung, ms = 3000) => {
    const ende = Date.now() + ms;
    while (Date.now() < ende) {
      if (bedingung()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Bedingung nicht erfuellt');
  };
  const sammle = (ws) => { const liste = []; ws.on('message', (d) => { try { liste.push(JSON.parse(d.toString())); } catch (e) {} }); return liste; };

  const wsA = await oeffne(a.token);
  const wsB = await oeffne(b.token);
  const beimA = sammle(wsA);
  const beimB = sammle(wsB);

  wsB.send(JSON.stringify({ type: 'call-join', room_id: roomId }));
  await warte(() => beimB.some((m) => m.type === 'peers'));
  wsA.send(JSON.stringify({ type: 'call-join', room_id: roomId }));
  await warte(() => beimA.some((m) => m.type === 'peers'));
  const peersA = beimA.find((m) => m.type === 'peers').peers;
  assert.strictEqual(peersA.length, 1, 'Peer muss im Call sein');
  const ziel = peersA[0].id;

  /* Ungeprüfte Signal-Daten: kein Objekt, zu langes SDP, fremdes Feld */
  wsA.send(JSON.stringify({ type: 'signal', room_id: roomId, target: ziel, data: 'kein-objekt' }));
  wsA.send(JSON.stringify({ type: 'signal', room_id: roomId, target: ziel, data: { kind: 'offer', sdp: { type: 'offer', sdp: 'x'.repeat(40000) } } }));
  wsA.send(JSON.stringify({ type: 'signal', room_id: roomId, target: ziel, data: { kind: 'offer', sdp: { type: 'offer', sdp: 'ok' }, extra: 1 } }));
  await warte(() => beimA.filter((m) => m.type === 'error' && /Signal-Daten/.test(m.error || '')).length >= 3);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepStrictEqual(beimB.filter((m) => m.type === 'signal'), [], 'ungueltige Signale duerfen nicht zugestellt werden');

  wsA.close(); wsB.close();

  /* Ueberlanger Frame (> 64 KB) schliesst die Verbindung mit Code 1009. */
  const wsGross = await oeffne(b.token);
  const code = await new Promise((res, rej) => {
    wsGross.on('close', (c) => res(c));
    wsGross.on('error', () => {});
    setTimeout(() => rej(new Error('Verbindung wurde nicht geschlossen')), 5000);
    wsGross.send(JSON.stringify({ type: 'chat', room_id: roomId, body: 'x'.repeat(100 * 1024) }));
  });
  assert.strictEqual(code, 1009);
});

test('Login-Bremse: Password Spraying (viele E-Mails von einer IP) wird begrenzt', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-spray-'));
  const alterProxy = process.env.TEAMING_TRUST_PROXY;
  process.env.TEAMING_TRUST_PROXY = '1';   /* nur dieser Testserver vertraut X-Forwarded-For */
  let spray;
  try {
    spray = createServer({
      dbPath: path.join(tmp, 'spray.db'),
      mediaDir: path.join(tmp, 'media'),
      jwtSecret: 'test-secret-spray',
      limits: { loginIp: 5, register: 100, api: 1000 },
    });
  } finally {
    if (alterProxy === undefined) delete process.env.TEAMING_TRUST_PROXY;
    else process.env.TEAMING_TRUST_PROXY = alterProxy;
  }
  const addr = await spray.start(0);
  const b = 'http://localhost:' + addr.port;
  const angreifer = { 'X-Forwarded-For': '203.0.113.7' };
  const andereIp = { 'X-Forwarded-For': '203.0.113.8' };
  const login = (mail, ipHeader) => fetch(b + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...ipHeader },
    body: JSON.stringify({ email: mail, password: 'falsch-123' }),
  });
  try {
    /* Jede Adresse ist eine andere, das E-Mail-Limit greift also nie. */
    for (let i = 0; i < 5; i++) {
      const r = await login(em('spray' + i), angreifer);
      assert.strictEqual(r.status, 401, 'Versuch ' + (i + 1) + ' muss 401 liefern');
    }
    const gebremst = await login(em('spray5'), angreifer);
    assert.strictEqual(gebremst.status, 429, '6. verschiedene Adresse von derselben IP muss 429 sein');
    assert.ok(Number(gebremst.headers.get('retry-after')) > 0, 'Retry-After fehlt');
    const body = await gebremst.json();
    assert.ok(body.error && body.retry_after > 0);

    /* Gegenprobe: eine andere IP ist von der Sperre nicht betroffen. */
    const frei = await login(em('spray5'), andereIp);
    assert.strictEqual(frei.status, 401, 'andere IP darf nicht mitgesperrt werden');
  } finally {
    await spray.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
});

test('JSON-Body ueber 256 KB wird mit 413 abgewiesen (ohne Stacktrace)', async () => {
  const gross = JSON.stringify({ email: em('gross'), password: 'x', body: 'x'.repeat(300 * 1024) });
  const res = await roh('/api/login', gross);
  assert.strictEqual(res.status, 413, 'erwartet 413, erhalten ' + res.status);
  const text = await res.text();
  assert.ok(!/node:internal|SyntaxError| at /.test(text), 'Antwort enthaelt Interna: ' + text.slice(0, 200));
  assert.match(text, /zu groß|error/);
});
