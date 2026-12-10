'use strict';
const io = require('./log');
/**
 * Wer ist Supervisor? — Referenzdatei statt Datenbank-Flag.
 *
 * Die Datei `supervisor.json` im Projektwurzelverzeichnis nennt genau eine
 * Person (Anzeigename + E-Mail). Die E-Mail ist eindeutig und entscheidet:
 * ein bestehendes Konto mit dieser Adresse gilt als Supervisor.
 *
 * Bewusst NICHT in der Datei: ein Passwort. Das Kennwort gehört zum Konto und
 * liegt als bcrypt-Hash in der Datenbank (angelegt mit
 * `node scripts/make-supervisor.js`).
 *
 * Die Datei liegt außerhalb von `public/`, wird also nie ausgeliefert, ist in
 * .gitignore und sollte zusätzlich per Dateirechten geschützt werden
 * (scripts/protect-supervisor.cjs).
 *
 * Beispiel:
 *   { "name": "Frank Scotti", "email": "frank@beispiel.de" }
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_DATEI = path.join(__dirname, 'supervisor.json');

/* E-Mail: pragmatische Prüfung — genau ein @, keine Leerzeichen, Punkt in der Domain. */
function gueltigeEmail(mail) {
  return typeof mail === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(mail) && mail.length <= 160;
}

/**
 * Liest die Supervisor-Referenz.
 * @param {string} [datei]
 * @returns {{name: string, email: string, datei: string}|null}
 */
function loadSupervisor(datei = DEFAULT_DATEI) {
  let roh;
  try {
    roh = fs.readFileSync(datei, 'utf8');
  } catch (e) {
    return null;   /* keine Datei = kein benannter Supervisor (Altverhalten über DB-Flag) */
  }
  let daten;
  try {
    daten = JSON.parse(roh);
  } catch (e) {
    io.err('[supervisor] supervisor.json ist kein gültiges JSON — Datei ignoriert:', e.message);
    return null;
  }
  const email = String(daten.email || '').trim().toLowerCase();
  if (!gueltigeEmail(email)) {
    io.err('[supervisor] supervisor.json enthält keine gültige E-Mail-Adresse — Datei ignoriert.');
    return null;
  }
  const name = String(daten.name || '').trim().slice(0, 80) || email;
  return { name, email, datei };
}

/** Ist diese Adresse die reservierte Supervisor-Adresse? */
function istSupervisorEmail(sup, mail) {
  return !!(sup && String(mail || '').trim().toLowerCase() === sup.email);
}

module.exports = { loadSupervisor, istSupervisorEmail, gueltigeEmail, DEFAULT_DATEI };
