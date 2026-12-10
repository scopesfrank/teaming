'use strict';
const io = require('../log');
/**
 * Dateirechte der Supervisor-Referenz einschränken.
 *
 * Aufruf:  node scripts/protect-supervisor.cjs [datei]
 * Default: supervisor.json im Projektwurzelverzeichnis
 *
 * Windows: Vererbung entfernen und nur dem aktuellen Benutzer, SYSTEM und den
 * Administratoren Zugriff geben (SIDs, damit es unabhängig von der
 * Windows-Sprache funktioniert).
 * Linux/macOS: chmod 600.
 *
 * Hinweis: supervisor.json liegt ohnehin außerhalb von public/ und wird nie
 * ausgeliefert — die Rechte sind die zweite Schicht (Schutz gegen andere
 * Konten auf derselben Maschine).
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DATEI = path.resolve(process.argv[2] || path.join(__dirname, '..', 'supervisor.json'));

if (!fs.existsSync(DATEI)) {
  io.err('Datei nicht gefunden: ' + DATEI);
  process.exit(1);
}

try {
  if (process.platform === 'win32') {
    const ich = process.env.USERNAME;
    execFileSync('icacls', [DATEI, '/inheritance:r'], { stdio: 'ignore' });
    const grants = [ich + ':F', '*S-1-5-18:F', '*S-1-5-32-544:F'];
    execFileSync('icacls', [DATEI, '/grant:r', ...grants], { stdio: 'ignore' });
    io.out('Rechte gesetzt (nur ' + ich + ', SYSTEM, Administratoren): ' + DATEI);
  } else {
    fs.chmodSync(DATEI, 0o600);
    io.out('Rechte 600 gesetzt: ' + DATEI);
  }
} catch (e) {
  io.err('Rechte konnten nicht gesetzt werden: ' + e.message);
  process.exitCode = 1;
}
