'use strict';
/**
 * Teaming — Medien, Online-Suche und Mikrofon-Status (node --test).
 *
 * Echter Server mit temporärer DB + eigenem Medien-Ordner. Geprüft werden die
 * neuen Funktionen:
 *  - Medien-Upload in einen Raum (roher Body), Auslieferung nur für Mitglieder
 *  - Bild wird inline ausgeliefert, fremde Typen als Download (kein XSS)
 *  - Nachrichten tragen die Medien-Information
 *  - /api/users/online: Suche nach gerade verbundenen Nutzern (nur Verwalter)
 *  - WS: Mikrofon-Status wird an den Raum weitergegeben
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const WebSocket = require('ws');

process.env.TEAMING_HTTP = '1';
/* Kleine Obergrenze fuer Uploads, damit der 413-Fall ohne 25-MB-Body testbar ist. */
process.env.TEAMING_MAX_MEDIA = '4096';
const { createServer } = require('../server');

const AT = String.fromCharCode(64);
const DOMAIN = 'teaming' + String.fromCharCode(46) + 'test';
const PASSWORD = 'geheim123';
const em = (local) => local + AT + DOMAIN;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-medien-'));
const DB = path.join(TMP, 'test.db');
const MEDIA = path.join(TMP, 'media');
let srv, base, wsBase;

before(async () => {
  srv = createServer({ dbPath: DB, mediaDir: MEDIA, jwtSecret: 'test-secret', limits: { api: 100000, login: 10000, register: 10000 } });
  const addr = await srv.start(0);
  base = 'http://localhost:' + addr.port;
  wsBase = 'ws://localhost:' + addr.port;
});

after(async () => {
  await srv.close();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

async function post(p, body, headers = {}) {
  return fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}
async function register(name, local) {
  const email = em(local);
  const r = await post('/api/register', { name, email, password: PASSWORD });
  const j = await r.json();
  return { token: j.token, email, id: j.user.id, name };
}
function auth(t) { return { Authorization: 'Bearer ' + t }; }

function wsConnect(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsBase + '/ws?token=' + encodeURIComponent(token));
    ws._buf = [];
    ws.on('message', (d) => { try { ws._buf.push(JSON.parse(d.toString())); } catch (e) { /* ignore */ } });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}
async function waitFor(ws, pred, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const i = ws._buf.findIndex(pred);
    if (i >= 0) return ws._buf.splice(i, 1)[0];
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timeout auf WS-Nachricht');
}

/* Minimale PNG-Bytes (1x1) — reicht, um Inhalt und Typ zu prüfen. */
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082', 'hex');

let admin, room;

test('Vorbereitung: Konto + Raum', async () => {
  admin = await register('Admin Kurs', 'med-admin');
  const r = await post('/api/rooms', { name: 'Medien-Kurs' }, auth(admin.token));
  assert.strictEqual(r.status, 201);
  room = (await r.json()).room;
});

test('Medien-Upload speichert Datei lokal und liefert die Nachricht mit Medien-Info', async () => {
  const res = await fetch(base + '/api/rooms/' + room.id + '/media', {
    method: 'POST',
    headers: {
      'Content-Type': 'image/png',
      'X-File-Name': encodeURIComponent('Bild groß.png'),
      'X-Caption': encodeURIComponent('Mein Bild'),
      ...auth(admin.token),
    },
    body: PNG,
  });
  assert.strictEqual(res.status, 201);
  const { message } = await res.json();
  assert.ok(message.media, 'Nachricht ohne Medien-Info: ' + JSON.stringify(message));
  assert.strictEqual(message.media.name, 'Bild groß.png');
  assert.strictEqual(message.media.mime, 'image/png');
  assert.strictEqual(message.media.size, PNG.length);
  assert.strictEqual(message.body, 'Mein Bild');
  /* Datei liegt als echte Datei im Medien-Ordner (nicht in der DB). */
  const dateien = fs.readdirSync(MEDIA);
  assert.strictEqual(dateien.length, 1, 'erwartet genau eine Datei im Medien-Ordner');
});

test('Bild wird inline ausgeliefert, nur für Mitglieder', async () => {
  const { messages } = await (await fetch(base + '/api/rooms/' + room.id + '/messages', { headers: auth(admin.token) })).json();
  const mitBild = messages.find((m) => m.media);
  assert.ok(mitBild, 'Nachricht mit Medien nicht gefunden');

  const img = await fetch(base + '/api/media/' + mitBild.media.id, { headers: auth(admin.token) });
  assert.strictEqual(img.status, 200);
  assert.strictEqual(img.headers.get('content-type'), 'image/png');
  assert.match(img.headers.get('content-disposition') || '', /^inline/);
  const buf = Buffer.from(await img.arrayBuffer());
  assert.strictEqual(buf.length, PNG.length);
  assert.ok(buf.equals(PNG), 'ausgelieferter Inhalt weicht ab');

  const ohneAuth = await fetch(base + '/api/media/' + mitBild.media.id);
  assert.strictEqual(ohneAuth.status, 401, 'Medien ohne Anmeldung abrufbar');
});

test('Fremder Typ (HTML) wird NICHT inline ausgeliefert (kein XSS)', async () => {
  const html = Buffer.from('<script>alert(1)</script>');
  const up = await fetch(base + '/api/rooms/' + room.id + '/media', {
    method: 'POST',
    headers: { 'Content-Type': 'text/html', 'X-File-Name': encodeURIComponent('boese.html'), ...auth(admin.token) },
    body: html,
  });
  assert.strictEqual(up.status, 201);
  const id = (await up.json()).message.media.id;
  const res = await fetch(base + '/api/media/' + id, { headers: auth(admin.token) });
  assert.strictEqual(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition') || '', /^attachment/);
});

test('SVG wird als Download ausgeliefert (Allowlist statt image/*-Präfix)', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const up = await fetch(base + '/api/rooms/' + room.id + '/media', {
    method: 'POST',
    headers: { 'Content-Type': 'image/svg+xml', 'X-File-Name': encodeURIComponent('boese.svg'), ...auth(admin.token) },
    body: svg,
  });
  assert.strictEqual(up.status, 201);
  const id = (await up.json()).message.media.id;
  const res = await fetch(base + '/api/media/' + id, { headers: auth(admin.token) });
  assert.strictEqual(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition') || '', /^attachment/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.ok(buf.equals(svg), 'ausgelieferter Inhalt weicht ab');
});

test('Allowlist: JPEG und PDF bleiben inline, unbekannter Typ wird Download', async () => {
  const faelle = [
    { mime: 'image/jpeg', name: 'foto.jpg', inline: true },
    { mime: 'application/pdf', name: 'brief.pdf', inline: true },
    { mime: 'application/x-msdownload', name: 'tool.exe', inline: false },
  ];
  for (const f of faelle) {
    const up = await fetch(base + '/api/rooms/' + room.id + '/media', {
      method: 'POST',
      headers: { 'Content-Type': f.mime, 'X-File-Name': encodeURIComponent(f.name), ...auth(admin.token) },
      body: Buffer.from('inhalt-' + f.name),
    });
    assert.strictEqual(up.status, 201, 'Upload fehlgeschlagen: ' + f.mime);
    const id = (await up.json()).message.media.id;
    const res = await fetch(base + '/api/media/' + id, { headers: auth(admin.token) });
    assert.strictEqual(res.status, 200);
    if (f.inline) {
      assert.strictEqual(res.headers.get('content-type'), f.mime, 'erwartet inline: ' + f.mime);
      assert.match(res.headers.get('content-disposition') || '', /^inline/, 'erwartet inline: ' + f.mime);
    } else {
      assert.strictEqual(res.headers.get('content-type'), 'application/octet-stream', 'erwartet Download: ' + f.mime);
      assert.match(res.headers.get('content-disposition') || '', /^attachment/, 'erwartet Download: ' + f.mime);
    }
  }
});

test('Online-Suche findet verbundene Nutzer, nur für Verwalter', async () => {
  const gast = await register('Gast Nutzer', 'med-gast');
  const wsGast = await wsConnect(gast.token);
  try {
    const r = await fetch(base + '/api/users/online?room=' + room.id + '&q=gast', { headers: auth(admin.token) });
    assert.strictEqual(r.status, 200);
    const { users } = await r.json();
    assert.ok(users.some((u) => u.id === gast.id && u.name === 'Gast Nutzer'), 'verbundener Nutzer nicht gefunden: ' + JSON.stringify(users));

    /* Ein normales Mitglied (nicht Verwalter) darf nicht suchen. */
    await post('/api/rooms/' + room.id + '/members', { email: gast.email, role: 'member' }, auth(admin.token));
    const verboten = await fetch(base + '/api/users/online?room=' + room.id, { headers: auth(gast.token) });
    assert.strictEqual(verboten.status, 403);
  } finally {
    wsGast.close();
  }
});

test('Nutzersuche findet auch OFFLINE registrierte Konten (mit Online-/Mitglieds-Kennzeichen)', async () => {
  const offline = await register('Offline Olga', 'med-offline');
  const online = await register('Online Otto', 'med-online');
  const wsOnline = await wsConnect(online.token);
  /* „offline" absichtlich ohne WebSocket = nicht verbunden. */
  try {
    const r = await fetch(base + '/api/users/search?room=' + room.id + '&q=med-online', { headers: auth(admin.token) });
    assert.strictEqual(r.status, 200);
    const treffer = (await r.json()).users;
    assert.strictEqual(treffer.length, 1, 'Suche liefert nicht genau ein Konto: ' + JSON.stringify(treffer));
    assert.strictEqual(treffer[0].name, 'Online Otto');
    assert.strictEqual(treffer[0].online, true, 'Online-Kennzeichen fehlt');

    const ro = await fetch(base + '/api/users/search?room=' + room.id + '&q=med-offline', { headers: auth(admin.token) });
    const offlineTreffer = (await ro.json()).users;
    assert.strictEqual(offlineTreffer.length, 1, 'offline registriertes Konto wird nicht gefunden');
    assert.strictEqual(offlineTreffer[0].name, 'Offline Olga');
    assert.strictEqual(offlineTreffer[0].online, false);

    /* Namenssuche (nicht nur E-Mail) */
    const rn = await fetch(base + '/api/users/search?room=' + room.id + '&q=Olga', { headers: auth(admin.token) });
    assert.strictEqual((await rn.json()).users.length, 1, 'Suche nach Name funktioniert nicht');

    /* Mitglieder sind als solche gekennzeichnet */
    const rm = await fetch(base + '/api/users/search?room=' + room.id + '&q=' + encodeURIComponent(admin.email), { headers: auth(admin.token) });
    assert.strictEqual((await rm.json()).users.length, 0, 'der Suchende selbst darf nicht in den Ergebnissen stehen');
  } finally {
    wsOnline.close();
  }
});

test('Eigene Nachricht bearbeiten und löschen (nur der Verfasser)', async () => {
  const eigene = await (await post('/api/rooms/' + room.id + '/messages', { body: 'Erster Text' }, auth(admin.token))).json();
  const id = eigene.message.id;
  const gast = await register('Bearbeiter', 'med-bearb');
  await post('/api/rooms/' + room.id + '/members', { email: gast.email, role: 'member' }, auth(admin.token));

  /* Bearbeiten: nur der Verfasser */
  const fremd = await fetch(base + '/api/rooms/' + room.id + '/messages/' + id, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', ...auth(gast.token) }, body: JSON.stringify({ body: 'Fremd geändert' }),
  });
  assert.strictEqual(fremd.status, 403, 'Fremder darf nicht bearbeiten');

  const edit = await fetch(base + '/api/rooms/' + room.id + '/messages/' + id, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', ...auth(admin.token) }, body: JSON.stringify({ body: 'Zweiter Text' }),
  });
  assert.strictEqual(edit.status, 200);
  const editiert = (await edit.json()).message;
  assert.strictEqual(editiert.body, 'Zweiter Text');
  assert.ok(editiert.edited_at, 'edited_at fehlt');

  /* Löschen: nur der Verfasser */
  const fremdDel = await fetch(base + '/api/rooms/' + room.id + '/messages/' + id, { method: 'DELETE', headers: auth(gast.token) });
  assert.strictEqual(fremdDel.status, 403, 'Fremder darf nicht löschen');

  const del = await fetch(base + '/api/rooms/' + room.id + '/messages/' + id, { method: 'DELETE', headers: auth(admin.token) });
  assert.strictEqual(del.status, 200);
  const danach = await fetch(base + '/api/rooms/' + room.id + '/messages/' + id, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', ...auth(admin.token) }, body: JSON.stringify({ body: 'x' }),
  });
  assert.strictEqual(danach.status, 404, 'gelöschte Nachricht ist noch da');
});

test('WS: Bearbeiten und Löschen werden an den Raum gemeldet', async () => {
  const adminWs = await wsConnect(admin.token);
  const mit = await register('Zuhörer', 'med-zuhoer');
  await post('/api/rooms/' + room.id + '/members', { email: mit.email, role: 'member' }, auth(admin.token));
  const mitWs = await wsConnect(mit.token);
  try {
    adminWs.send(JSON.stringify({ type: 'enter', room_id: room.id }));
    mitWs.send(JSON.stringify({ type: 'enter', room_id: room.id }));
    await waitFor(mitWs, (m) => m.type === 'presence-list');

    const msg = await (await post('/api/rooms/' + room.id + '/messages', { body: 'Hallo' }, auth(admin.token))).json();
    const id = msg.message.id;

    await fetch(base + '/api/rooms/' + room.id + '/messages/' + id, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', ...auth(admin.token) }, body: JSON.stringify({ body: 'Hallo neu' }),
    });
    const ev = await waitFor(mitWs, (m) => m.type === 'chat-edited' && m.message_id === id);
    assert.strictEqual(ev.body, 'Hallo neu');

    await fetch(base + '/api/rooms/' + room.id + '/messages/' + id, { method: 'DELETE', headers: auth(admin.token) });
    const weg = await waitFor(mitWs, (m) => m.type === 'chat-deleted' && m.message_id === id);
    assert.strictEqual(weg.message_id, id);
  } finally {
    adminWs.close();
    mitWs.close();
  }
});

test('WS: Mikrofon-Status wird an den Raum weitergegeben', async () => {
  const adminWs = await wsConnect(admin.token);
  const andere = await register('Zweiter', 'med-zwei');
  await post('/api/rooms/' + room.id + '/members', { email: andere.email, role: 'member' }, auth(admin.token));
  const andereWs = await wsConnect(andere.token);
  try {
    adminWs.send(JSON.stringify({ type: 'enter', room_id: room.id }));
    andereWs.send(JSON.stringify({ type: 'enter', room_id: room.id }));
    await waitFor(andereWs, (m) => m.type === 'presence-list');

    andereWs.send(JSON.stringify({ type: 'mic-state', room_id: room.id, on: false }));
    const msg = await waitFor(adminWs, (m) => m.type === 'mic-state');
    assert.strictEqual(msg.on, false);
    assert.strictEqual(msg.user.id, andere.id);
  } finally {
    adminWs.close();
    andereWs.close();
  }
});

/* ---- Medien-Cleanup, Groessenbegrenzung, Pfadschutz -------------------- */

async function uploadMedia(raumId, inhalt, name, mime = 'image/png') {
  return fetch(base + '/api/rooms/' + raumId + '/media', {
    method: 'POST',
    headers: { 'Content-Type': mime, 'X-File-Name': encodeURIComponent(name), ...auth(admin.token) },
    body: inhalt,
  });
}

test('Medien-Cleanup: Nachricht loeschen entfernt Datei und DB-Zeile', async () => {
  const up = await uploadMedia(room.id, PNG, 'weg.png');
  assert.strictEqual(up.status, 201);
  const msg = (await up.json()).message;
  const mediaId = msg.media.id;
  const zeile = srv.db.prepare('SELECT file FROM media WHERE id = ?').get(mediaId);
  assert.ok(zeile, 'Medien-Zeile fehlt vor dem Loeschen');
  const datei = path.join(MEDIA, path.basename(zeile.file));
  assert.ok(fs.existsSync(datei), 'Datei fehlt vor dem Loeschen');
  const vorher = fs.readdirSync(MEDIA).length;

  const del = await fetch(base + '/api/rooms/' + room.id + '/messages/' + msg.id, {
    method: 'DELETE', headers: auth(admin.token),
  });
  assert.strictEqual(del.status, 200);

  assert.ok(!fs.existsSync(datei), 'Medien-Datei liegt nach dem Loeschen noch im Ordner');
  assert.strictEqual(fs.readdirSync(MEDIA).length, vorher - 1, 'genau eine Datei muss verschwinden');
  assert.strictEqual(srv.db.prepare('SELECT file FROM media WHERE id = ?').get(mediaId), undefined,
    'Medien-Zeile blieb in der Datenbank');
  const abruf = await fetch(base + '/api/media/' + mediaId, { headers: auth(admin.token) });
  assert.strictEqual(abruf.status, 404, 'geloeschtes Medium ist noch abrufbar');
});

test('Medien-Cleanup: Raum loeschen entfernt Dateien und DB-Zeilen', async () => {
  const angelegt = await post('/api/rooms', { name: 'Medien-Wegwerf' }, auth(admin.token));
  assert.strictEqual(angelegt.status, 201);
  const wegRaum = (await angelegt.json()).room;

  const up = await uploadMedia(wegRaum.id, PNG, 'raum-weg.png');
  assert.strictEqual(up.status, 201);
  const mediaId = (await up.json()).message.media.id;
  const zeile = srv.db.prepare('SELECT file FROM media WHERE id = ?').get(mediaId);
  assert.ok(zeile, 'Medien-Zeile fehlt vor dem Loeschen');
  const datei = path.join(MEDIA, path.basename(zeile.file));
  assert.ok(fs.existsSync(datei), 'Datei fehlt vor dem Loeschen');

  const del = await fetch(base + '/api/rooms/' + wegRaum.id, { method: 'DELETE', headers: auth(admin.token) });
  assert.strictEqual(del.status, 200);

  assert.ok(!fs.existsSync(datei), 'Medien-Datei des Raums liegt noch im Ordner');
  assert.strictEqual(srv.db.prepare('SELECT COUNT(*) AS n FROM media WHERE room_id = ?').get(wegRaum.id).n, 0,
    'Medien-Zeilen des Raums blieben in der Datenbank');
  assert.strictEqual(srv.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE room_id = ?').get(wegRaum.id).n, 0,
    'Nachrichten des Raums blieben in der Datenbank');
});

test('Medien-Upload ueber MAX_MEDIA wird mit 413 abgewiesen und nichts gespeichert', async () => {
  const vorher = fs.readdirSync(MEDIA).length;
  /* MAX_MEDIA ist im Test auf 4096 Byte gesetzt. */
  const res = await uploadMedia(room.id, Buffer.alloc(8 * 1024, 0x61), 'zu-gross.bin', 'application/octet-stream');
  assert.strictEqual(res.status, 413, 'erwartet 413, erhalten ' + res.status);
  const text = await res.text();
  assert.ok(!/node:internal|SyntaxError| at /.test(text), 'Antwort enthaelt Interna: ' + text.slice(0, 200));
  assert.strictEqual(fs.readdirSync(MEDIA).length, vorher, 'es darf keine Datei gespeichert werden');
});

test('Medien-Pfade: manipulierte ids liefern keine Dateien ausserhalb media/', async () => {
  const pfade = [
    '/api/media/..%2F..%2Fserver.js',
    '/api/media/%2e%2e%2fserver.js',
    '/api/media/..%5C..%5Cserver.js',
    '/api/media/abc',
    '/api/media/1%00.png',
    '/api/media/-1',
  ];
  for (const p of pfade) {
    const res = await fetch(base + p, { headers: auth(admin.token) });
    assert.ok([400, 404].includes(res.status), p + ' lieferte HTTP ' + res.status);
    const text = await res.text();
    assert.ok(!text.includes('createServer'), p + ' lieferte Serverquelltext');
    assert.ok(!text.includes('function '), p + ' lieferte Quelltext');
  }
});

test('Medien-Datei: DB-Pfad mit ../ verlaesst den Medien-Ordner nicht', async () => {
  const geheimName = 'geheim-' + Date.now() + '.txt';
  const geheimPfad = path.join(TMP, geheimName);
  fs.writeFileSync(geheimPfad, 'AUSSERHALB-DES-MEDIA-ORDNERS');
  const info = srv.db.prepare('INSERT INTO media (room_id, user_id, name, mime, size, file) VALUES (?, ?, ?, ?, ?, ?)')
    .run(room.id, admin.id, geheimName, 'text/plain', 28, '../' + geheimName);
  const id = Number(info.lastInsertRowid);
  try {
    const res = await fetch(base + '/api/media/' + id, { headers: auth(admin.token) });
    assert.strictEqual(res.status, 404, 'Datei ausserhalb media/ wurde ausgeliefert (HTTP ' + res.status + ')');
    const text = await res.text();
    assert.ok(!text.includes('AUSSERHALB'), 'Inhalt ausserhalb media/ leckt');
  } finally {
    srv.db.prepare('DELETE FROM media WHERE id = ?').run(id);
    try { fs.rmSync(geheimPfad, { force: true }); } catch (e) { /* ignore */ }
  }
});
