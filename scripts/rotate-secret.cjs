#!/usr/bin/env node
'use strict';
const io = require('../log');
/**
 * Rotiert den JWT-Signaturschlüssel von Teaming (.teaming-secret).
 *
 * - erzeugt 48 Zufallsbytes (base64url)
 * - schreibt die Datei mit Modus 0600
 * - beschränkt die NTFS-ACL auf den aktuellen Benutzer (icacls)
 *
 * Nebenwirkung: alle bestehenden Anmelde-Token werden ungültig.
 * Server danach neu starten.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ZIEL = path.join(__dirname, '..', '.teaming-secret');
const neu = crypto.randomBytes(48).toString('base64url');

const alt = fs.existsSync(ZIEL) ? fs.readFileSync(ZIEL, 'utf8').trim().length : 0;
fs.writeFileSync(ZIEL, neu + '\n', { mode: 0o600 });

let acl = 'übersprungen (kein icacls)';
try {
  const user = process.env.USERNAME;
  execFileSync('icacls', [ZIEL, '/inheritance:r', '/grant:r', `${user}:F`], { stdio: 'ignore' });
  acl = `nur ${user} hat Zugriff`;
} catch (e) {
  acl = 'ACL nicht gesetzt: ' + e.message;
}

io.out(`[rotation] ${ZIEL}`);
io.out(`[rotation] alt: ${alt} Zeichen, neu: ${neu.length} Zeichen, ${acl}`);
io.out('[rotation] Alle laufenden Sitzungen sind abgemeldet - Server neu starten.');