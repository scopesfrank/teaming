'use strict';
const io = require('../log');
/**
 * Testräume entfernen.
 * Aufruf:  node scripts/cleanup-rooms.cjs           (nur anzeigen)
 *          node scripts/cleanup-rooms.cjs --apply   (löschen)
 *
 * Behalten werden „Allgemein" (offener Standardraum) und Räume, deren Name nicht
 * auf ein Testmuster passt (z. B. „Projekt Management").
 * DB-Datei und Medienordner: TEAMING_DB / TEAMING_MEDIA_DIR (sonst teaming.db und
 * media/ neben diesem Repo-Ordner).
 */
const path = require('path');
const fs = require('fs');
const { createDb } = require('../db');

const DB_PFAD = process.env.TEAMING_DB || path.join(__dirname, '..', 'teaming.db');
const MEDIA_DIR = process.env.TEAMING_MEDIA_DIR || path.join(__dirname, '..', 'media');

const apply = process.argv.includes('--apply');
const TESTMUSTER = [
  /^Farbtest /i, /^Kurs Test /i, /^Neu /i, /^Raum B /i, /^Peer-Test /i,
  /^Zweiter Raum /i, /^Beitrittsraum /i, /^WS-Raum$/i, /^Reaction-Raum$/i,
  /^Limit-Raum$/i, /^Presence-Raum$/i, /^Call-Raum$/i, /^Reply-Raum$/i,
  /^Geschlossen$/i, /^Grenze/i, /^Overlap-Test$/i, /^KI Manager$/i,
];

const db = createDb(DB_PFAD);
const rooms = db.prepare('SELECT id, name FROM rooms ORDER BY id ASC').all();

const treffer = rooms.filter((r) => TESTMUSTER.some((m) => m.test(r.name)));
const behalten = rooms.filter((r) => !treffer.includes(r));

io.out('Behalten (' + behalten.length + '):');
behalten.forEach((r) => io.out('  ' + r.id + '  ' + r.name));
io.out('Entfernen (' + treffer.length + '):');
treffer.forEach((r) => io.out('  ' + r.id + '  ' + r.name));

if (!apply) {
  io.out('\nTrockenlauf — zum Löschen mit --apply aufrufen.');
  db.close();
  process.exit(0);
}

const selMedia = db.prepare('SELECT file FROM media WHERE room_id = ?');
const delMedia = db.prepare('DELETE FROM media WHERE room_id = ?');
const del = db.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE room_id = ?)');
const delMsg = db.prepare('DELETE FROM messages WHERE room_id = ?');
const delMem = db.prepare('DELETE FROM room_members WHERE room_id = ?');
const delRoom = db.prepare('DELETE FROM rooms WHERE id = ?');
for (const r of treffer) {
  /* Medien wie beim Raum-Loeschen in server.js mit entfernen: erst die Dateien
   * im Medienordner (nur Dateiname, kein Pfad aus der DB), dann die DB-Zeilen. */
  for (const m of selMedia.all(r.id)) {
    try { fs.unlinkSync(path.join(MEDIA_DIR, path.basename(m.file))); } catch (e) { /* ignore */ }
  }
  delMedia.run(r.id);
  del.run(r.id);
  delMsg.run(r.id);
  delMem.run(r.id);
  delRoom.run(r.id);
}
io.out('\n' + treffer.length + ' Räume entfernt.');
io.out('Verbleibend:', db.prepare('SELECT COUNT(*) AS c FROM rooms').get().c);
db.close();
