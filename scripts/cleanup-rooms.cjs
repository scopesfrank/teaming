'use strict';
const io = require('../log');
/**
 * Testräume entfernen.
 * Aufruf:  node scripts/cleanup-rooms.cjs           (nur anzeigen)
 *          node scripts/cleanup-rooms.cjs --apply   (löschen)
 *
 * Behalten werden „Allgemein" (offener Standardraum) und Räume, deren Name nicht
 * auf ein Testmuster passt (z. B. „Projekt Management").
 */
const path = require('path');
const { createDb } = require('../db');

const apply = process.argv.includes('--apply');
const TESTMUSTER = [
  /^Farbtest /i, /^Kurs Test /i, /^Neu /i, /^Raum B /i, /^Peer-Test /i,
  /^Zweiter Raum /i, /^Beitrittsraum /i, /^WS-Raum$/i, /^Reaction-Raum$/i,
  /^Limit-Raum$/i, /^Presence-Raum$/i, /^Call-Raum$/i, /^Reply-Raum$/i,
  /^Geschlossen$/i, /^Grenze/i, /^Overlap-Test$/i, /^KI Manager$/i,
];

const db = createDb(path.join(__dirname, '..', 'teaming.db'));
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

const del = db.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE room_id = ?)');
const delMsg = db.prepare('DELETE FROM messages WHERE room_id = ?');
const delMem = db.prepare('DELETE FROM room_members WHERE room_id = ?');
const delRoom = db.prepare('DELETE FROM rooms WHERE id = ?');
for (const r of treffer) {
  del.run(r.id);
  delMsg.run(r.id);
  delMem.run(r.id);
  delRoom.run(r.id);
}
io.out('\n' + treffer.length + ' Räume entfernt.');
io.out('Verbleibend:', db.prepare('SELECT COUNT(*) AS c FROM rooms').get().c);
db.close();
