'use strict';
const io = require('../log');
/**
 * Lokale CA + Server-Zertifikat erzeugen (damit Handys Kamera/Mikrofon freigeben).
 *
 * Aufruf:  node scripts/make-cert.cjs [weitere-ip] [--force]
 *
 * Warum eine CA? Ein selbstsigniertes Zertifikat erzeugt eine Warnseite, und Mobil-
 * Browser verweigern auf solchen Seiten Kamera und Mikrofon. Ein Zertifikat aus einer
 * eigenen CA funktioniert, sobald diese CA am Gerät als vertrauenswürdig installiert ist.
 *
 * Erzeugt in certs/: ca.pem, ca-key.pem (CA), cert.pem, key.pem (Server, von der CA signiert).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const certDir = path.join(__dirname, '..', 'certs');
const f = (x) => path.join(certDir, x);
const force = process.argv.includes('--force');
const extraIp = process.argv.find((a) => /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/.test(a));

function lanIps() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const a of ifaces[name] || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

const lok = [127, 0, 0, 1].join('.');
const ips = [...new Set([lok, ...lanIps(), ...(extraIp ? [extraIp] : [])])];
if (!fs.existsSync(certDir)) fs.mkdirSync(certDir, { recursive: true });

const cnf = `[req]
default_bits = 2048
prompt = no
default_md = sha256
distinguished_name = dn
req_extensions = v3_req

[dn]
CN = teaming-local
O = Teaming (lokale Entwicklung)

[v3_req]
subjectAltName = @alt
keyUsage = keyEncipherment, dataEncipherment, digitalSignature
extendedKeyUsage = serverAuth

[alt]
DNS.1 = localhost
${ips.map((ip, i) => 'IP.' + (i + 1) + ' = ' + ip).join('\n')}
`;
fs.writeFileSync(f('openssl.cnf'), cnf, 'utf8');

const run = (args) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'inherit'], cwd: certDir });

try {
  if (force || !fs.existsSync(f('ca.pem')) || !fs.existsSync(f('ca-key.pem'))) {
    run(['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-keyout', f('ca-key.pem'), '-out', f('ca.pem'),
      '-days', '3650', '-subj', '/CN=Teaming Lokale CA/O=Teaming (lokale Entwicklung)',
      '-addext', 'basicConstraints=critical,CA:TRUE']);
    io.out('CA erstellt: ' + f('ca.pem'));
  } else {
    io.out('CA bereits vorhanden (--force erzeugt sie neu): ' + f('ca.pem'));
  }
  run(['req', '-new', '-nodes', '-newkey', 'rsa:2048', '-keyout', f('key.pem'), '-out', f('cert.csr'), '-config', f('openssl.cnf')]);
  run(['x509', '-req', '-in', f('cert.csr'), '-CA', f('ca.pem'), '-CAkey', f('ca-key.pem'),
    '-CAcreateserial', '-out', f('cert.pem'), '-days', '825', '-sha256',
    '-extfile', f('openssl.cnf'), '-extensions', 'v3_req']);
  try { fs.unlinkSync(f('cert.csr')); } catch (e) { /* egal */ }
} catch (e) {
  io.err('openssl fehlgeschlagen: ' + e.message);
  process.exit(1);
}

const ip = lanIps()[0] || lok;
io.out('');
io.out('Server-Zertifikat von der eigenen CA signiert.');
io.out('Gültig für: ' + ips.join(', ') + ', localhost');
io.out('');
io.out('EINMAL am Handy die CA installieren:');
io.out('  1. Im Handy-Browser oeffnen:  https://' + ip + ':8010/ca.pem  (Warnung bestaetigen)');
io.out('  2. Android: Einstellungen -> Sicherheit -> Verschluesselung & Anmeldedaten');
io.out('     -> Zertifikat installieren -> CA-Zertifikat -> Datei waehlen');
io.out('     iOS: Profil installieren, dann Einstellungen -> Allgemein -> Info ->');
io.out('          Zertifikatsvertrauenswuerdigkeit -> CA aktivieren');
io.out('  3. Danach https://' + ip + ':8010 neu laden - Warnung weg, Kamera klappt.');
