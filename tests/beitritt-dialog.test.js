'use strict';
/**
 * Teaming — Beitrittsdialog („Meeting beitreten“).
 *
 * Echter Headless-Chrome-Test gegen einen echten Server (temporäre DB):
 *  - Reihenfolge der Optionszeilen: Hintergrund, Qualität, Kamera, Mikrofon, Ausgabe
 *  - Abstand: jede Zeile hat sichtbaren Abstand zur vorherigen (margin-top >= 12px)
 *  - Knopfzeile hebt sich von den Optionen ab
 * Übersprungen, wenn kein Chrome/Edge gefunden wird.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');

process.env.TEAMING_HTTP = '1';
const { createServer } = require('../server');

function findChrome() {
  return [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
  ].filter(Boolean).find((p) => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }) || null;
}
const CHROME = findChrome();

let srv, base, dir, chrome, ws, sessionId;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* Nachricht an das Browser-WebSocket; ist eine Session gesetzt, läuft der
 * Befehl darin (Flat-Session, Events werden ignoriert). */
function cdp(method, params = {}, useSession = true) {
  const id = cdp._id = (cdp._id || 0) + 1;
  const msg = { id, method, params };
  if (useSession && sessionId) msg.sessionId = sessionId;
  return new Promise((resolve, reject) => {
    const onMsg = (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
      if (m.id !== id) return;
      ws.off('message', onMsg);
      m.error ? reject(new Error(method + ': ' + JSON.stringify(m.error))) : resolve(m.result);
    };
    ws.on('message', onMsg);
    ws.send(JSON.stringify(msg));
    setTimeout(() => { ws.off('message', onMsg); reject(new Error('Timeout: ' + method)); }, 15000);
  });
}

async function evaluate(expr, awaitPromise = false) {
  const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise });
  if (r.exceptionDetails) throw new Error('JS-Fehler: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails));
  return r.result.value;
}

before(async () => {
  srv = createServer({ dbPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-dlg-')), 't.db'), jwtSecret: 'test', supervisor: null });
  const addr = await srv.start(0);
  base = 'http://localhost:' + addr.port;

  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-chrome-'));
  chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--disable-extensions',
    '--remote-debugging-port=0', '--user-data-dir=' + path.join(dir, 'profile'), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  /* Chrome meldet sein Browser-WebSocket auf stderr — daran anbinden. */
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('Chrome meldet kein DevTools-WebSocket')), 25000);
    chrome.stderr.on('data', (d) => {
      buf += d.toString();
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    chrome.on('exit', (c) => { clearTimeout(t); reject(new Error('Chrome beendet, Code ' + c)); });
  });

  ws = new WebSocket(wsUrl, { maxPayload: 256 * 1024 * 1024 });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });

  /* Seite als Flat-Session anhängen und alles darin steuern. */
  const { targetInfos } = await cdp('Target.getTargets', {}, false);
  const page = targetInfos.find((t) => t.type === 'page');
  const att = await cdp('Target.attachToTarget', { targetId: page.targetId, flatten: true }, false);
  sessionId = att.sessionId;
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Page.navigate', { url: base + '/' });

  /* Warten, bis app.js geladen ist. */
  for (let i = 0; i < 60; i++) {
    if (await evaluate('typeof frageRaumBeitritt === "function"')) break;
    await sleep(250);
  }
  assert.strictEqual(await evaluate('typeof frageRaumBeitritt'), 'function', 'app.js nicht geladen');
});

after(async () => {
  try { if (ws) ws.close(); } catch (e) {}
  try { if (chrome) chrome.kill(); } catch (e) {}
  try { await srv.close(); } catch (e) {}
  for (const p of [dir]) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) {} }
});

const probe = `(() => {
  frageRaumBeitritt({ id: 1, name: 'Kurs Mathe' });
  const body = document.getElementById('modal-body');
  const rows = [...body.querySelectorAll('.beitritt-zeile')];
  return {
    titel: [...body.querySelectorAll('.beitritt-titel')].map((e) => e.textContent.trim()),
    zeilen: rows.map((r) => ({ titel: (r.querySelector('.beitritt-titel') || {}).textContent,
                              margin: parseFloat(getComputedStyle(r).marginTop) || 0 })),
    knoepfe: parseFloat(getComputedStyle(body.querySelector('.beitritt-knoepfe')).marginTop) || 0,
    anzahlKnoepfe: body.querySelectorAll('.beitritt-knoepfe button').length,
    sichtbar: body.getBoundingClientRect().height > 0,
  };
})()`;

test('Beitrittsdialog: Reihenfolge Hintergrund, Qualität, Kamera, Mikrofon, Ausgabe', { skip: !CHROME }, async () => {
  const r = await evaluate(probe);
  assert.ok(r.sichtbar, 'Dialog nicht gerendert');
  assert.deepStrictEqual(r.titel, ['Hintergrund', 'Qualität', 'Kamera', 'Mikrofon', 'Ausgabe']);
});

test('Beitrittsdialog: Zeilen haben sichtbaren Abstand, Knöpfe stehen frei', { skip: !CHROME }, async () => {
  const r = await evaluate(probe);
  for (const z of r.zeilen) {
    assert.ok(z.margin >= 12, 'zu wenig Abstand über ' + z.titel + ': ' + z.margin + 'px');
  }
  assert.ok(r.knoepfe >= 24, 'Knopfzeile klebt an den Optionen: ' + r.knoepfe + 'px');
  assert.strictEqual(r.anzahlKnoepfe, 3, 'erwartet Beitreten / Nur Chat / Abbrechen');
});
