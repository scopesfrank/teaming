'use strict';
const io = require('../log');
/**
 * Deploy-Ordner erzeugen/aktualisieren: kopiert nur die Dateien, die zum
 * Betreiben nötig sind (ohne Tests, node_modules, DB, Zertifikate, Logs).
 *
 * Aufruf:  node scripts/sync-deploy.cjs [zielordner]
 * Default:  C:\Users\User\Hermes\teaming-deploy
 *
 * Es wird nur gelöscht, was dieser Sync selbst früher angelegt hat
 * (.deploy-manifest.json) — eigene Dateien im Zielordner bleiben unberührt.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ZIEL = path.resolve(process.argv[2] || path.join(ROOT, '..', 'teaming-deploy'));

/* Was gehört in die Auslieferung? */
const DATEIEN = [
  'server.js',
  'log.js',
  'db.js',
  'package.json',
  'package-lock.json',
  'README.md',
  'start.cmd',
  'start-server.cmd',
  'start-tunnel.cmd',
  '.gitignore',
  'supervisor.example.json',
  'supervisor.js',
  'ratelimit.js',
];
const ORDNER = ['public', 'scripts'];
/* Alles andere (tests/, node_modules/, certs/, teaming.db*, *.log) bleibt draußen. */

const MANIFEST = '.deploy-manifest.json';
const IGNORE = new Set(['node_modules', 'certs', '.git', 'teaming.db', 'teaming.db-wal', 'teaming.db-shm']);

function listeQuelle() {
  const out = [];
  for (const f of DATEIEN) {
    const p = path.join(ROOT, f);
    if (fs.existsSync(p)) out.push(f);
    else io.warn('  ! fehlt in der Quelle: ' + f);
  }
  for (const d of ORDNER) {
    const base = path.join(ROOT, d);
    if (!fs.existsSync(base)) continue;
    for (const rel of fs.readdirSync(base, { recursive: true })) {
      const abs = path.join(base, rel);
      if (!fs.statSync(abs).isFile()) continue;
      if (rel.split(path.sep).some((teil) => IGNORE.has(teil))) continue;
      if (rel.endsWith('.log')) continue;
      out.push(path.join(d, rel).replace(/\\/g, '/'));
    }
  }
  return out.sort();
}

const dateien = listeQuelle();
fs.mkdirSync(ZIEL, { recursive: true });

const alt = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ZIEL, MANIFEST), 'utf8')).dateien || []; } catch (e) { return []; }
})();

/* Nur kopieren, was sich inhaltlich geändert hat — unveränderte Dateien
 * (z. B. Grafiken, Skripte) bleiben liegen und behalten ihren Zeitstempel. */
function gleich(a, b) {
  try {
    if (fs.statSync(a).size !== fs.statSync(b).size) return false;
    return Buffer.compare(fs.readFileSync(a), fs.readFileSync(b)) === 0;
  } catch (e) { return false; }
}

let kopiert = 0;
let unveraendert = 0;
for (const rel of dateien) {
  const quelle = path.join(ROOT, rel);
  const ziel = path.join(ZIEL, rel);
  fs.mkdirSync(path.dirname(ziel), { recursive: true });
  if (gleich(quelle, ziel)) { unveraendert++; continue; }
  fs.copyFileSync(quelle, ziel);
  kopiert++;
}

/* Veraltete, früher von uns kopierte Dateien entfernen. */
let entfernt = 0;
for (const rel of alt) {
  if (dateien.includes(rel)) continue;
  const ziel = path.join(ZIEL, rel);
  if (fs.existsSync(ziel)) { fs.rmSync(ziel, { force: true }); entfernt++; }
}
/* Leere Ordner aufräumen (nur solche, die leer sind). */
for (const d of ORDNER) {
  const base = path.join(ZIEL, d);
  if (!fs.existsSync(base)) continue;
  for (const rel of fs.readdirSync(base, { recursive: true }).sort().reverse()) {
    const abs = path.join(base, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory() && fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
  }
}

fs.writeFileSync(path.join(ZIEL, MANIFEST), JSON.stringify({
  erzeugt: new Date().toISOString(),
  quelle: ROOT,
  dateien,
}, null, 2) + '\n', 'utf8');

io.out('Deploy-Ordner: ' + ZIEL);
io.out('  kopiert:      ' + kopiert + ' geänderte Datei(en)');
io.out('  unverändert:  ' + unveraendert + ' Datei(en) — nicht angefasst');
io.out('  entfernt:     ' + entfernt + ' veraltete Datei(en)');
io.out('  nicht enthalten: tests/, node_modules/, certs/, teaming.db, Logs');
