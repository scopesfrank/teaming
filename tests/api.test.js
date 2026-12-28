'use strict';
/**
 * Teaming — API/WS-Smoke-Tests (node --test).
 * Startet den echten Server auf einem zufälligen Port mit temporärer DB und prüft:
 *  - GET /  = 200
 *  - Registrierung + Login (Token + Cookie)
 *  - Raum anlegen, Nachricht anlegen, Nachrichten laden
 *  - WS-Echtzeit-Broadcast: zwei Clients, eine Nachricht, beide empfangen sie
 *  - WS-Signaling-Relay: offer/ICE wird zwischen zwei Teilnehmern vermittelt
 *
 * Hinweis: E-Mail-/Host-Werte werden programmatisch zusammengesetzt, damit keine
 * literalen Adressen im Quelltext stehen.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const WebSocket = require('ws');

process.env.TEAMING_HTTP = '1';   // Tests laufen über http (eigener Server, kein Zertifikat nötig)

const { createServer } = require('../server');

const AT = String.fromCharCode(64);          // '@'
const HOST = 'localhost';
const DOMAIN = 'teaming' + String.fromCharCode(46) + 'test'; // 'teaming.test'
const PASSWORD = 'geheim123';
const em = (local) => local + AT + DOMAIN;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-test-'));
const DB = path.join(TMP, 'test.db');
let srv, base, wsBase;

before(async () => {
  srv = createServer({ dbPath: DB, jwtSecret: 'test-secret', limits: { api: 100000, login: 10000, register: 10000 } });
  const addr = await srv.start(0); // 0 = zufälliger freier Port
  base = 'http://' + HOST + ':' + addr.port;
  wsBase = 'ws://' + HOST + ':' + addr.port;
});

after(async () => {
  await srv.close();
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.rmSync(f, { force: true }); } catch (e) {} }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
});

function wsConnect(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsBase + '/ws?token=' + encodeURIComponent(token));
    ws._buf = [];
    ws._waiters = [];
    ws.on('message', (data) => {
      let m; try { m = JSON.parse(data.toString()); } catch (e) { return; }
      const idx = ws._waiters.findIndex((w) => w.pred(m));
      if (idx >= 0) {
        const w = ws._waiters.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.resolve(m);
      } else {
        ws._buf.push(m);
      }
    });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}
function nextMsg(ws, type, timeout = 5000) {
  const pred = type ? (m) => m.type === type : () => true;
  const idx = ws._buf.findIndex(pred);
  if (idx >= 0) return Promise.resolve(ws._buf.splice(idx, 1)[0]);
  return new Promise((resolve, reject) => {
    const w = { pred, resolve, timer: null };
    w.timer = setTimeout(() => {
      const i = ws._waiters.indexOf(w);
      if (i >= 0) ws._waiters.splice(i, 1);
      reject(new Error('Timeout auf Nachricht ' + type));
    }, timeout);
    ws._waiters.push(w);
  });
}
function post(pathname, body, headers = {}) {
  return fetch(base + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}
async function registerToken(name, email) {
  const r = await post('/api/register', { name, email, password: PASSWORD });
  return (await r.json()).token;
}
async function register(name, local) {
  const email = em(local);
  const r = await post('/api/register', { name, email, password: PASSWORD });
  const j = await r.json();
  return { token: j.token, email, id: j.user.id, name };
}
async function addMember(roomId, adminToken, email, role = 'member') {
  const r = await post('/api/rooms/' + roomId + '/members', { email, role }, { Authorization: 'Bearer ' + adminToken });
  if (r.status !== 201) throw new Error('Mitglied hinzufügen fehlgeschlagen: HTTP ' + r.status);
  return (await r.json()).member;
}

test('GET / liefert 200 und die App-HTML', async () => {
  const res = await fetch(base + '/');
  assert.strictEqual(res.status, 200);
  const html = await res.text();
  assert.match(html, /Teaming/);
  assert.match(html, /id="app-view"/);
  assert.match(html, /id="video-grid"/);
});

test('Registrierung + Login liefern Token und Cookie, /api/me funktioniert', async () => {
  const email = em('anna');
  const reg = await post('/api/register', { name: 'Anna Kurs', email, password: PASSWORD });
  assert.strictEqual(reg.status, 201);
  const regBody = await reg.json();
  assert.ok(regBody.token, 'Token fehlt');
  assert.strictEqual(regBody.user.email, email);
  assert.match(reg.headers.get('set-cookie') || '', /teaming_token=/);

  const login = await post('/api/login', { email, password: PASSWORD });
  assert.strictEqual(login.status, 200);
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const me = await fetch(base + '/api/me', { headers: { cookie } });
  assert.strictEqual(me.status, 200);
  assert.strictEqual((await me.json()).user.name, 'Anna Kurs');

  const bad = await post('/api/login', { email, password: 'falsch' });
  assert.strictEqual(bad.status, 401);
});

test('Raum + Nachricht anlegen und laden (REST), Standardraum Allgemein vorhanden', async () => {
  const token = await registerToken('Bob', em('bob'));
  const auth = { Authorization: 'Bearer ' + token };

  const room = await post('/api/rooms', { name: 'Kurs Mathe' }, auth);
  assert.strictEqual(room.status, 201);
  const roomId = (await room.json()).room.id;

  const msg = await post('/api/rooms/' + roomId + '/messages', { body: 'Hallo **Kurs**!' }, auth);
  assert.strictEqual(msg.status, 201);
  assert.strictEqual((await msg.json()).message.body, 'Hallo **Kurs**!');

  const list = await fetch(base + '/api/rooms/' + roomId + '/messages', { headers: auth });
  const msgs = (await list.json()).messages;
  assert.ok(msgs.length >= 1);
  assert.strictEqual(msgs[msgs.length - 1].body, 'Hallo **Kurs**!');

  const rooms = await fetch(base + '/api/rooms', { headers: auth });
  const names = (await rooms.json()).rooms.map((r) => r.name);
  assert.ok(names.includes('Allgemein'), 'Standardraum Allgemein fehlt');
});

test('WS-Echtzeit-Broadcast: zwei Clients tauschen im selben Raum Nachrichten aus', async () => {
  const uA = await register('uA', 'wsa');
  const uB = await register('uB', 'wsb');
  const tA = uA.token, tB = uB.token;
  const authA = { Authorization: 'Bearer ' + tA };
  const roomId = (await (await post('/api/rooms', { name: 'WS-Raum' }, authA)).json()).room.id;
  await addMember(roomId, tA, uB.email);

  const wsA = await wsConnect(tA);
  const wsB = await wsConnect(tB);
  await nextMsg(wsA, 'hello');
  await nextMsg(wsB, 'hello');

  wsA.send(JSON.stringify({ type: 'enter', room_id: roomId }));
  wsB.send(JSON.stringify({ type: 'enter', room_id: roomId }));
  await new Promise((r) => setTimeout(r, 200));

  const recvA = nextMsg(wsA, 'chat');
  const recvB = nextMsg(wsB, 'chat');
  wsA.send(JSON.stringify({ type: 'chat', room_id: roomId, body: 'Realtime ping von A' }));

  const gotA = await recvA;
  const gotB = await recvB;
  assert.strictEqual(gotA.message.body, 'Realtime ping von A');
  assert.strictEqual(gotB.message.body, 'Realtime ping von A');
  assert.strictEqual(gotA.message.id, gotB.message.id, 'beide sehen dieselbe Nachricht');

  wsA.close(); wsB.close();
});

test('Antwort mit Zitat (reply_to) wird gespeichert und ausgeliefert', async () => {
  const token = await registerToken('Cara', em('cara'));
  const auth = { Authorization: 'Bearer ' + token };
  const roomId = (await (await post('/api/rooms', { name: 'Reply-Raum' }, auth)).json()).room.id;
  const first = (await (await post('/api/rooms/' + roomId + '/messages', { body: 'Ursprüngliche Frage?' }, auth)).json()).message;

  const reply = await post('/api/rooms/' + roomId + '/messages', { body: 'Meine Antwort', reply_to: first.id }, auth);
  assert.strictEqual(reply.status, 201);
  const rb = (await reply.json()).message;
  assert.strictEqual(rb.reply_to, first.id);
  assert.strictEqual(rb.reply_body, 'Ursprüngliche Frage?');
  assert.strictEqual(rb.reply_user, 'Cara');
  assert.deepStrictEqual(rb.reactions, [], 'neue Nachricht hat noch keine Reaktionen');

  const list = (await (await fetch(base + '/api/rooms/' + roomId + '/messages', { headers: auth })).json()).messages;
  const last = list[list.length - 1];
  assert.strictEqual(last.reply_to, first.id);
  assert.strictEqual(last.reply_body, 'Ursprüngliche Frage?');
});

test('REST reply_to aus fremdem geschlossenem Raum wird verworfen (kein Raum-Leck)', async () => {
  const owner = await register('FremdOwner', 'fremdowner');
  const authOwner = { Authorization: 'Bearer ' + owner.token };
  const roomB = (await (await post('/api/rooms', { name: 'Geschlossen B' }, authOwner)).json()).room.id;
  const secret = (await (await post('/api/rooms/' + roomB + '/messages', { body: 'Geheimer Inhalt B' }, authOwner)).json()).message;

  const user = await register('FremdUser', 'fremduser');
  const authUser = { Authorization: 'Bearer ' + user.token };
  const roomA = (await (await post('/api/rooms', { name: 'Offen A' }, authUser)).json()).room.id;

  const res = await post('/api/rooms/' + roomA + '/messages', { body: 'Zitat versuch', reply_to: secret.id }, authUser);
  assert.ok(res.status === 201 || res.status === 400, 'unerwarteter Status ' + res.status);
  if (res.status === 201) {
    const m = (await res.json()).message;
    assert.strictEqual(m.reply_to, null, 'reply_to aus fremdem Raum muss verworfen werden');
    assert.ok(!m.reply_body, 'reply_body darf keinen fremden Inhalt zeigen');
    assert.ok(!m.reply_user, 'reply_user darf keinen fremden Verfasser zeigen');
  }

  const list = (await (await fetch(base + '/api/rooms/' + roomA + '/messages', { headers: authUser })).json()).messages;
  const json = JSON.stringify(list);
  assert.ok(!json.includes('Geheimer Inhalt B'), 'fremder Nachrichtentext leckt in Liste');
  assert.ok(!json.includes('FremdOwner'), 'fremder Verfassername leckt in Liste');
  for (const m of list) {
    if (m.reply_to == null) assert.ok(!m.reply_body, 'ohne reply_to kein reply_body');
  }
});

test('REST Textgrenze: 5000 Zeichen werden auf 4000 gekuerzt', async () => {
  const user = await register('LangText', 'langtext');
  const auth = { Authorization: 'Bearer ' + user.token };
  const roomId = (await (await post('/api/rooms', { name: 'Limit-Raum' }, auth)).json()).room.id;

  const res = await post('/api/rooms/' + roomId + '/messages', { body: 'x'.repeat(5000) }, auth);
  assert.strictEqual(res.status, 201);
  const m = (await res.json()).message;
  assert.strictEqual(m.body.length, 4000, 'Antwort muss auf 4000 Zeichen begrenzt sein');

  const list = (await (await fetch(base + '/api/rooms/' + roomId + '/messages', { headers: auth })).json()).messages;
  assert.strictEqual(list[list.length - 1].body.length, 4000, 'gespeicherter Text muss 4000 Zeichen haben');
});

test('Emoji-Reaktionen: setzen/entfernen + Broadcast mit Namen (Tooltip)', async () => {
  const uA = await register('Dora', 'reactiona');
  const uB = await register('Emil', 'reactionb');
  const tA = uA.token, tB = uB.token;
  const authA = { Authorization: 'Bearer ' + tA };
  const roomId = (await (await post('/api/rooms', { name: 'Reaction-Raum' }, authA)).json()).room.id;
  await addMember(roomId, tA, uB.email);

  const wsA = await wsConnect(tA);
  const wsB = await wsConnect(tB);
  await nextMsg(wsA, 'hello'); await nextMsg(wsB, 'hello');
  wsA.send(JSON.stringify({ type: 'enter', room_id: roomId }));
  wsB.send(JSON.stringify({ type: 'enter', room_id: roomId }));
  await new Promise((r) => setTimeout(r, 150));

  const recvMsg = nextMsg(wsA, 'chat');
  wsA.send(JSON.stringify({ type: 'chat', room_id: roomId, body: 'Bitte prüfen' }));
  const m = (await recvMsg).message;
  assert.deepStrictEqual(m.reactions, []);

  const recv1 = nextMsg(wsB, 'reactions');
  wsB.send(JSON.stringify({ type: 'react', room_id: roomId, message_id: m.id, emoji: '👍' }));
  const r1 = await recv1;
  assert.strictEqual(r1.message_id, m.id);
  assert.strictEqual(r1.reactions.length, 1);
  assert.strictEqual(r1.reactions[0].emoji, '👍');
  assert.strictEqual(r1.reactions[0].count, 1);
  assert.deepStrictEqual(r1.reactions[0].users, ['Emil'], 'Tooltip kennt den Absender');

  const flush = async () => { await new Promise((r) => setTimeout(r, 120)); wsA._buf.length = 0; wsB._buf.length = 0; };

  await flush();
  const recv2 = nextMsg(wsA, 'reactions');
  wsA.send(JSON.stringify({ type: 'react', room_id: roomId, message_id: m.id, emoji: '👍' }));
  const r2 = await recv2;
  assert.strictEqual(r2.reactions[0].count, 2);
  assert.deepStrictEqual([...r2.reactions[0].users].sort(), ['Dora', 'Emil']);

  await flush();
  const recv3 = nextMsg(wsA, 'reactions');
  wsB.send(JSON.stringify({ type: 'react', room_id: roomId, message_id: m.id, emoji: '👍' }));
  const r3 = await recv3;
  assert.strictEqual(r3.reactions[0].count, 1, 'erneutes Senden entfernt die Reaktion');
  assert.deepStrictEqual(r3.reactions[0].users, ['Dora']);

  const list = (await (await fetch(base + '/api/rooms/' + roomId + '/messages', { headers: authA })).json()).messages;
  const found = list.find((x) => x.id === m.id);
  assert.ok(found && found.reactions[0].count === 1, 'Reaktion bleibt gespeichert');

  wsA.close(); wsB.close();
});

test('Reaktionsgrenze: max. 2 verschiedene Emojis je Nutzer und Nachricht', async () => {
  const tA = await registerToken('Rex', em('limita'));
  const authA = { Authorization: 'Bearer ' + tA };
  const roomId = (await (await post('/api/rooms', { name: 'Limit-Raum' }, authA)).json()).room.id;

  const wsA = await wsConnect(tA);
  await nextMsg(wsA, 'hello');
  wsA.send(JSON.stringify({ type: 'enter', room_id: roomId }));
  await nextMsg(wsA, 'presence-list');   /* Beitritt liefert zuerst die Anwesenheitsliste */
  await new Promise((r) => setTimeout(r, 150));
  const recv = nextMsg(wsA, 'chat');
  wsA.send(JSON.stringify({ type: 'chat', room_id: roomId, body: 'Grenze testen' }));
  const m = (await recv).message;

  const react = (emoji) => wsA.send(JSON.stringify({ type: 'react', room_id: roomId, message_id: m.id, emoji }));
  const drain = async () => { await new Promise((r) => setTimeout(r, 200)); const b = wsA._buf.slice(); wsA._buf.length = 0; return b; };

  await react('👍');
  const b1 = await drain();
  assert.strictEqual(b1[0].type, 'reactions');
  assert.strictEqual(b1[0].reactions.length, 1);

  await react('✅');
  const b2 = await drain();
  assert.strictEqual(b2[0].reactions.length, 2, 'zweites Emoji erlaubt');

  await react('🎉');
  const b3 = await drain();
  assert.strictEqual(b3[0].type, 'error', 'drittes Emoji wird abgelehnt');
  assert.match(b3[0].error, /2 Emojis/);

  /* Nach Entfernen eines Emojis ist wieder Platz */
  await react('👍');
  const b4 = await drain();
  assert.strictEqual(b4[0].type, 'reactions');
  assert.strictEqual(b4[0].reactions.length, 1, 'eigenes Emoji entfernt');

  await react('🎉');
  const b5 = await drain();
  assert.strictEqual(b5[0].type, 'reactions', 'nach dem Entfernen ist ein neues Emoji wieder erlaubt');
  assert.strictEqual(b5[0].reactions.length, 2);

  wsA.close();
});

test('Anwesenheit: Status wird im Raum verteilt, offline beim Trennen', async () => {
  const uA = await register('Ada', 'presa');
  const uB = await register('Bruno', 'presb');
  const tA = uA.token, tB = uB.token;
  const authA = { Authorization: 'Bearer ' + tA };
  const roomId = (await (await post('/api/rooms', { name: 'Presence-Raum' }, authA)).json()).room.id;
  await addMember(roomId, tA, uB.email);

  const wsA = await wsConnect(tA);
  const wsB = await wsConnect(tB);
  await nextMsg(wsA, 'hello');
  await nextMsg(wsB, 'hello');
  wsA.send(JSON.stringify({ type: 'enter', room_id: roomId }));
  wsB.send(JSON.stringify({ type: 'enter', room_id: roomId }));
  await nextMsg(wsA, 'presence-list');
  await nextMsg(wsB, 'presence-list');

  const gotPresence = nextMsg(wsA, 'presence');
  wsB.send(JSON.stringify({ type: 'presence', room_id: roomId, status: 'idle' }));
  const p = await gotPresence;
  assert.strictEqual(p.user.name, 'Bruno');
  assert.strictEqual(p.status, 'idle');

  const gotOffline = nextMsg(wsA, 'presence');
  wsB.close();
  const o = await gotOffline;
  assert.strictEqual(o.user.name, 'Bruno');
  assert.strictEqual(o.status, 'offline');

  wsA.close();
});

test('Geschlossene Räume: nur Mitglieder, Admin/Moderator verwalten, Supervisor räumt auf', async () => {
  const chef = await register('Chef', 'closeda');
  const fremd = await register('Fremd', 'closedb');
  const authA = { Authorization: 'Bearer ' + chef.token };
  const authF = { Authorization: 'Bearer ' + fremd.token };
  const roomId = (await (await post('/api/rooms', { name: 'Geschlossen' }, authA)).json()).room.id;

  /* Nicht-Mitglied: kein Lesen, kein Schreiben, kein Löschen */
  assert.strictEqual((await fetch(base + '/api/rooms/' + roomId + '/messages', { headers: authF })).status, 403);
  assert.strictEqual((await post('/api/rooms/' + roomId + '/messages', { body: 'hallo' }, authF)).status, 403);
  assert.strictEqual((await fetch(base + '/api/rooms/' + roomId, { method: 'DELETE', headers: authF })).status, 403);

  /* Raumliste zeigt den Raum, aber als geschlossen und ohne eigene Rolle */
  const listF = await (await fetch(base + '/api/rooms', { headers: authF })).json();
  const seen = listF.rooms.find((r) => r.id === roomId);
  assert.ok(seen, 'Raum bleibt für alle sichtbar');
  assert.strictEqual(Number(seen.is_open), 0);
  assert.strictEqual(seen.my_role, null);
  assert.strictEqual(Number(seen.member_count), 1, 'Ersteller ist Mitglied');

  /* Admin nimmt Mitglied auf -> Zugriff klappt */
  await addMember(roomId, chef.token, fremd.email);
  assert.strictEqual((await fetch(base + '/api/rooms/' + roomId + '/messages', { headers: authF })).status, 200);
  const listF2 = await (await fetch(base + '/api/rooms', { headers: authF })).json();
  assert.strictEqual(listF2.rooms.find((r) => r.id === roomId).my_role, 'member');

  /* Mitglied darf keine Rollen vergeben (auch nicht sich selbst hochstufen) */
  const promote = await fetch(base + '/api/rooms/' + roomId + '/members/' + fremd.id, {
    method: 'PATCH', headers: { ...authF, 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'admin' }),
  });
  assert.strictEqual(promote.status, 403);

  /* Admin macht ihn zum Moderator; Moderator darf Mitglieder aufnehmen */
  const toMod = await fetch(base + '/api/rooms/' + roomId + '/members/' + fremd.id, {
    method: 'PATCH', headers: { ...authA, 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'moderator' }),
  });
  assert.strictEqual(toMod.status, 200);
  const dritter = await register('Dritter', 'closedc');
  await addMember(roomId, fremd.token, dritter.email, 'member');

  /* Websocket-Zugriff: Nicht-Mitglied wird abgewiesen */
  const wsFremd = await wsConnect((await register('WsFremd', 'closedd')).token);
  await nextMsg(wsFremd, 'hello');
  const wsErr = nextMsg(wsFremd, 'error');
  wsFremd.send(JSON.stringify({ type: 'enter', room_id: roomId }));
  const errMsg = await wsErr;
  assert.match(errMsg.error, /Geschlossener Raum/);
  wsFremd.close();

  /* Supervisor-Zugang: Zugriff auf alles, Raum entfernen */
  const { makeSupervisor } = require('../scripts/make-supervisor');
  const supEmail = em('supervisor');
  makeSupervisor(srv.db, supEmail, PASSWORD);
  const supToken = (await (await post('/api/login', { email: supEmail, password: PASSWORD })).json()).token;
  const supAuth = { Authorization: 'Bearer ' + supToken };

  assert.strictEqual((await fetch(base + '/api/supervisor/rooms', { headers: supAuth })).status, 200);
  assert.strictEqual((await fetch(base + '/api/supervisor/rooms', { headers: authA })).status, 403, 'Normale Nutzer sehen die Supervisor-Liste nicht');
  assert.strictEqual((await fetch(base + '/api/rooms/' + roomId, { method: 'DELETE', headers: supAuth })).status, 200);
  assert.strictEqual((await fetch(base + '/api/rooms/' + roomId + '/messages', { headers: authA })).status, 404, 'Raum ist entfernt');
});

test('WebRTC-Signaling: Server vermittelt offer zwischen zwei Teilnehmern eines Raums', async () => {
  const uA = await register('sigA', 'siga');
  const uB = await register('sigB', 'sigb');
  const tA = uA.token, tB = uB.token;
  const authA = { Authorization: 'Bearer ' + tA };
  const roomId = (await (await post('/api/rooms', { name: 'Call-Raum' }, authA)).json()).room.id;
  await addMember(roomId, tA, uB.email);

  const wsA = await wsConnect(tA);
  const wsB = await wsConnect(tB);
  await nextMsg(wsA, 'hello');
  await nextMsg(wsB, 'hello');

  // B betritt zuerst den Call, A danach -> A bekommt B als Peer
  wsB.send(JSON.stringify({ type: 'call-join', room_id: roomId }));
  const peersB = await nextMsg(wsB, 'peers');
  assert.deepStrictEqual(peersB.peers, []);

  const bJoinedPromise = nextMsg(wsB, 'peer-joined');
  wsA.send(JSON.stringify({ type: 'call-join', room_id: roomId }));
  const peersA = await nextMsg(wsA, 'peers');
  assert.strictEqual(peersA.peers.length, 1, 'A sieht B als Peer');
  const bJoined = await bJoinedPromise;
  assert.ok(bJoined.user.id, 'B wird über den Beitritt von A informiert');

  // A schickt ein offer an B -> B muss das Signal erhalten
  const bId = peersA.peers[0].id;
  const sigPromise = nextMsg(wsB, 'signal');
  wsA.send(JSON.stringify({
    type: 'signal', room_id: roomId, target: bId,
    data: { kind: 'offer', sdp: { type: 'offer', sdp: 'v=0 fake-offer' } },
  }));
  const sig = await sigPromise;
  assert.strictEqual(sig.data.kind, 'offer');
  assert.strictEqual(sig.data.sdp.sdp, 'v=0 fake-offer');
  assert.ok(sig.from.id, 'Absender ist gesetzt');

  wsA.close(); wsB.close();
});

test('Nachrichtenhistorie: 250 Nachrichten -> die neuesten 200 aufsteigend', async () => {
  const user = await register('Historie', 'historie');
  const auth = { Authorization: 'Bearer ' + user.token };
  const roomId = (await (await post('/api/rooms', { name: 'Historie-Raum' }, auth)).json()).room.id;

  const ids = [];
  for (let i = 1; i <= 250; i++) {
    const res = await post('/api/rooms/' + roomId + '/messages', { body: 'Nachricht ' + i }, auth);
    assert.strictEqual(res.status, 201, 'Anlegen von Nachricht ' + i + ' fehlgeschlagen');
    ids.push((await res.json()).message.id);
  }

  const list = (await (await fetch(base + '/api/rooms/' + roomId + '/messages', { headers: auth })).json()).messages;
  assert.strictEqual(list.length, 200, 'es muessen genau 200 Nachrichten geliefert werden');
  assert.strictEqual(list[0].id, ids[50], 'erste gelieferte Nachricht ist die 51.');
  assert.strictEqual(list[199].id, ids[249], 'letzte gelieferte Nachricht ist die 250.');
  assert.strictEqual(list[0].body, 'Nachricht 51');
  assert.strictEqual(list[199].body, 'Nachricht 250');
  for (let i = 1; i < list.length; i++) {
    assert.ok(list[i].id > list[i - 1].id, 'Nachrichten sind aufsteigend sortiert');
  }
});

test('Mitglieds-Endpunkte lehnen ererbte Objektnamen als Rolle ab', async () => {
  const admin = await register('RollenAdmin', 'rollena');
  const gast = await register('RollenGast', 'rollenb');
  const auth = { Authorization: 'Bearer ' + admin.token };
  const roomId = (await (await post('/api/rooms', { name: 'Rollen-Raum' }, auth)).json()).room.id;

  for (const bad of ['constructor', 'toString', '__proto__']) {
    const added = await post('/api/rooms/' + roomId + '/members', { email: gast.email, role: bad }, auth);
    assert.strictEqual(added.status, 400, 'POST muss ' + bad + ' ablehnen');

    const patched = await fetch(base + '/api/rooms/' + roomId + '/members/' + gast.id, {
      method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ role: bad }),
    });
    assert.strictEqual(patched.status, 400, 'PATCH muss ' + bad + ' ablehnen');
  }
});

test('Moderator darf Administratoren nicht herabstufen, Admin schon', async () => {
  const admin = await register('DemoteAdmin', 'demotea');
  const mod = await register('DemoteMod', 'demoteb');
  const ziel = await register('DemoteZiel', 'demotec');
  const authA = { Authorization: 'Bearer ' + admin.token };
  const authM = { Authorization: 'Bearer ' + mod.token };
  const roomId = (await (await post('/api/rooms', { name: 'Demote-Raum' }, authA)).json()).room.id;

  /* Moderator aufnehmen, Admin ernennt zweiten Admin */
  await addMember(roomId, admin.token, mod.email, 'moderator');
  const patchRole = (token, userId, role) => fetch(base + '/api/rooms/' + roomId + '/members/' + userId, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role }),
  });
  assert.strictEqual((await patchRole(admin.token, ziel.id, 'admin')).status, 200, 'Admin ernennt zweiten Admin');

  /* Moderator: Herabstufung eines Admins ist verboten */
  assert.strictEqual((await patchRole(mod.token, ziel.id, 'member')).status, 403, 'Moderator darf Admin nicht zum Mitglied machen');
  assert.strictEqual((await patchRole(mod.token, ziel.id, 'moderator')).status, 403, 'Moderator darf Admin nicht zum Moderator machen');

  /* Admin: darf weiterhin Moderator und Mitglied setzen */
  assert.strictEqual((await patchRole(admin.token, ziel.id, 'moderator')).status, 200, 'Admin darf Admin zum Moderator machen');
  assert.strictEqual((await patchRole(admin.token, ziel.id, 'member')).status, 200, 'Admin darf Admin zum Mitglied machen');
});

test('Entferntes Mitglied erhaelt keine Raum-Broadcasts mehr (Chat, Call, Sharing)', async () => {
  const admin = await register('EntfAdmin', 'entfa');
  const mitglied = await register('EntfMitglied', 'entfb');
  const authA = { Authorization: 'Bearer ' + admin.token };
  const roomId = (await (await post('/api/rooms', { name: 'Entfernen-Raum' }, authA)).json()).room.id;
  await addMember(roomId, admin.token, mitglied.email);

  const wsA = await wsConnect(admin.token);
  const wsM = await wsConnect(mitglied.token);
  await nextMsg(wsA, 'hello'); await nextMsg(wsM, 'hello');
  wsA.send(JSON.stringify({ type: 'enter', room_id: roomId }));
  wsM.send(JSON.stringify({ type: 'enter', room_id: roomId }));
  await nextMsg(wsA, 'presence-list'); await nextMsg(wsM, 'presence-list');

  wsM.send(JSON.stringify({ type: 'call-join', room_id: roomId }));
  await nextMsg(wsM, 'peers');
  wsA.send(JSON.stringify({ type: 'call-join', room_id: roomId }));
  const peersVorher = await nextMsg(wsA, 'peers');
  assert.strictEqual(peersVorher.peers.length, 1, 'Mitglied ist vor dem Entfernen im Call');
  await nextMsg(wsM, 'peer-joined');

  wsM.send(JSON.stringify({ type: 'sharing', room_id: roomId, sharing: true, stream_id: 'strom-entf' }));
  const shStart = await nextMsg(wsA, 'sharing');
  assert.strictEqual(shStart.sharing, true);
  await nextMsg(wsM, 'sharing');

  wsM._buf.length = 0;   /* Altpuffer leeren: nur Nachrichten NACH dem Entfernen zaehlen */
  const raus = await fetch(base + '/api/rooms/' + roomId + '/members/' + mitglied.id, { method: 'DELETE', headers: authA });
  assert.strictEqual(raus.status, 200);

  /* Freigabe des Entfernten endet fuer die verbliebenen Mitglieder. */
  const shEnde = await nextMsg(wsA, 'sharing');
  assert.strictEqual(shEnde.sharing, false, 'Bildschirmfreigabe des Entfernten muss enden');

  wsA.send(JSON.stringify({ type: 'chat', room_id: roomId, body: 'Nach der Entfernung' }));
  await nextMsg(wsA, 'chat');
  await new Promise((r) => setTimeout(r, 250));

  const beimEntfernten = wsM._buf.filter((m) => m.type !== 'hello' && m.type !== 'error');
  assert.deepStrictEqual(beimEntfernten, [], 'Entfernter erhaelt keine Raum-Broadcasts mehr');

  /* Call-Liste enthaelt den Entfernten nicht mehr. */
  wsA.send(JSON.stringify({ type: 'call-leave', room_id: roomId }));
  await new Promise((r) => setTimeout(r, 100));
  wsA._buf.length = 0;
  wsA.send(JSON.stringify({ type: 'call-join', room_id: roomId }));
  const peersNachher = await nextMsg(wsA, 'peers');
  assert.deepStrictEqual(peersNachher.peers, [], 'entferntes Mitglied ist nicht mehr im Call');

  wsA.close(); wsM.close();
});

test('Bearbeiten/Loeschen nach Entfernen aus dem Raum -> 403', async () => {
  const admin = await register('MsgAdmin', 'msga');
  const mitglied = await register('MsgMitglied', 'msgb');
  const authA = { Authorization: 'Bearer ' + admin.token };
  const authM = { Authorization: 'Bearer ' + mitglied.token };
  const roomId = (await (await post('/api/rooms', { name: 'Msg-Raum' }, authA)).json()).room.id;
  await addMember(roomId, admin.token, mitglied.email);

  const angelegt = await post('/api/rooms/' + roomId + '/messages', { body: 'Text vorher' }, authM);
  assert.strictEqual(angelegt.status, 201);
  const msgId = (await angelegt.json()).message.id;

  /* Als Mitglied darf er die eigene Nachricht bearbeiten. */
  const editOk = await fetch(base + '/api/rooms/' + roomId + '/messages/' + msgId, {
    method: 'PATCH', headers: { ...authM, 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'Text neu' }),
  });
  assert.strictEqual(editOk.status, 200);

  const raus = await fetch(base + '/api/rooms/' + roomId + '/members/' + mitglied.id, { method: 'DELETE', headers: authA });
  assert.strictEqual(raus.status, 200);

  const editNo = await fetch(base + '/api/rooms/' + roomId + '/messages/' + msgId, {
    method: 'PATCH', headers: { ...authM, 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'Text nach Rauswurf' }),
  });
  assert.strictEqual(editNo.status, 403, 'Bearbeiten nach Entfernen muss abgelehnt werden');
  const delNo = await fetch(base + '/api/rooms/' + roomId + '/messages/' + msgId, { method: 'DELETE', headers: authM });
  assert.strictEqual(delNo.status, 403, 'Loeschen nach Entfernen muss abgelehnt werden');

  const list = (await (await fetch(base + '/api/rooms/' + roomId + '/messages', { headers: authA })).json()).messages;
  const found = list.find((m) => m.id === msgId);
  assert.ok(found, 'Nachricht darf nicht geloescht worden sein');
  assert.strictEqual(found.body, 'Text neu');
});

test('Rolle eines unbekannten Nutzers aendern liefert 404 statt 500', async () => {
  const admin = await register('PatchAdmin', 'pata');
  const auth = { Authorization: 'Bearer ' + admin.token };
  const roomId = (await (await post('/api/rooms', { name: 'Patch-Raum' }, auth)).json()).room.id;
  const res = await fetch(base + '/api/rooms/' + roomId + '/members/999999', {
    method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'member' }),
  });
  assert.strictEqual(res.status, 404);
  assert.ok((await res.json()).error);
});
