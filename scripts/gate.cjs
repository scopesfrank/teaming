'use strict';
const io = require('../log');
/**
 * Teaming — Compliance- & Release-Gate (fail-closed).
 *
 * Ein Befehl, der VOR einer Auslieferung läuft und bei jedem Verstoß mit
 * Exit-Code 1 abbricht. Kein Schreibzugriff, keine neuen Abhängigkeiten —
 * nur Node-stdlib. Inspiriert vom Gate-Muster des Governance-Frameworks
 * (BASELINE/OPEN/CLOSED/ERROR -> hier PASS/BLOCK/SKIP/ERROR).
 *
 * Aufruf:
 *   node scripts/gate.cjs                 # statisch + Testlauf
 *   node scripts/gate.cjs --no-tests      # ohne Testsuite (schnell)
 *   node scripts/gate.cjs --live          # zusätzlich gegen laufenden Server (localhost:8010)
 *   node scripts/gate.cjs --json          # maschinenlesbare Ausgabe
 *
 * Exit: 0 = PASS (auch mit Warnungen), 1 = mindestens ein BLOCK.
 *
 * Zwei Prüfgruppen:
 *   COMPLIANCE  (C1..C7) — Härtung, Geheimnisse, Datenschutz-Hinweis, Pfad-Leak
 *   RELEASE     (R1..R5) — Tests, Deploy-Ordner, Reproduzierbarkeit, Live-Check
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

const args = process.argv.slice(2);
const positionals = args.filter((a) => !a.startsWith('--'));
const DEPLOY = path.resolve(positionals[0] || path.join(ROOT, '..', 'teaming-deploy'));
const LIVE = args.includes('--live');
const NO_TESTS = args.includes('--no-tests');
const AS_JSON = args.includes('--json');

const results = [];
function add(id, group, level, ok, msg, fix) {
  results.push({ id, group, level: ok ? 'OK' : level, ok, msg, fix: ok ? null : (fix || null) });
}

function readIf(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } }
function exists(p) { try { fs.accessSync(p); return true; } catch { return false; } }

// ---------------------------------------------------------------------------
// COMPLIANCE
// ---------------------------------------------------------------------------

function c1Headers() {
  const s = readIf(path.join(ROOT, 'server.js'));
  if (!s) return add('C1', 'COMPLIANCE', 'BLOCK', false, 'server.js nicht lesbar');
  const need = [
    ["default-src 'self'", "CSP default-src 'self'"],
    ["object-src 'none'", "CSP object-src 'none'"],
    ["frame-ancestors", "CSP frame-ancestors"],
    ['X-Content-Type-Options', 'Header X-Content-Type-Options'],
    ['nosniff', 'nosniff'],
    ['X-Frame-Options', 'Header X-Frame-Options'],
    ['Referrer-Policy', 'Header Referrer-Policy'],
    ["disable('x-powered-by')", "x-powered-by abgeschaltet"],
  ];
  const missing = need.filter(([tok]) => !s.includes(tok)).map(([, l]) => l);
  add('C1', 'COMPLIANCE', 'BLOCK', missing.length === 0,
    missing.length ? 'fehlende Sicherheits-Header/-Regeln: ' + missing.join(', ')
                   : 'alle Sicherheits-Header gesetzt (CSP/nosniff/Frame/Referrer, x-powered-by aus)');
}

function c2DeploySecrets() {
  if (!exists(DEPLOY)) return add('C2', 'COMPLIANCE', 'BLOCK', false,
    'Deploy-Ordner fehlt: ' + DEPLOY, 'node scripts/sync-deploy.cjs');
  const verboten = [
    /^\.teaming-secret$/i, /^supervisor\.json$/i, /\.pem$/i, /\.key$/i, /\.crt$/i,
    /\.db$/, /\.db-wal$/, /\.db-shm$/, /\.log$/i,
  ];
  const treffer = [];
  const walk = (dir, rel = '') => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) {
        if (['certs', 'node_modules', '.git', 'backups'].includes(e.name)) { treffer.push(r + '/ (Ordner)'); continue; }
        walk(path.join(dir, e.name), r);
      } else if (verboten.some((rx) => rx.test(e.name))) {
        treffer.push(r);
      }
    }
  };
  walk(DEPLOY);
  add('C2', 'COMPLIANCE', 'BLOCK', treffer.length === 0,
    treffer.length ? 'Geheimnisse/Laufzeitdaten im Deploy: ' + treffer.join(', ')
                   : 'Deploy-Ordner enthält keine Geheimnisse/DB/Zertifikate/Logs');
}

function c3SourceSecrets() {
  // Bekanntes Alt-Standardgeheimnis aus Teilen zusammengesetzt (kein Literal).
  const alt = ['teaming', 'dev', 'secret', 'change', 'me'].join('-');
  const muster = [
    [new RegExp(alt, 'i'), 'Alt-Standardgeheimnis im Quelltext'],
    [/BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/, 'privater Schlüssel im Quelltext'],
    [/['"]?secret['"]?\s*[:=]\s*['"][A-Za-z0-9]{16,}['"]/i, 'hartkodiertes Secret (Zuweisung)'],
  ];
  const dateien = ['server.js', 'db.js', 'ratelimit.js', 'supervisor.js']
    .map((f) => path.join(ROOT, f)).filter(exists);
  const treffer = [];
  for (const f of dateien) {
    const s = readIf(f) || '';
    s.split(/\r?\n/).forEach((ln, i) => {
      if (/^\s*(\*|\/\/)/.test(ln)) return; // Kommentare überspringen
      for (const [rx, why] of muster) if (rx.test(ln)) treffer.push(`${path.basename(f)}:${i + 1} ${why}`);
    });
  }
  add('C3', 'COMPLIANCE', 'BLOCK', treffer.length === 0,
    treffer.length ? 'hartkodierte Geheimnisse: ' + treffer.join('; ')
                   : 'keine hartkodierten Geheimnisse in server.js/db.js/ratelimit.js/supervisor.js');
}

function c4Gitignore() {
  const s = readIf(path.join(ROOT, '.gitignore'));
  if (!s) return add('C4', 'COMPLIANCE', 'BLOCK', false, '.gitignore fehlt');
  const need = ['node_modules', 'teaming.db', 'certs', 'supervisor.json', '.teaming-secret', '*.log', 'public/ice.json'];
  const zeilen = s.split(/\r?\n/).map((l) => l.trim().replace(/\/+$/, '')); // "node_modules/" == "node_modules"
  const fehlt = need.filter((n) => !zeilen.includes(n));
  add('C4', 'COMPLIANCE', 'BLOCK', fehlt.length === 0,
    fehlt.length ? '.gitignore deckt nicht ab: ' + fehlt.join(', ')
                 : '.gitignore schließt node_modules, DB, certs, supervisor.json, .teaming-secret, Logs, public/ice.json aus');
}

function c5StaticRoot() {
  const s = readIf(path.join(ROOT, 'server.js'));
  if (!s) return add('C5', 'COMPLIANCE', 'BLOCK', false, 'server.js nicht lesbar');
  const ok = /express\.static\(\s*path\.join\(__dirname,\s*['"]public['"]\)/.test(s)
    && /dotfiles:\s*['"]deny['"]/.test(s);
  add('C5', 'COMPLIANCE', 'BLOCK', ok,
    ok ? 'nur public/ wird ausgeliefert, Punktdateien gesperrt'
       : 'statische Auslieferung nicht auf public/ + dotfiles:deny beschränkt');
}

function c6Datenschutz() {
  const r = (readIf(path.join(ROOT, 'README.md')) || '') + (readIf(path.join(ROOT, 'README.de.md')) || '');
  const ok = /datenschutz|dsgvo|privacy|personenbezogen/i.test(r);
  add('C6', 'COMPLIANCE', 'WARN', ok,
    ok ? 'README enthält einen Datenschutz-/DSGVO-Hinweis'
       : 'README nennt keinen Datenschutz-/DSGVO-Hinweis (empfohlen: Datenhaltung/Art. 13)');
}

function c7PathLeak() {
  // Maschinenspezifische Leaks: Windows-Nutzerpfade, macOS-Home, eigener Hostname.
  const win = new RegExp('[A-Za-z]:[\\\\/]{1,2}Users[\\\\/]');
  const mac = /\/Users\/[A-Za-z0-9._-]+\//;
  const host = (process.env.COMPUTERNAME || os.hostname() || '').trim();
  const skipDirs = new Set(['node_modules', '.git', 'backups', 'media', 'certs']);
  const treffer = [];
  const scan = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!skipDirs.has(e.name)) scan(path.join(dir, e.name)); continue; }
      const abs = path.join(dir, e.name);
      if (abs === path.join(ROOT, 'scripts', 'gate.cjs')) continue; // eigene Muster nicht scannen
      let st; try { st = fs.statSync(abs); } catch { continue; }
      if (st.size > 2_000_000) continue;
      let t; try { t = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      if (t.includes('\u0000')) continue; // binär
      const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
      t.split(/\r?\n/).forEach((ln, i) => {
        if (win.test(ln) || mac.test(ln) || (host.length >= 6 && ln.includes(host))) {
          treffer.push(`${rel}:${i + 1}`);
        }
      });
    }
  };
  try { scan(ROOT); } catch { /* egal */ }
  add('C7', 'COMPLIANCE', 'BLOCK', treffer.length === 0,
    treffer.length ? 'maschinenspezifische Pfade/Hostname im Code: ' + treffer.slice(0, 6).join(', ') + (treffer.length > 6 ? ` (+${treffer.length - 6})` : '')
                   : 'keine maschinenspezifischen Pfade/Home-Verzeichnisse/Hostnamen in den Dateien',
    'absolute Nutzerpfade durch relative Pfade ersetzen');
}

// ---------------------------------------------------------------------------
// RELEASE
// ---------------------------------------------------------------------------

function r1Tests() {
  if (NO_TESTS) return add('R1', 'RELEASE', 'SKIP', true, 'Testsuite übersprungen (--no-tests)');
  let out = '', code = 0;
  try {
    out = execFileSync(process.execPath, ['--test'], { cwd: ROOT, encoding: 'utf8', timeout: 180000 });
  } catch (e) {
    code = e.status == null ? 1 : e.status;
    out = (e.stdout || '') + (e.stderr || '');
  }
  const pass = /(?:^|\n)ℹ pass (\d+)/.exec(out);
  const fail = /(?:^|\n)ℹ fail (\d+)/.exec(out);
  const ok = code === 0 && fail && Number(fail[1]) === 0;
  add('R1', 'RELEASE', 'BLOCK', !!ok,
    ok ? `Testsuite grün (${pass ? pass[1] : '?'} bestanden, 0 fehlgeschlagen)`
       : `Testsuite rot (exit ${code}, fail=${fail ? fail[1] : '?'})`,
    'node --test');
}

function r2DeployPresent() {
  const man = path.join(DEPLOY, '.deploy-manifest.json');
  if (!exists(DEPLOY) || !exists(man)) return add('R2', 'RELEASE', 'BLOCK', false,
    'Deploy-Ordner/-Manifest fehlt', 'node scripts/sync-deploy.cjs');
  add('R2', 'RELEASE', 'OK', true, 'Deploy-Ordner + Manifest vorhanden');
}

function r3DeployDrift() {
  const man = path.join(DEPLOY, '.deploy-manifest.json');
  if (!exists(man)) return add('R3', 'RELEASE', 'BLOCK', false, 'kein Deploy-Manifest — Drift nicht prüfbar', 'node scripts/sync-deploy.cjs');
  let liste;
  try { liste = JSON.parse(readIf(man)).dateien || []; } catch { return add('R3', 'RELEASE', 'BLOCK', false, 'Deploy-Manifest unlesbar'); }
  const drift = [];
  for (const rel of liste) {
    const a = path.join(ROOT, rel), b = path.join(DEPLOY, rel);
    if (!exists(a)) { drift.push(rel + ' (Quelle fehlt)'); continue; }
    if (!exists(b)) { drift.push(rel + ' (im Deploy fehlt)'); continue; }
    if (!fs.readFileSync(a).equals(fs.readFileSync(b))) drift.push(rel + ' (abweichend)');
  }
  // Auch neue, nicht im Manifest gelistete Dateien in Quelle melden? Nein — nur Drift.
  add('R3', 'RELEASE', 'BLOCK', drift.length === 0,
    drift.length ? 'Deploy weicht von der Quelle ab: ' + drift.slice(0, 8).join(', ') + (drift.length > 8 ? ` (+${drift.length - 8})` : '')
                 : `Deploy ist reproduzierbar (${liste.length} Dateien identisch zur Quelle)`,
    'node scripts/sync-deploy.cjs');
}

function r4Meta() {
  const pkg = readIf(path.join(ROOT, 'package.json'));
  const spec = exists(path.join(ROOT, 'SPEC.md'));
  const readme = exists(path.join(ROOT, 'README.md'));
  let ver = '?';
  try { ver = JSON.parse(pkg).version || '?'; } catch {}
  const ok = !!pkg && spec && readme;
  add('R4', 'RELEASE', 'BLOCK', ok,
    ok ? `package.json v${ver}, SPEC.md und README.md vorhanden`
       : 'Metadaten unvollständig (package.json/SPEC.md/README.md)');
}

async function r5Live() {
  if (!LIVE) return add('R5', 'RELEASE', 'SKIP', true, 'Live-Check aus (mit --live aktivieren)');
  const base = process.env.TEAMING_GATE_URL || 'http://localhost:8010';
  const get = async (p) => { try { return await fetch(base + p, { redirect: 'manual' }); } catch { return null; } };
  const home = await get('/');
  if (!home) return add('R5', 'RELEASE', 'BLOCK', false, `Server unter ${base} nicht erreichbar`, 'start-server.cmd');
  const csp = home.headers.get('content-security-policy') || '';
  const checks = [
    ['GET / = 200', home.status === 200],
    ["Header nosniff", home.headers.get('x-content-type-options') === 'nosniff'],
    ['Header X-Frame-Options', !!home.headers.get('x-frame-options')],
    ['Header Referrer-Policy', !!home.headers.get('referrer-policy')],
    ["CSP default-src 'self'", /default-src 'self'/.test(csp)],
    ['supervisor.json -> 404', (await get('/supervisor.json'))?.status === 404],
    ['.teaming-secret -> 404', (await get('/.teaming-secret'))?.status === 404],
    ['unbekannte API -> 404', (await get('/api/gibtsnicht'))?.status === 404],
  ];
  const bad = checks.filter(([, ok]) => !ok).map(([l]) => l);
  add('R5', 'RELEASE', 'BLOCK', bad.length === 0,
    bad.length ? 'Live-Checks fehlgeschlagen: ' + bad.join(', ') : `Live-Server bestanden (${checks.length} Checks)`);
}

// ---------------------------------------------------------------------------

(async function main() {
  c1Headers(); c2DeploySecrets(); c3SourceSecrets(); c4Gitignore(); c5StaticRoot(); c6Datenschutz(); c7PathLeak();
  r1Tests(); r2DeployPresent(); r3DeployDrift(); r4Meta(); await r5Live();

  const blocks = results.filter((r) => !r.ok && r.level === 'BLOCK');
  const warns = results.filter((r) => !r.ok && r.level === 'WARN');
  const gate = blocks.length ? 'BLOCK' : 'PASS';

  if (AS_JSON) {
    io.out(JSON.stringify({ gate, deploy: DEPLOY, checks: results }, null, 2));
  } else {
    io.out(`GATE=${gate}`);
    io.out(`ROOT=${ROOT}`);
    io.out(`DEPLOY=${DEPLOY}`);
    for (const r of results) {
      const tag = r.ok ? 'OK   ' : r.level.padEnd(5);
      io.out(`CHECK ${r.id.padEnd(3)} ${tag} ${r.msg}`);
      if (r.fix && !r.ok) io.out(`         FIX: ${r.fix}`);
    }
    io.out(`--- ${results.filter((r) => r.ok).length} OK, ${warns.length} WARN, ${blocks.length} BLOCK`);
    if (blocks.length) io.out('INSTRUCTION=Release blockiert — Ursachen beheben, dann erneut prüfen.');
    else io.out('INSTRUCTION=Release freigegeben (Warnungen beachten).');
  }
  process.exit(blocks.length ? 1 : 0);
})();
