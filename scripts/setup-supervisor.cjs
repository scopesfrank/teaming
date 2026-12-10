const io = require('../log');
// Einmalig: Supervisor-Konto anlegen. Die E-Mail kommt aus supervisor.json
// (Referenzdatei), das Kennwort wird — wenn nicht als Argument übergeben —
// zufällig erzeugt und einmalig angezeigt.
//   Aufruf: node scripts/setup-supervisor.cjs [passwort]
const path = require('path');
const { createDb } = require('../db');
const { makeSupervisor, zufallsPasswort } = require('./make-supervisor');
const { loadSupervisor } = require('../supervisor');

const sup = loadSupervisor();
if (!sup) {
  io.err('Keine supervisor.json gefunden. Erst supervisor.example.json nach supervisor.json kopieren und ausfüllen.');
  process.exit(1);
}
const password = process.argv[2] || zufallsPasswort();

const db = createDb(path.join(__dirname, '..', 'teaming.db'));
try {
  const r = makeSupervisor(db, sup.email, password);
  io.out((r.created ? 'Supervisor angelegt: ' : 'Zum Supervisor gemacht: ') + r.email + '  (' + sup.name + ')');
  io.out('Kennwort (einmalig, bitte notieren — wird nicht gespeichert): ' + password);
} finally {
  db.close();
}
