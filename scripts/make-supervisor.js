'use strict';
const io = require('../log');
/**
 * Supervisor-Konto anlegen bzw. einem bestehenden Konto die Supervisor-Rolle geben.
 *
 * Aufruf:  node scripts/make-supervisor.js [email] [passwort]
 *
 * Die E-Mail kommt standardmäßig aus supervisor.json (Referenzdatei: wer ist
 * Supervisor). Ohne Passwort wird für einen NEUEN Zugang ein zufälliges Kennwort
 * erzeugt und einmalig angezeigt — gespeichert wird nur der bcrypt-Hash in der
 * Datenbank, nie das Kennwort selbst.
 *
 * Ein Supervisor darf alle Räume sehen, verwalten und entfernen — auch fremde.
 */
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { loadSupervisor } = require('../supervisor');

/**
 * @param {object} db  offene SQLite-Verbindung (node:sqlite)
 * @param {string} email
 * @param {string} [password]  nur nötig, wenn der Nutzer noch nicht existiert
 */
function makeSupervisor(db, email, password) {
  const mail = String(email || '').trim().toLowerCase();
  if (!mail) throw new Error('E-Mail nötig.');
  const user = db.prepare('SELECT id, email, is_supervisor FROM users WHERE email = ?').get(mail);
  if (!user) {
    if (!password) throw new Error('Für einen neuen Zugang ist ein Passwort nötig (min. 6 Zeichen).');
    if (String(password).length < 6) throw new Error('Passwort zu kurz (min. 6).');
    const hash = bcrypt.hashSync(String(password), 10);
    const info = db.prepare('INSERT INTO users (name, email, pw_hash, is_supervisor) VALUES (?, ?, ?, 1)')
      .run('Supervisor', mail, hash);
    return { id: Number(info.lastInsertRowid), email: mail, created: true, passwort: password };
  }
  db.prepare('UPDATE users SET is_supervisor = 1 WHERE id = ?').run(user.id);
  if (password) db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(bcrypt.hashSync(String(password), 10), user.id);
  return { id: user.id, email: mail, created: false, passwort: password || null };
}

/** Zufälliges Kennwort (einmalig sichtbar, nie gespeichert). */
function zufallsPasswort() {
  return crypto.randomBytes(12).toString('base64url');
}

module.exports = { makeSupervisor, zufallsPasswort };

if (require.main === module) {
  const { createDb } = require('../db');
  const sup = loadSupervisor();
  const email = process.argv[2] || (sup && sup.email);
  let password = process.argv[3] || null;
  if (!email) {
    io.err('Aufruf: node scripts/make-supervisor.js [email] [passwort]');
    io.err('(E-Mail fehlt — und supervisor.json nennt keine Adresse.)');
    process.exit(1);
  }
  if (!password) password = zufallsPasswort();
  const db = createDb(path.join(__dirname, '..', 'teaming.db'));
  try {
    const r = makeSupervisor(db, email, password);
    io.out(r.created ? 'Supervisor angelegt: ' + r.email : 'Zum Supervisor gemacht: ' + r.email);
    if (r.passwort) io.out('Kennwort (einmalig, bitte notieren — wird nicht gespeichert): ' + r.passwort);
    else io.out('Bestehendes Kennwort unverändert.');
  } catch (e) {
    io.err('Fehler: ' + e.message);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
