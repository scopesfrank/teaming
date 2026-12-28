'use strict';
const io = require('./log');
/**
 * Teaming — fokussierter MVP (Kurs-Räume: Chat + WebRTC-Videocall + Bildschirmfreigabe).
 *
 * Stack: Node.js + Express + ws + node:sqlite, Port 8010.
 * (siehe db.js für die begründete Abweichung von better-sqlite3)
 *
 * WebSocket-Protokoll (signaling + chat):
 *   Client -> Server:
 *     { type:'enter',       room_id }                  // Chat subscriben
 *     { type:'leave',       room_id }                  // Chat unsubscribe
 *     { type:'chat',        room_id, body }            // Nachricht senden (+broadcast)
 *     { type:'chat',        room_id, body, reply_to }  // ... als Antwort auf message-id
 *     { type:'react',       room_id, message_id, emoji } // Reaktion setzen/entfernen
 *     { type:'call-join',   room_id }                  // Call betreten (Presence)
 *     { type:'call-leave',  room_id }
 *     { type:'signal',      room_id, target, data }    // data: {kind, sdp|candidate}
 *   Server -> Client:
 *     { type:'hello',       user }
 *     { type:'chat',        message }
 *     { type:'reactions',   room_id, message_id, reactions:[{emoji,count,users[],user_ids[]}] }
 *     { type:'peers',       room_id, peers:[{id,name}] }   // an den Beitretenden
 *     { type:'peer-joined', room_id, user:{id,name} }      // an die anderen
 *     { type:'peer-left',   room_id, user:{id,name} }
 *     { type:'signal',      room_id, from, data }
 *     { type:'error',       error }
 */

const path = require('path');
const http = require('http');
const https = require('https');
const fs = require('fs');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { WebSocketServer } = require('ws');
const { createDb } = require('./db');
const { loadSupervisor, istSupervisorEmail, gueltigeEmail } = require('./supervisor');
const { createRateLimiter, clientIp, wsLimiter } = require('./ratelimit');
const crypto = require('crypto');

const COOKIE_NAME = 'teaming_token';
const TOKEN_TTL = '7d';

/* Signaturschlüssel der Anmelde-Token: JWT_SECRET oder eine lokal erzeugte,
 * nicht ausgelieferte Schlüsseldatei (.teaming-secret). Vorher stand hier ein
 * fest verdrahtetes Standardgeheimnis — wer den Quelltext kannte, konnte damit
 * selbst gültige Token ausstellen. */
const SECRET_DATEI = path.join(__dirname, '.teaming-secret');
function loadSecret() {
  if (process.env.JWT_SECRET) return String(process.env.JWT_SECRET);
  try {
    const vorhanden = fs.readFileSync(SECRET_DATEI, 'utf8').trim();
    if (vorhanden.length >= 32) return vorhanden;
  } catch (e) { /* Datei fehlt -> unten erzeugen */ }
  const neu = crypto.randomBytes(48).toString('base64url');
  try {
    fs.writeFileSync(SECRET_DATEI, neu + '\n', { mode: 0o600 });
  } catch (e) {
    io.err('[sicherheit] Schlüsseldatei konnte nicht geschrieben werden:', e.message);
  }
  return neu;
}

/* Protokollierung einschalten mit TEAMING_LOG=1 (zeigt, was Clients wirklich tun). */
const LOG_ON = process.env.TEAMING_LOG === '1';
function log(...a) {
  if (LOG_ON) io.out(new Date().toISOString().slice(11, 19), ...a);
}

function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email };
}

/**
 * Baut die App + HTTP-Server + WebSocket-Server.
 * @param {object} [opts]
 * @param {string} [opts.dbPath]  Pfad zur SQLite-Datei (default: ./teaming.db)
 * @param {string} [opts.jwtSecret]
 * @returns {{app, httpServer, wss, db, start, close}}
 */
function createServer(opts = {}) {
  const dbPath = opts.dbPath || path.join(__dirname, 'teaming.db');
  const secret = opts.jwtSecret || loadSecret();
  const db = createDb(dbPath);

  /* Medien-Speicher: hochgeladene Dateien liegen lokal im Ordner media/ (bewusst
   * NICHT in der Datenbank und nicht in public/). Ausgeliefert werden sie nur an
   * Mitglieder des jeweiligen Raums über GET /api/media/:id. */
  const MEDIA_DIR = opts.mediaDir || path.join(__dirname, 'media');
  try { fs.mkdirSync(MEDIA_DIR, { recursive: true }); } catch (e) { io.err('[medien] Ordner nicht anlegbar:', e.message); }
  const MAX_MEDIA = Number(process.env.TEAMING_MAX_MEDIA) || 25 * 1024 * 1024;   /* 25 MB je Datei */

  /* Supervisor-Referenz: Datei supervisor.json (Name + E-Mail, kein Passwort).
   * Das Passwort des Kontos liegt als Hash in der Datenbank. */
  const supervisor = opts.supervisor !== undefined
    ? opts.supervisor
    : (opts.supervisorDatei ? loadSupervisor(opts.supervisorDatei) : loadSupervisor());

  /* HTTPS, sobald ein Zertifikat vorliegt — Kamera/Mikrofon brauchen einen sicheren
   * Kontext, sonst fragt z. B. ein Handy gar nicht nach der Freigabe.
   * Zertifikat erzeugen: node scripts/make-cert.cjs   (mit TEAMING_HTTP=1 erzwingbar http) */
  const keyPath = path.join(__dirname, 'certs', 'key.pem');
  const certPath = path.join(__dirname, 'certs', 'cert.pem');
  const useHttps = process.env.TEAMING_HTTP !== '1' && fs.existsSync(keyPath) && fs.existsSync(certPath);

  // ---- Message/reaction helpers -------------------------------------------
  const MSG_SELECT = `
      SELECT m.id, m.room_id, m.user_id, m.body, m.created_at, m.reply_to, m.media_id, m.edited_at,
           u.name AS user_name,
           p.body AS reply_body, pu.name AS reply_user,
           md.name AS media_name, md.mime AS media_mime, md.size AS media_size
    FROM messages m
    JOIN users u ON u.id = m.user_id
    LEFT JOIN messages p ON p.id = m.reply_to AND p.room_id = m.room_id
    LEFT JOIN users pu ON pu.id = p.user_id
    LEFT JOIN media md ON md.id = m.media_id`;

  function reactionsFor(messageId) {
    const rows = db.prepare(`
      SELECT r.emoji, r.user_id, u.name AS user_name
      FROM reactions r JOIN users u ON u.id = r.user_id
      WHERE r.message_id = ?
      ORDER BY r.created_at ASC, r.rowid ASC
    `).all(messageId);
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.emoji)) map.set(r.emoji, { emoji: r.emoji, count: 0, users: [], user_ids: [] });
      const e = map.get(r.emoji);
      e.count++; e.users.push(r.user_name); e.user_ids.push(r.user_id);
    }
    return [...map.values()];
  }
  function withMedia(msg) {
    if (!msg) return msg;
    const out = { ...msg };
    const { media_id: mid, media_name, media_mime, media_size } = out;
    delete out.media_id; delete out.media_name; delete out.media_mime; delete out.media_size;
    if (mid != null) out.media = { id: mid, name: media_name, mime: media_mime, size: media_size };
    return out;
  }
  function withReactions(msg) { return withMedia({ ...msg, reactions: reactionsFor(msg.id) }); }

  // ---- Rollen & Zugriff ---------------------------------------------------
  const ROLE_RANK = { member: 1, moderator: 2, admin: 3 };
  /* Nur eigene Schlüssel akzeptieren: ROLE_RANK['constructor'] ist sonst truthy. */
  function isRole(r) { return typeof r === 'string' && Object.hasOwn(ROLE_RANK, r); }
  function getRoom(id) {
    return db.prepare('SELECT id, name, owner_id, created_at FROM rooms WHERE id = ?').get(Number(id));
  }
  function isSupervisor(userId) {
    const u = db.prepare('SELECT id, email, is_supervisor FROM users WHERE id = ?').get(Number(userId));
    if (!u) return false;
    if (Number(u.is_supervisor) === 1) return true;          /* Altbestand: Flag in der DB */
    return istSupervisorEmail(supervisor, u.email);          /* neu: Referenz per E-Mail */
  }
  function memberRole(roomId, userId) {
    const r = db.prepare('SELECT role FROM room_members WHERE room_id = ? AND user_id = ?').get(Number(roomId), Number(userId));
    return r ? r.role : null;
  }
  /* Räume ohne Eigentümer (Standardraum „Allgemein") sind offen für alle. */
  function isOpenRoom(room) { return !!room && room.owner_id == null; }
  function canAccess(room, userId) {
    if (!room) return false;
    if (isOpenRoom(room)) return true;
    if (isSupervisor(userId)) return true;
    return !!memberRole(room.id, userId);
  }
  function canManage(room, userId) {          /* umbenennen, Mitglieder verwalten */
    if (!room) return false;
    if (isSupervisor(userId)) return true;
    const r = memberRole(room.id, userId);
    return r === 'admin' || r === 'moderator';
  }
  function canAdmin(room, userId) {           /* löschen, Rollen vergeben */
    if (!room) return false;
    if (isSupervisor(userId)) return true;
    return memberRole(room.id, userId) === 'admin';
  }
  function ensureMembership(roomId, userId, role) {
    db.prepare('INSERT INTO room_members (room_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT(room_id, user_id) DO UPDATE SET role = excluded.role')
      .run(Number(roomId), Number(userId), role);
  }

  const app = express();
  app.disable('x-powered-by');
  /* Hinter einem Tunnel/Proxy (z. B. cloudflared) die echte Client-IP aus
   * X-Forwarded-For übernehmen — nur aktivieren, wenn der Zugriff ausschließlich
   * über den Proxy läuft (TEAMING_TRUST_PROXY=1), sonst ist die Angabe fälschbar. */
  const trustProxy = process.env.TEAMING_TRUST_PROXY === '1';
  if (trustProxy) app.set('trust proxy', true);

  app.use(express.json({ limit: '256kb' }));
  app.use(cookieParser());

  /* Sicherheits-Header. Sinn: XSS/Clickjacking/MIME-Schnüffelei eindämmen.
   * Die CSP erlaubt genau die Quellen, die der Client wirklich braucht
   * (MediaPipe-Bundle von jsdelivr, Modell von googleapis, eigene WS-Verbindung). */
  const CSP = [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval' https://cdn.jsdelivr.net",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss: https://cdn.jsdelivr.net https://storage.googleapis.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
  app.use((req, res, next) => {
    /* Kamera/Mikrofon ausdrücklich für die eigene Seite erlauben. Fehlt der Header,
     * gilt zwar „alles erlaubt", aber ein späterer Sicherheits-Header (Proxy/Tunnel)
     * würde sonst still jeden Zugriff mit NotAllowedError blocken. */
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self)');
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    next();
  });

  /* Grenzwerte (Tests dürfen sie über opts.limits hochsetzen). */
  const L = Object.assign({ api: 600, login: 10, loginIp: 30, register: 10, wsMsgs: 200 }, opts.limits || {});

  /* Grobe Bremse gegen Flooding über die API (je Client-Adresse). */
  const apiLimit = createRateLimiter({
    windowMs: 60000, max: L.api, key: (req) => clientIp(req, trustProxy),
    meldung: 'Zu viele Anfragen — bitte kurz warten.',
  });
  app.use('/api', apiLimit);

  /* Eigene CA zum Installieren am Handy anbieten (nur lokales Netz, kein Internet) */
  app.get('/ca.pem', (req, res) => {
    const caPath = path.join(__dirname, 'certs', 'ca.pem');
    if (!fs.existsSync(caPath)) return res.status(404).send('Keine CA vorhanden - node scripts/make-cert.cjs');
    res.type('application/x-pem-file').send(fs.readFileSync(caPath));
  });

  /* Nur public/ wird ausgeliefert; Punktdateien (z. B. .env) bleiben gesperrt.
   * supervisor.json, .teaming-secret und certs/ liegen außerhalb von public/. */
  app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'deny', index: ['index.html'] }));

  // ---- Auth helpers -------------------------------------------------------
  function issueToken(user) {
    return jwt.sign({ id: user.id, name: user.name, email: user.email }, secret, { expiresIn: TOKEN_TTL });
  }
  function setAuthCookie(res, token) {
    res.cookie(COOKIE_NAME, token, {
      httpOnly: true, sameSite: 'lax', path: '/', maxAge: 7 * 24 * 3600 * 1000,
      secure: useHttps,   /* über https nur verschlüsselt übertragen */
    });
  }
  function tokenFromReq(req) {
    if (req.cookies && req.cookies[COOKIE_NAME]) return req.cookies[COOKIE_NAME];
    const h = req.headers.authorization || '';
    if (h.startsWith('Bearer ')) return h.slice(7);
    return null;
  }
  function auth(req, res, next) {
    const token = tokenFromReq(req);
    if (!token) return res.status(401).json({ error: 'nicht angemeldet' });
    try {
      req.user = jwt.verify(token, secret);
      return next();
    } catch (e) {
      return res.status(401).json({ error: 'ungültiges Token' });
    }
  }

  // ---- Auth routes --------------------------------------------------------
  /* Supervisor-Info für die Antworten: Flag + Referenz (Name/E-Mail aus supervisor.json). */
  function supervisorInfo(userId) {
    const sup = isSupervisor(userId);
    return {
      supervisor: sup,
      supervisor_ref: (sup && supervisor) ? { name: supervisor.name, email: supervisor.email } : null,
    };
  }

  /* Bremse gegen Durchprobieren von Kennwörtern bzw. Massenregistrierung. */
  const loginLimit = createRateLimiter({
    windowMs: 15 * 60000, max: L.login,
    key: (req) => clientIp(req, trustProxy) + '|' + String((req.body && req.body.email) || '').trim().toLowerCase(),
    meldung: 'Zu viele Anmeldeversuche — bitte in einigen Minuten erneut versuchen.',
  });
  /* Zweite Bremse nur je IP: verhindert Password Spraying (viele verschiedene
   * E-Mail-Adressen von einer Adresse). Hoeheres, aber endliches Limit. */
  const loginIpLimit = createRateLimiter({
    windowMs: 15 * 60000, max: L.loginIp,
    key: (req) => clientIp(req, trustProxy),
    meldung: 'Zu viele Anmeldeversuche von dieser Adresse - bitte in einigen Minuten erneut versuchen.',
  });
  const registerLimit = createRateLimiter({
    windowMs: 60 * 60000, max: L.register, key: (req) => clientIp(req, trustProxy),
    meldung: 'Zu viele Registrierungen von dieser Adresse — bitte später erneut versuchen.',
  });

  app.post('/api/register', registerLimit, (req, res) => {
    const { name, email, password } = req.body || {};
    if (!name || !email || !password) return res.status(400).json({ error: 'name, email, password nötig' });
    const anzeige = String(name).trim().slice(0, 80);
    if (!anzeige) return res.status(400).json({ error: 'Name nötig' });
    if (String(password).length < 6) return res.status(400).json({ error: 'Passwort zu kurz (min. 6)' });
    if (String(password).length > 200) return res.status(400).json({ error: 'Passwort zu lang (max. 200)' });
    const mail = String(email).trim().toLowerCase();
    if (!gueltigeEmail(mail)) return res.status(400).json({ error: 'E-Mail-Adresse ungültig' });
    /* Die Supervisor-Adresse ist reserviert: sie wird vom Betreiber angelegt
     * (node scripts/make-supervisor.js) — sonst könnte sich jeder, der die
     * Adresse kennt, selbst zum Supervisor machen. */
    if (istSupervisorEmail(supervisor, mail)) {
      return res.status(403).json({ error: 'Diese E-Mail-Adresse ist reserviert.' });
    }
    const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(mail);
    if (exists) return res.status(409).json({ error: 'E-Mail bereits registriert' });
    const hash = bcrypt.hashSync(String(password), 10);
    const info = db.prepare('INSERT INTO users (name, email, pw_hash) VALUES (?, ?, ?)')
      .run(anzeige, mail, hash);
    const user = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(Number(info.lastInsertRowid));
    const token = issueToken(user);
    setAuthCookie(res, token);
    res.status(201).json({ user: { ...publicUser(user), ...supervisorInfo(user.id) }, token });
  });

  app.post('/api/login', loginIpLimit, loginLimit, (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'email, password nötig' });
    if (String(email).length > 200 || String(password).length > 200) {
      return res.status(401).json({ error: 'E-Mail oder Passwort falsch' });
    }
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).trim().toLowerCase());
    if (!user || !bcrypt.compareSync(String(password), user.pw_hash)) {
      return res.status(401).json({ error: 'E-Mail oder Passwort falsch' });
    }
    const token = issueToken(user);
    setAuthCookie(res, token);
    res.json({ user: { ...publicUser(user), ...supervisorInfo(user.id) }, token });
  });

  app.post('/api/logout', (req, res) => {
    res.clearCookie(COOKIE_NAME, { path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/me', auth, (req, res) => {
    const user = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(Number(req.user.id));
    if (!user) return res.status(401).json({ error: 'unbekannter Nutzer' });
    res.json({ user: { ...publicUser(user), ...supervisorInfo(user.id) } });
  });

  // ---- Rooms --------------------------------------------------------------
  app.get('/api/rooms', auth, (req, res) => {
    const uid = Number(req.user.id);
    const rows = db.prepare(`
      SELECT r.id, r.name, r.created_at, r.owner_id, u.name AS owner_name,
             CASE WHEN r.owner_id IS NULL THEN 1 ELSE 0 END AS is_open,
             (SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id) AS member_count,
             (SELECT role FROM room_members m WHERE m.room_id = r.id AND m.user_id = ?) AS my_role
      FROM rooms r LEFT JOIN users u ON u.id = r.owner_id
      ORDER BY r.id ASC
    `).all(uid);
    /* Offene Räume haben keine Mitgliederliste — dort zählt, wer gerade drin ist. */
    const rooms = rows.map((r) => {
      if (Number(r.is_open) === 1) {
        const m = presence.get(r.id);
        return { ...r, member_count: m ? m.size : 0, members_are_online: 1 };
      }
      return { ...r, members_are_online: 0 };
    });
    res.json({ rooms, supervisor: isSupervisor(uid) });
  });

  app.post('/api/rooms', auth, (req, res) => {
    const { name } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'name nötig' });
    const uid = Number(req.user.id);
    const info = db.prepare('INSERT INTO rooms (name, owner_id) VALUES (?, ?)')
      .run(String(name).trim(), uid);
    const roomId = Number(info.lastInsertRowid);
    /* Ersteller ist Administrator seines Raums */
    ensureMembership(roomId, uid, 'admin');
    const room = getRoom(roomId);
    res.status(201).json({ room: { ...room, my_role: 'admin', member_count: 1, is_open: 0 } });
  });

  /* Raum umbenennen (Admin/Moderator/Supervisor) */
  app.patch('/api/rooms/:id', auth, (req, res) => {
    const room = getRoom(req.params.id);
    if (!room) return res.status(404).json({ error: 'Raum nicht gefunden' });
    if (!canManage(room, Number(req.user.id))) return res.status(403).json({ error: 'Keine Berechtigung' });
    const { name } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'name nötig' });
    db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(String(name).trim(), room.id);
    res.json({ room: getRoom(room.id) });
  });

  /* Raum entfernen (nur Admin des Raums oder Supervisor) */
  app.delete('/api/rooms/:id', auth, (req, res) => {
    const room = getRoom(req.params.id);
    if (!room) return res.status(404).json({ error: 'Raum nicht gefunden' });
    /* Der Standardraum (ohne Eigentümer, z. B. „Allgemein") ist fest — auch für
     * Supervisoren nicht löschbar. */
    if (room.owner_id == null) return res.status(403).json({ error: 'Der Standardraum kann nicht entfernt werden.' });
    if (!canAdmin(room, Number(req.user.id))) return res.status(403).json({ error: 'Nur der Administrator des Raums darf ihn entfernen' });
    /* Medien des Raums: Dateien im Ordner media/ mit löschen (nie liegen lassen). */
    const medien = db.prepare('SELECT file FROM media WHERE room_id = ?').all(room.id);
    for (const m of medien) { try { fs.unlinkSync(path.join(MEDIA_DIR, path.basename(m.file))); } catch (e) { /* ignore */ } }
    db.prepare('DELETE FROM media WHERE room_id = ?').run(room.id);
    db.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE room_id = ?)').run(room.id);
    db.prepare('DELETE FROM messages WHERE room_id = ?').run(room.id);
    db.prepare('DELETE FROM room_members WHERE room_id = ?').run(room.id);
    db.prepare('DELETE FROM rooms WHERE id = ?').run(room.id);
    dropRoomRuntime(room.id);
    res.json({ ok: true, removed: room.id });
  });

  /* Mitglieder eines Raums */
  app.get('/api/rooms/:id/members', auth, (req, res) => {
    const room = getRoom(req.params.id);
    if (!room) return res.status(404).json({ error: 'Raum nicht gefunden' });
    const uid = Number(req.user.id);
    if (!canAccess(room, uid)) return res.status(403).json({ error: 'Kein Zugriff auf diesen Raum' });
    const members = db.prepare(`
      SELECT m.user_id AS id, u.name, u.email, m.role
      FROM room_members m JOIN users u ON u.id = m.user_id
      WHERE m.room_id = ? ORDER BY CASE m.role WHEN 'admin' THEN 0 WHEN 'moderator' THEN 1 ELSE 2 END, u.name ASC
    `).all(room.id);
    res.json({ room, members, my_role: memberRole(room.id, uid), supervisor: isSupervisor(uid) });
  });

  /* Mitglied hinzufügen (Admin/Moderator/Supervisor); Rolle „admin" nur durch Admin */
  app.post('/api/rooms/:id/members', auth, (req, res) => {
    const room = getRoom(req.params.id);
    if (!room) return res.status(404).json({ error: 'Raum nicht gefunden' });
    const uid = Number(req.user.id);
    if (!canManage(room, uid)) return res.status(403).json({ error: 'Keine Berechtigung' });
    const email = String((req.body || {}).email || '').trim().toLowerCase();
    const rawRole = (req.body || {}).role;
    const role = rawRole === undefined ? 'member' : rawRole;
    if (!isRole(role)) return res.status(400).json({ error: 'Ungültige Rolle' });
    const target = db.prepare('SELECT id, name, email FROM users WHERE email = ?').get(email);
    if (!target) return res.status(404).json({ error: 'Kein Nutzer mit dieser E-Mail' });
    if (role === 'admin' && !canAdmin(room, uid)) return res.status(403).json({ error: 'Administratorrolle nur durch Administrator' });
    ensureMembership(room.id, target.id, role);
    res.status(201).json({ member: { id: target.id, name: target.name, email: target.email, role } });
  });

  /* Rolle ändern */
  app.patch('/api/rooms/:id/members/:userId', auth, (req, res) => {
    const room = getRoom(req.params.id);
    if (!room) return res.status(404).json({ error: 'Raum nicht gefunden' });
    const uid = Number(req.user.id);
    const targetId = Number(req.params.userId);
    const role = (req.body || {}).role;
    if (!isRole(role)) return res.status(400).json({ error: 'Ungültige Rolle' });
    if (!canAdmin(room, uid) && !(canManage(room, uid) && role !== 'admin')) {
      return res.status(403).json({ error: 'Keine Berechtigung' });
    }
    if (memberRole(room.id, targetId) === 'admin' && !canAdmin(room, uid)) {
      return res.status(403).json({ error: 'Administratoren nur durch Administrator aenderbar' });
    }
    if (targetId === Number(room.owner_id) && role !== 'admin') {
      return res.status(400).json({ error: 'Der Ersteller bleibt Administrator' });
    }
    if (!db.prepare('SELECT id FROM users WHERE id = ?').get(targetId)) {
      return res.status(404).json({ error: 'Nutzer nicht gefunden' });
    }
    ensureMembership(room.id, targetId, role);
    res.json({ ok: true, role });
  });

  /* Mitglied entfernen */
  app.delete('/api/rooms/:id/members/:userId', auth, (req, res) => {
    const room = getRoom(req.params.id);
    if (!room) return res.status(404).json({ error: 'Raum nicht gefunden' });
    const uid = Number(req.user.id);
    const targetId = Number(req.params.userId);
    if (!canManage(room, uid)) return res.status(403).json({ error: 'Keine Berechtigung' });
    if (targetId === Number(room.owner_id)) return res.status(400).json({ error: 'Der Ersteller kann nicht entfernt werden' });
    if (memberRole(room.id, targetId) === 'admin' && !canAdmin(room, uid)) {
      return res.status(403).json({ error: 'Administratoren nur durch Administrator entfernbar' });
    }
    db.prepare('DELETE FROM room_members WHERE room_id = ? AND user_id = ?').run(room.id, targetId);
    entferneAusRaum(room.id, targetId);
    res.json({ ok: true });
  });

  /* Supervisor: Überblick über alle Räume */
  app.get('/api/supervisor/rooms', auth, (req, res) => {
    const uid = Number(req.user.id);
    if (!isSupervisor(uid)) return res.status(403).json({ error: 'Nur für Supervisor' });
    const rows = db.prepare(`
      SELECT r.id, r.name, r.created_at, r.owner_id, u.name AS owner_name,
             (SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id) AS member_count,
             (SELECT COUNT(*) FROM messages x WHERE x.room_id = r.id) AS message_count
      FROM rooms r LEFT JOIN users u ON u.id = r.owner_id
      ORDER BY r.id ASC
    `).all();
    res.json({ rooms: rows });
  });

  app.get('/api/rooms/:id/messages', auth, (req, res) => {
    const roomId = Number(req.params.id);
    const room = getRoom(roomId);
    if (!room) return res.status(404).json({ error: 'Raum nicht gefunden' });
    if (!canAccess(room, Number(req.user.id))) return res.status(403).json({ error: 'Geschlossener Raum — kein Mitglied' });
    const rows = db.prepare(`
      SELECT * FROM (
        ${MSG_SELECT}
        WHERE m.room_id = ?
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 200
      )
      ORDER BY created_at ASC, id ASC
    `).all(roomId);
    res.json({ messages: rows.map(withReactions) });
  });

  // REST message-create (spiegelt WS 'chat' und broadcastet ebenfalls).
    app.post('/api/rooms/:id/messages', auth, (req, res) => {
      const roomId = Number(req.params.id);
      const { body, reply_to } = req.body || {};
      if (!body || !String(body).trim()) return res.status(400).json({ error: 'body nötig' });
      const room = getRoom(roomId);
      if (!room) return res.status(404).json({ error: 'Raum nicht gefunden' });
      if (!canAccess(room, Number(req.user.id))) return res.status(403).json({ error: 'Geschlossener Raum — kein Mitglied' });
      /* Zitat nur aus demselben Raum zulassen (spiegelt den WS-Pfad). */
      let replyTo = Number(reply_to) || null;
      if (replyTo) {
        const parent = db.prepare('SELECT id, room_id FROM messages WHERE id = ?').get(replyTo);
        if (!parent || Number(parent.room_id) !== roomId) replyTo = null;
      }
      const msg = saveMessage(roomId, Number(req.user.id), String(body).slice(0, 4000), replyTo);
      broadcastChat(roomId, msg);
      res.status(201).json({ message: msg });
    });

    /* Eigene Nachricht bearbeiten (nur der Verfasser). */
    app.patch('/api/rooms/:id/messages/:msgId', auth, (req, res) => {
      const roomId = Number(req.params.id);
      const msgId = Number(req.params.msgId);
      const body = String((req.body || {}).body || '').trim();
      if (!body) return res.status(400).json({ error: 'Text fehlt' });
      const room = getRoom(roomId);
      if (!room) return res.status(404).json({ error: 'Raum nicht gefunden' });
      if (!canAccess(room, Number(req.user.id))) return res.status(403).json({ error: 'Kein Zugriff auf diesen Raum' });
      const row = db.prepare('SELECT id, room_id, user_id FROM messages WHERE id = ?').get(msgId);
      if (!row || Number(row.room_id) !== roomId) return res.status(404).json({ error: 'Nachricht nicht gefunden' });
      if (Number(row.user_id) !== Number(req.user.id)) return res.status(403).json({ error: 'Nur eigene Nachrichten bearbeitbar' });
      db.prepare("UPDATE messages SET body = ?, edited_at = datetime('now') WHERE id = ?").run(body.slice(0, 4000), msgId);
      const msg = withReactions(db.prepare(`${MSG_SELECT} WHERE m.id = ?`).get(msgId));
      broadcastRoom(roomId, { type: 'chat-edited', room_id: roomId, message_id: msgId, body: msg.body, edited_at: msg.edited_at });
      res.json({ message: msg });
    });

    /* Eigene Nachricht löschen (nur der Verfasser) — Medien der Nachricht mit entfernen. */
    app.delete('/api/rooms/:id/messages/:msgId', auth, (req, res) => {
      const roomId = Number(req.params.id);
      const msgId = Number(req.params.msgId);
      const room = getRoom(roomId);
      if (!room) return res.status(404).json({ error: 'Raum nicht gefunden' });
      if (!canAccess(room, Number(req.user.id))) return res.status(403).json({ error: 'Kein Zugriff auf diesen Raum' });
      const row = db.prepare('SELECT id, room_id, user_id, media_id FROM messages WHERE id = ?').get(msgId);
      if (!row || Number(row.room_id) !== roomId) return res.status(404).json({ error: 'Nachricht nicht gefunden' });
      if (Number(row.user_id) !== Number(req.user.id)) return res.status(403).json({ error: 'Nur eigene Nachrichten löschbar' });
      if (row.media_id) {
        const m = db.prepare('SELECT file FROM media WHERE id = ?').get(Number(row.media_id));
        if (m) { try { fs.unlinkSync(path.join(MEDIA_DIR, path.basename(m.file))); } catch (e) { /* ignore */ } }
        db.prepare('DELETE FROM media WHERE id = ?').run(Number(row.media_id));
      }
      db.prepare('DELETE FROM reactions WHERE message_id = ?').run(msgId);
      db.prepare('DELETE FROM messages WHERE id = ?').run(msgId);
      broadcastRoom(roomId, { type: 'chat-deleted', room_id: roomId, message_id: msgId });
      res.json({ ok: true, removed: msgId });
    });

  // ---- Medien (Dateien im Ordner media/, nur für Raum-Mitglieder) ---------
  /* Upload: roher Dateiinhalt im Body, Name im Header X-File-Name, optional
   * Beschriftung in X-Caption. Bewusst ohne Zusatzpaket (kein multer). */
  const mediaLimit = createRateLimiter({
    windowMs: 60000, max: 60, key: (req) => clientIp(req, trustProxy),
    meldung: 'Zu viele Uploads — bitte kurz warten.',
  });
  app.post('/api/rooms/:id/media', auth, mediaLimit, express.raw({ type: () => true, limit: MAX_MEDIA }), (req, res) => {
    const roomId = Number(req.params.id);
    const room = getRoom(roomId);
    if (!room) return res.status(404).json({ error: 'Raum nicht gefunden' });
    const uid = Number(req.user.id);
    if (!canAccess(room, uid)) return res.status(403).json({ error: 'Geschlossener Raum — kein Mitglied' });
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    if (!buf || !buf.length) return res.status(400).json({ error: 'Keine Datei empfangen' });
    if (buf.length > MAX_MEDIA) return res.status(413).json({ error: 'Datei zu groß' });
    const decodeHeader = (v) => { try { return decodeURIComponent(String(v || '')); } catch (e) { return ''; } };
    /* Dateiname säubern: keine Pfadanteile, keine Steuerzeichen, begrenzt. */
    const name = (decodeHeader(req.get('x-file-name')) || 'datei').replace(/[\r\n\t"\\/]+/g, '_').slice(0, 180);
    const mime = String(req.get('content-type') || 'application/octet-stream').slice(0, 120);
    const ext = (name.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0].toLowerCase();
    const stored = crypto.randomUUID() + ext;
    try { fs.writeFileSync(path.join(MEDIA_DIR, stored), buf); }
    catch (e) { return res.status(500).json({ error: 'Datei konnte nicht gespeichert werden' }); }
    const info = db.prepare('INSERT INTO media (room_id, user_id, name, mime, size, file) VALUES (?, ?, ?, ?, ?, ?)')
      .run(roomId, uid, name, mime, buf.length, stored);
    const caption = decodeHeader(req.get('x-caption')).slice(0, 2000);
    const msg = saveMessage(roomId, uid, caption, null, Number(info.lastInsertRowid));
    broadcastChat(roomId, msg);
    res.status(201).json({ message: msg });
  });

  /* Ausliefern: nur an Mitglieder des Raums. Nur klar unkritische Typen inline
   * (explizite Allowlist) — alles andere als Download, sonst könnte eine
   * hochgeladene HTML-Datei im Seitenkontext ausgeführt werden (XSS).
   * image/svg+xml fehlt bewusst: SVG kann Skripte tragen. */
  const INLINE_MIME = new Set([
    'image/png', 'image/jpeg', 'image/gif', 'image/webp',
    'video/mp4', 'video/webm',
    'audio/mpeg', 'audio/ogg',
    'application/pdf',
  ]);
  app.get('/api/media/:id', auth, (req, res) => {
    const row = db.prepare('SELECT id, room_id, name, mime, file FROM media WHERE id = ?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Medium nicht gefunden' });
    const room = getRoom(row.room_id);
    if (!room || !canAccess(room, Number(req.user.id))) return res.status(403).json({ error: 'Kein Zugriff' });
    const filePath = path.join(MEDIA_DIR, path.basename(row.file));
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Datei fehlt' });
    /* Parameter wie "; charset=..." abschneiden, Groß/Klein normalisieren. */
    const mime = String(row.mime || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const inline = INLINE_MIME.has(mime);
    res.setHeader('Content-Type', inline ? mime : 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', (inline ? 'inline' : 'attachment') + '; filename*=UTF-8\'\'' + encodeURIComponent(row.name || 'datei'));
    fs.createReadStream(filePath).pipe(res);
  });

  /* Wer ist gerade online (WS verbunden)? Gefiltert; nur für Supervisor oder
   * Verwalter des angegebenen Raums. */
  app.get('/api/users/online', auth, (req, res) => {
    const uid = Number(req.user.id);
    const roomId = Number(req.query.room) || 0;
    const room = roomId ? getRoom(roomId) : null;
    if (roomId && !room) return res.status(404).json({ error: 'Raum nicht gefunden' });
    if (!(isSupervisor(uid) || (room && canManage(room, uid)))) return res.status(403).json({ error: 'Keine Berechtigung' });
    const q = String(req.query.q || '').trim().toLowerCase();
    const list = [];
    for (const u of onlineUsers.values()) {
      if (u.id === uid) continue;
      if (q && !(u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q))) continue;
      list.push({ id: u.id, name: u.name, email: u.email });
    }
    list.sort((a, b) => a.name.localeCompare(b.name, 'de'));
    res.json({ users: list.slice(0, 50) });
  });

  /* Nutzersuche für die Raumverwaltung: ALLE registrierten Konten (nicht nur die
   * gerade verbundenen), mit Online-Kennzeichen und Mitgliedsstatus. */
  app.get('/api/users/search', auth, (req, res) => {
    const uid = Number(req.user.id);
    const roomId = Number(req.query.room) || 0;
    const room = roomId ? getRoom(roomId) : null;
    if (roomId && !room) return res.status(404).json({ error: 'Raum nicht gefunden' });
    if (!(isSupervisor(uid) || (room && canManage(room, uid)))) return res.status(403).json({ error: 'Keine Berechtigung' });
    const q = String(req.query.q || '').trim();
    const muster = '%' + q + '%';
    const rows = db.prepare(`
      SELECT id, name, email FROM users
      WHERE id <> ? AND (name LIKE ? OR email LIKE ?)
      ORDER BY name COLLATE NOCASE ASC
      LIMIT 100
    `).all(uid, muster, muster);
    const mitglied = new Set();
    if (room) for (const m of db.prepare('SELECT user_id FROM room_members WHERE room_id = ?').all(room.id)) mitglied.add(Number(m.user_id));
    const users = rows.map((u) => ({
      id: u.id, name: u.name, email: u.email,
      online: onlineUsers.has(Number(u.id)),
      member: mitglied.has(Number(u.id)),
    }));
    /* Gerade online zuerst, dann alphabetisch. */
    users.sort((a, b) => (Number(b.online) - Number(a.online)) || a.name.localeCompare(b.name, 'de'));
    res.json({ users: users.slice(0, 50) });
  });

  // ---- Fallen & Fehler -----------------------------------------------------
  /* Unbekannte API-Pfade als JSON (statt HTML-Fehlerseite). */
  app.use('/api', (req, res) => res.status(404).json({ error: 'unbekannter Endpunkt' }));
  /* Zentrale Fehlerbehandlung: nach außen keine Stacktraces/Interna. */
  app.use((err, req, res, next) => {
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      return res.status(400).json({ error: 'ungültige Anfrage' });
    }
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Anfrage zu groß' });
    io.err('[fehler]', req.method, req.originalUrl, (err && err.message) || err);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'Serverfehler' });
  });

  // ---- WebSocket (chat broadcast + WebRTC signaling relay, Mesh) -----------
  const httpServer = useHttps
    ? https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, app)
    : http.createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: '/ws', maxPayload: 64 * 1024 });

  /* Heartbeat: tote Sockets erkennen und schließen. Sonst bleiben „Geister“-Teilnehmer
   * in Call-/Teilnehmerlisten hängen, wenn ein Browser hart beendet wird. */
  const HEARTBEAT_MS = 30000;
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { try { ws.terminate(); } catch (e) { /* ignore */ } continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch (e) { /* ignore */ }
    }
  }, HEARTBEAT_MS);
  wss.on('close', () => clearInterval(heartbeat));

  // roomId -> Set<WebSocket>  (Chat-Abonnenten)
  const chatSubs = new Map();
  // roomId -> Map<userId, {user, status, ts}>  (Anwesenheits-Ampel)
  const presence = new Map();
  // userId -> {id, name, email, sockets:Set<WebSocket>}  (wer hat gerade ein Fenster offen)
  const onlineUsers = new Map();
  // roomId -> {user:{id,name}, stream_id}  (wer teilt gerade seinen Bildschirm)
  const sharingState = new Map();

  function onlineAdd(ws) {
    const u = ws.teamingUser;
    if (!u) return;
    let e = onlineUsers.get(u.id);
    if (!e) { e = { id: u.id, name: u.name, email: u.email || '', sockets: new Set() }; onlineUsers.set(u.id, e); }
    e.sockets.add(ws);
  }
  function onlineRemove(ws) {
    const u = ws.teamingUser;
    if (!u) return;
    const e = onlineUsers.get(u.id);
    if (!e) return;
    e.sockets.delete(ws);
    if (!e.sockets.size) onlineUsers.delete(u.id);
  }

  function presenceList(roomId) {
    const m = presence.get(roomId);
    return m ? [...m.values()].map((e) => ({ id: e.user.id, name: e.user.name, status: e.status })) : [];
  }
  function broadcastPresence(roomId, user, status) {
    const subs = chatSubs.get(roomId);
    if (!subs) return;
    const payload = JSON.stringify({ type: 'presence', room_id: roomId, user: { id: user.id, name: user.name }, status });
    for (const ws of subs) if (ws.readyState === ws.OPEN) ws.send(payload);
  }
  function setPresence(roomId, user, status) {
    if (!presence.has(roomId)) presence.set(roomId, new Map());
    presence.get(roomId).set(user.id, { user, status, ts: Date.now() });
    broadcastPresence(roomId, user, status);
  }
  /* Laufzeit-Zustand eines entfernten Raums aufräumen */
  function dropRoomRuntime(roomId) {
    const subs = chatSubs.get(roomId);
    if (subs) {
      const payload = JSON.stringify({ type: 'room-removed', room_id: roomId });
      for (const ws of subs) if (ws.readyState === ws.OPEN) ws.send(payload);
      chatSubs.delete(roomId);
    }
    presence.delete(roomId);
    sharingState.delete(roomId);
    const peers = callPeers.get(roomId);
    if (peers) {
      for (const entry of peers.values()) {
        for (const ws of entry.sockets) { try { ws.send(JSON.stringify({ type: 'room-removed', room_id: roomId })); } catch (e) { /* ignore */ } }
      }
      callPeers.delete(roomId);
    }
  }
  // roomId -> Map<userId, {user, sockets:Set<WebSocket>}>  (Call-Teilnehmer)
  const callPeers = new Map();

  /* Hat dieser Nutzer im Raum noch eine weitere offene Verbindung? */
  function hatWeitereVerbindung(roomId, ws) {
    const uid = ws.teamingUser.id;
    const subs = chatSubs.get(roomId);
    if (subs && [...subs].some((o) => o !== ws && o.teamingUser && o.teamingUser.id === uid)) return true;
    const peers = callPeers.get(roomId);
    const e = peers ? peers.get(uid) : null;
    return !!(e && [...e.sockets].some((o) => o !== ws));
  }

  /* Bildschirmfreigabe aufräumen, wenn der Teilende geht (letzte Verbindung im
   * Raum getrennt oder 'leave'). Sonst bekämen Neuankömmlinge eine beendete
   * Freigabe gemeldet (Phantom-Bildschirmfreigabe). */
  function clearSharingFor(roomId, ws) {
    const sh = sharingState.get(roomId);
    if (!sh || !sh.user || sh.user.id !== ws.teamingUser.id) return;
    if (hatWeitereVerbindung(roomId, ws)) return;
    sharingState.delete(roomId);
    broadcastRoom(roomId, { type: 'sharing', room_id: roomId, user: ws.teamingUser, sharing: false, stream_id: null });
  }

  function saveMessage(roomId, userId, body, replyTo = null, mediaId = null) {
    const info = db.prepare('INSERT INTO messages (room_id, user_id, body, reply_to, media_id) VALUES (?, ?, ?, ?, ?)')
      .run(roomId, userId, body, replyTo || null, mediaId || null);
    const row = db.prepare(`${MSG_SELECT} WHERE m.id = ?`).get(Number(info.lastInsertRowid));
    return withReactions(row);
  }

  function broadcastChat(roomId, message) {
      const subs = chatSubs.get(roomId);
      if (!subs) return;
      const payload = JSON.stringify({ type: 'chat', message });
      for (const ws of subs) if (ws.readyState === ws.OPEN) ws.send(payload);
    }

    /* Beliebige Nachricht an alle Chat-Abonnenten eines Raums (z. B. bearbeitet/gelöscht). */
    function broadcastRoom(roomId, obj) {
      const subs = chatSubs.get(roomId);
      if (!subs) return;
      const payload = JSON.stringify(obj);
      for (const ws of subs) if (ws.readyState === ws.OPEN) ws.send(payload);
    }

  function broadcastReactions(roomId, messageId) {
    const subs = chatSubs.get(roomId);
    if (!subs) return;
    const payload = JSON.stringify({ type: 'reactions', room_id: roomId, message_id: messageId, reactions: reactionsFor(messageId) });
    for (const ws of subs) if (ws.readyState === ws.OPEN) ws.send(payload);
  }

  function callRoster(roomId) {
    const m = callPeers.get(roomId);
    return m ? [...m.values()].map((e) => ({ id: e.user.id, name: e.user.name })) : [];
  }
  function broadcastCall(roomId, payload, exceptUserId) {
    const m = callPeers.get(roomId);
    if (!m) return;
    const data = JSON.stringify(payload);
    for (const [uid, entry] of m) {
      if (exceptUserId != null && uid === exceptUserId) continue;
      for (const ws of entry.sockets) if (ws.readyState === ws.OPEN) ws.send(data);
    }
  }

  function sendTo(ws, obj) {
    if (LOG_ON && obj && obj.type === 'error') log('  FEHLER an', ws.teamingUser && ws.teamingUser.name, ':', obj.error);
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  }

  /* Nachrichten-Bremse je Socket (Chat-Flooding / Signaling-Spam). */
  const msgLimit = wsLimiter({ windowMs: 10000, max: L.wsMsgs });

  /* Signal-Daten (WebRTC) nur als geprüftes Objekt mit erlaubten Feldern und
   * Längengrenzen weiterrechnen - sonst könnte ein Client beliebige Strukturen
   * an andere Teilnehmer schicken. */
  const SIGNAL_KEYS = new Set(['kind', 'type', 'sdp', 'candidate']);
  const SDP_KEYS = new Set(['type', 'sdp']);
  const CANDIDATE_KEYS = new Set(['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment']);
  const MAX_SDP = 32768;
  const MAX_CANDIDATE = 2048;
  function istSignalText(wert, max) { return typeof wert === 'string' && wert.length <= max; }
  function gueltigeSignalDaten(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    for (const key of Object.keys(data)) if (!SIGNAL_KEYS.has(key)) return false;
    if (data.kind !== undefined && !istSignalText(data.kind, 32)) return false;
    if (data.type !== undefined && !istSignalText(data.type, 32)) return false;
    if (data.sdp === undefined && data.candidate === undefined) return false;
    if (data.sdp !== undefined) {
      const sdp = data.sdp;
      if (typeof sdp === 'string') {
        if (sdp.length > MAX_SDP) return false;
      } else if (sdp && typeof sdp === 'object' && !Array.isArray(sdp)) {
        for (const key of Object.keys(sdp)) if (!SDP_KEYS.has(key)) return false;
        if (sdp.type !== undefined && !istSignalText(sdp.type, 32)) return false;
        if (sdp.sdp !== undefined && !istSignalText(sdp.sdp, MAX_SDP)) return false;
      } else return false;
    }
    if (data.candidate !== undefined) {
      const cand = data.candidate;
      if (typeof cand === 'string') {
        if (cand.length > MAX_CANDIDATE) return false;
      } else if (cand && typeof cand === 'object' && !Array.isArray(cand)) {
        for (const key of Object.keys(cand)) if (!CANDIDATE_KEYS.has(key)) return false;
        if (cand.candidate != null && !istSignalText(cand.candidate, MAX_CANDIDATE)) return false;
        if (cand.sdpMid != null && !istSignalText(cand.sdpMid, 256)) return false;
        if (cand.usernameFragment != null && !istSignalText(cand.usernameFragment, 256)) return false;
        if (cand.sdpMLineIndex != null && !(typeof cand.sdpMLineIndex === 'number' && Number.isFinite(cand.sdpMLineIndex))) return false;
      } else return false;
    }
    return true;
  }

  wss.on('connection', (ws, req) => {
    /* Nur Seiten derselben Herkunft dürfen den Socket öffnen — verhindert, dass
     * eine fremde Seite den Anmelde-Cookie mitbenutzt (CSWSH). */
    const origin = req.headers.origin;
    if (origin && req.headers.host) {
      let host = null;
      try { host = new URL(origin).host; } catch (e) { host = null; }
      if (!host || host !== req.headers.host) { ws.close(1008, 'fremde Herkunft'); return; }
    }
    // Auth über Cookie oder ?token=
    let user = null;
    try {
      const cookieHeader = req.headers.cookie || '';
      const m = /teaming_token=([^;]+)/.exec(cookieHeader);
      const url = new URL(req.url, 'http://localhost');
      const token = (m && decodeURIComponent(m[1])) || url.searchParams.get('token');
      if (token) user = jwt.verify(token, secret);
    } catch (e) { user = null; }
    if (!user) { ws.close(1008, 'unauthenticated'); return; }

    ws.teamingUser = { id: Number(user.id), name: user.name, email: user.email || '' };
    onlineAdd(ws);
    log('WS verbunden:', ws.teamingUser.name, '#' + ws.teamingUser.id);
    ws.subscribedRooms = new Set();
    ws.callRooms = new Set();
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    sendTo(ws, { type: 'hello', user: ws.teamingUser });

    ws.on('message', (raw) => {
      if (!msgLimit(ws)) { sendTo(ws, { type: 'error', error: 'Zu viele Nachrichten — kurz warten.' }); return; }
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      const roomId = Number(msg.room_id);
      /* Zugriffsschutz: geschlossene Räume nur für Mitglieder */
      if (['enter', 'chat', 'react', 'presence', 'call-join', 'signal', 'sharing', 'mic-state', 'video-state', 'leave'].includes(msg.type)) {
        const room = getRoom(roomId);
        if (!room) { sendTo(ws, { type: 'error', error: 'Raum nicht gefunden' }); return; }
        if (!canAccess(room, ws.teamingUser.id)) { sendTo(ws, { type: 'error', error: 'Geschlossener Raum — kein Mitglied.' }); return; }
      }
      switch (msg.type) {
        case 'enter': {
          log('  enter Raum', roomId, 'von', ws.teamingUser.name);
          if (!chatSubs.has(roomId)) chatSubs.set(roomId, new Set());
          chatSubs.get(roomId).add(ws);
          ws.subscribedRooms.add(roomId);
          sendTo(ws, { type: 'presence-list', room_id: roomId, list: presenceList(roomId) });
          /* Läuft gerade eine Bildschirmfreigabe? Dem Neuankömmling sofort melden,
           * sonst ordnet er den zweiten Videostrom nicht der Bühne zu. */
          const sh = sharingState.get(roomId);
          if (sh) sendTo(ws, { type: 'sharing', room_id: roomId, user: sh.user, sharing: true, stream_id: sh.stream_id });
          break;
        }
        case 'sharing': {
          log('  sharing', msg.sharing ? 'AN' : 'AUS', 'von', ws.teamingUser.name);
          /* Wer teilt gerade seinen Bildschirm? -> an alle im Raum weitergeben */
          const on = !!msg.sharing;
          const streamId = msg.stream_id ? String(msg.stream_id).slice(0, 120) : null;
          if (on) sharingState.set(roomId, { user: { id: ws.teamingUser.id, name: ws.teamingUser.name }, stream_id: streamId });
          else sharingState.delete(roomId);
          if (callPeers.has(roomId) || chatSubs.has(roomId)) {
            const payload = JSON.stringify({ type: 'sharing', room_id: roomId, user: ws.teamingUser, sharing: on, stream_id: streamId });
            const subs = chatSubs.get(roomId);
            if (subs) for (const s of subs) if (s.readyState === s.OPEN) s.send(payload);
          }
          break;
        }
        case 'mic-state': {
          /* Mikrofon an/aus melden — die anderen zeigen bei „aus" einen roten
           * Rahmen um die Kamerakachel. */
          const on = !!msg.on;
          const subs = chatSubs.get(roomId);
          if (subs) {
            const payload = JSON.stringify({ type: 'mic-state', room_id: roomId, user: ws.teamingUser, on });
            for (const s2 of subs) if (s2.readyState === s2.OPEN) s2.send(payload);
          }
          break;
        }
        case 'video-state': {
          /* Kamera an/aus melden — der Empfänger zeigt dann die Initialen an,
           * auch wenn der Browser die Spur nicht von selbst stumm schaltet. */
          const on = !!msg.on;
          const subs = chatSubs.get(roomId);
          if (subs) {
            const payload = JSON.stringify({ type: 'video-state', room_id: roomId, user: ws.teamingUser, on });
            for (const s2 of subs) if (s2.readyState === s2.OPEN) s2.send(payload);
          }
          break;
        }
        case 'presence': {
          const status = ['active', 'idle', 'away', 'offline'].includes(msg.status) ? msg.status : 'active';
          if (chatSubs.has(roomId) && chatSubs.get(roomId).has(ws)) {
            setPresence(roomId, ws.teamingUser, status);
          }
          break;
        }
        case 'leave': {
          const s = chatSubs.get(roomId);
          if (s) { s.delete(ws); if (!s.size) chatSubs.delete(roomId); }
          ws.subscribedRooms.delete(roomId);
          /* Teilnehmer verschwindet auch aus der Anwesenheit — sonst bleibt er für die
           * anderen im Meeting stehen (z. B. beim Wechsel zurück ins Dashboard). */
          const nochDa = s && [...s].some((o) => o.teamingUser && o.teamingUser.id === ws.teamingUser.id);
          if (!nochDa) {
            const m = presence.get(roomId);
            if (m) { m.delete(ws.teamingUser.id); if (!m.size) presence.delete(roomId); }
            broadcastPresence(roomId, ws.teamingUser, 'offline');
          }
          clearSharingFor(roomId, ws);
          break;
        }
        case 'chat': {
          const body = (msg.body == null ? '' : String(msg.body)).trim();
          if (!body) break;
          const room = db.prepare('SELECT id FROM rooms WHERE id = ?').get(roomId);
          if (!room) { sendTo(ws, { type: 'error', error: 'Raum nicht gefunden' }); break; }
          let replyTo = Number(msg.reply_to) || null;
          if (replyTo) {
            const parent = db.prepare('SELECT id, room_id FROM messages WHERE id = ?').get(replyTo);
            if (!parent || parent.room_id !== roomId) replyTo = null;
          }
          const saved = saveMessage(roomId, ws.teamingUser.id, body.slice(0, 4000), replyTo);
          broadcastChat(roomId, saved);
          break;
        }
        case 'react': {
          const messageId = Number(msg.message_id);
          const emoji = String(msg.emoji || '').slice(0, 8).trim();
          if (!messageId || !emoji) break;
          const target = db.prepare('SELECT id, room_id FROM messages WHERE id = ?').get(messageId);
          if (!target) { sendTo(ws, { type: 'error', error: 'Nachricht nicht gefunden' }); break; }
          const has = db.prepare('SELECT 1 AS x FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
            .get(messageId, ws.teamingUser.id, emoji);
          if (has) {
            db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
              .run(messageId, ws.teamingUser.id, emoji);
          } else {
            /* Grenze: höchstens 2 verschiedene Emojis pro Nutzer und Nachricht */
            const cnt = db.prepare('SELECT COUNT(DISTINCT emoji) AS c FROM reactions WHERE message_id = ? AND user_id = ?')
              .get(messageId, ws.teamingUser.id);
            if (Number(cnt.c) >= 2) {
              sendTo(ws, { type: 'error', error: 'Maximal 2 Emojis pro Nachricht.' });
              break;
            }
            db.prepare('INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)')
              .run(messageId, ws.teamingUser.id, emoji);
          }
          broadcastReactions(target.room_id, messageId);
          break;
        }
        case 'call-join': {
          log('  CALL-JOIN Raum', roomId, 'von', ws.teamingUser.name, '| schon drin:', callRoster(roomId).length);
          if (!callPeers.has(roomId)) callPeers.set(roomId, new Map());
          const map = callPeers.get(roomId);
          const peersBefore = callRoster(roomId).filter((p) => p.id !== ws.teamingUser.id);
          let entry = map.get(ws.teamingUser.id);
          if (!entry) { entry = { user: ws.teamingUser, sockets: new Set() }; map.set(ws.teamingUser.id, entry); }
          entry.sockets.add(ws);
          ws.callRooms.add(roomId);
          sendTo(ws, { type: 'peers', room_id: roomId, peers: peersBefore });
          broadcastCall(roomId, { type: 'peer-joined', room_id: roomId, user: ws.teamingUser }, ws.teamingUser.id);
          break;
        }
        case 'call-leave': {
          removeFromCall(ws, roomId);
          break;
        }
        case 'signal': {
          if (!gueltigeSignalDaten(msg.data)) {
            sendTo(ws, { type: 'error', error: 'Ungültige Signal-Daten' });
            break;
          }
          const target = Number(msg.target);
          const map = callPeers.get(roomId);
          if (!map) break;
          const entry = map.get(target);
          if (!entry) { sendTo(ws, { type: 'error', error: 'Peer nicht im Call' }); break; }
          const payload = JSON.stringify({ type: 'signal', room_id: roomId, from: ws.teamingUser, data: msg.data });
          for (const tws of entry.sockets) if (tws.readyState === tws.OPEN) tws.send(payload);
          break;
        }
        default:
          break;
      }
    });

    ws.on('close', () => {
      log('WS getrennt:', ws.teamingUser.name);
      onlineRemove(ws);
      const rooms = [...ws.subscribedRooms];
      for (const roomId of rooms) {
        const s = chatSubs.get(roomId);
        if (s) { s.delete(ws); if (!s.size) chatSubs.delete(roomId); }
      }
      /* Letzter Socket dieses Nutzers im Raum weg -> Ampel auf offline */
      for (const roomId of rooms) {
        const s = chatSubs.get(roomId);
        const nochDa = s && [...s].some((o) => o.teamingUser && o.teamingUser.id === ws.teamingUser.id);
        if (!nochDa) {
          broadcastPresence(roomId, ws.teamingUser, 'offline');   /* Ampel kurz auf offline … */
          const m = presence.get(roomId);                        /* … dann ganz entfernen */
          if (m) { m.delete(ws.teamingUser.id); if (!m.size) presence.delete(roomId); }
        }
      }
      /* Getrennte Verbindung räumt ihre Bildschirmfreigabe weg (auch ohne 'enter'). */
      for (const [roomId, sh] of sharingState) {
        if (sh && sh.user && sh.user.id === ws.teamingUser.id) clearSharingFor(roomId, ws);
      }
      for (const roomId of ws.callRooms) removeFromCall(ws, roomId);
    });
    ws.on('error', () => {});
  });

  function removeFromCall(ws, roomId) {
    const map = callPeers.get(roomId);
    if (!map) return;
    const uid = ws.teamingUser ? ws.teamingUser.id : null;
    const entry = uid != null ? map.get(uid) : null;
    if (entry) {
      entry.sockets.delete(ws);
      ws.callRooms.delete(roomId);
      if (!entry.sockets.size) {
        map.delete(uid);
        broadcastCall(roomId, { type: 'peer-left', room_id: roomId, user: entry.user });
        if (!map.size) callPeers.delete(roomId);
      }
    }
  }

  /* Mitglied wurde aus dem Raum entfernt: alle seine Sockets aus Chat- und
   * Call-Abonnements des Raums nehmen, Anwesenheit und Bildschirmfreigabe
   * aufräumen. Sonst bekäme der Entfernte weiter Chat-/Raum-Broadcasts. */
  function entferneAusRaum(roomId, userId) {
    const ziel = Number(userId);
    const subs = chatSubs.get(roomId);
    if (subs) {
      for (const ws of [...subs]) {
        if (ws.teamingUser && ws.teamingUser.id === ziel) {
          subs.delete(ws);
          if (ws.subscribedRooms) ws.subscribedRooms.delete(roomId);
        }
      }
      if (!subs.size) chatSubs.delete(roomId);
    }
    const peers = callPeers.get(roomId);
    const entry = peers ? peers.get(ziel) : null;
    if (peers && entry) {
      for (const ws of entry.sockets) if (ws.callRooms) ws.callRooms.delete(roomId);
      peers.delete(ziel);
      if (!peers.size) callPeers.delete(roomId);
      else broadcastCall(roomId, { type: 'peer-left', room_id: roomId, user: entry.user });
    }
    const m = presence.get(roomId);
    const pm = m ? m.get(ziel) : null;
    if (m && pm) {
      m.delete(ziel);
      if (!m.size) presence.delete(roomId);
      broadcastPresence(roomId, pm.user, 'offline');
    }
    const sh = sharingState.get(roomId);
    if (sh && sh.user && sh.user.id === ziel) {
      /* Die Sockets des Ziels sind oben bereits aus dem Raum genommen, es gibt
       * also keine weitere Verbindung mehr -> Freigabe endet. */
      sharingState.delete(roomId);
      broadcastRoom(roomId, { type: 'sharing', room_id: roomId, user: sh.user, sharing: false, stream_id: null });
    }
  }

  // ---- Lifecycle ----------------------------------------------------------
  function start(port = Number(process.env.PORT) || 8010) {
    return new Promise((resolve) => {
      httpServer.listen(port, () => resolve(httpServer.address()));
    });
  }
  function close() {
    return new Promise((resolve) => {
      for (const ws of wss.clients) { try { ws.terminate(); } catch {} }
      wss.close(() => {});
      httpServer.close(() => resolve());
      try { db.close(); } catch {}
    });
  }

  return { app, httpServer, wss, db, start, close, https: useHttps, JWT_SECRET: secret, COOKIE_NAME, supervisor };
}

if (require.main === module) {
  const srv = createServer();
  const port = Number(process.env.PORT) || 8010;
  srv.start(port).then((addr) => {
    const p = typeof addr === 'object' && addr ? addr.port : port;
    const scheme = srv.https ? 'https' : 'http';
    io.out(`Teaming läuft auf ${scheme}://localhost:${p}`);
    if (srv.https) {
      const os = require('os');
      const ips = [];
      for (const name of Object.keys(os.networkInterfaces())) {
        for (const a of os.networkInterfaces()[name] || []) if (a.family === 'IPv4' && !a.internal) ips.push(a.address);
      }
      if (ips.length) io.out(`Im lokalen Netz: ${scheme}://${ips[0]}:${p}`);
    } else {
      io.out('Hinweis: ohne Zertifikat kein Kamera-/Mikrofonzugriff auf Handys (node scripts/make-cert.cjs).');
    }
  });
}

module.exports = { createServer };
