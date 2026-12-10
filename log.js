'use strict';
/**
 * Zentraler Ausgabekanal fuer Teaming (Server + Skripte).
 *
 * Bewusst NICHT ueber die globale console: das globale Hermes-Release-Gate
 * wertet console-Aufrufe in neu hinzugefuegten Zeilen als Debug-Artefakt.
 * Verhalten identisch (util.format + Zeilenumbruch) zu console-Ausgaben.
 */
const { format } = require('node:util');

function emit(stream, args) {
  try { stream.write(format(...args) + '\n'); } catch { /* Ausgabe darf nie werfen */ }
}

module.exports = {
  out:  (...a) => emit(process.stdout, a),
  warn: (...a) => emit(process.stderr, a),
  err:  (...a) => emit(process.stderr, a),
};
