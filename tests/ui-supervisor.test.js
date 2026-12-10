'use strict';
/**
 * Teaming — Kopfzeile/Dashboard als Supervisor (echter Browsertest).
 *
 * Headless Chrome, echter Server, echte Anmeldung über das Formular:
 *  - „Verwaltung" ist in der Kopfzeile sichtbar (Beschriftung, nicht nur Symbol)
 *  - „Verwaltung" ist im Dashboard sichtbar
 *  - die beiden Nachrichtenknöpfe (Antworten / Emoji) sind gleich groß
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
const { makeSupervisor } = require('../scripts/make-supervisor');

const AT = String.fromCharCode(64);
const MAIL = 'leitung' + AT + 'teaming' + String.fromCharCode(46) + 'test';
const PASSWORD = 'geheim123';

const CHROME = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
].filter(Boolean).find((p) => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }) || null;

let srv, base, dir, chrome, ws, sessionId;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
async function evaluate(expr) {
  const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('JS-Fehler: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || JSON.stringify(r.exceptionDetails)));
  return r.result.value;
}

before(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-ui-'));
  srv = createServer({
    dbPath: path.join(tmp, 'ui.db'),
    jwtSecret: 'ui-test',
    supervisor: { name: 'Leitung Person', email: MAIL },
  });
  makeSupervisor(srv.db, MAIL, PASSWORD);
  const addr = await srv.start(0);
  base = 'http://localhost:' + addr.port;

  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-chrome-'));
  chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--disable-extensions',
    '--window-size=1280,900', '--remote-debugging-port=0',
    '--user-data-dir=' + path.join(dir, 'profile'), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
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
  const { targetInfos } = await cdp('Target.getTargets', {}, false);
  const page = targetInfos.find((t) => t.type === 'page');
  sessionId = (await cdp('Target.attachToTarget', { targetId: page.targetId, flatten: true }, false)).sessionId;
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Page.navigate', { url: base + '/' });
  for (let i = 0; i < 80; i++) {
    if (await evaluate('typeof enterApp === "function"')) break;
    await sleep(250);
  }
  assert.strictEqual(await evaluate('typeof enterApp'), 'function', 'app.js nicht geladen');

  /* Anmeldung wie ein Mensch: Felder füllen, Formular absenden. */
  await evaluate(`(() => {
    document.getElementById('login-email').value = ${JSON.stringify(MAIL)};
    document.getElementById('login-password').value = ${JSON.stringify(PASSWORD)};
    document.getElementById('login-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    return true;
  })()`);
  for (let i = 0; i < 60; i++) {
    if (await evaluate('!document.getElementById("app-view").classList.contains("hidden")')) break;
    await sleep(250);
  }
  assert.ok(await evaluate('!document.getElementById("app-view").classList.contains("hidden")'), 'Anmeldung fehlgeschlagen');
  await sleep(600);   /* Dashboard/Räume nachladen */
});

after(async () => {
  try { if (ws) ws.close(); } catch (e) {}
  try { if (chrome) chrome.kill(); } catch (e) {}
  try { await srv.close(); } catch (e) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
});

const sichtbar = (id) => `(() => {
  const el = document.getElementById(${JSON.stringify(id)});
  if (!el) return { fehlt: true };
  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const lbl = el.querySelector('.lbl');
  const lcs = lbl ? getComputedStyle(lbl) : null;
  return {
    fehlt: false,
    sichtbar: cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0,
    text: el.textContent.trim(),
    title: el.title || '',
    lblBreite: lcs ? parseFloat(lcs.maxWidth) || lcs.maxWidth : null,
    lblOpazitaet: lcs ? Number(lcs.opacity) : null,
  };
})()`;

test('Kopfzeile: Verwaltung ist als Supervisor sichtbar, Bezeichnung im Tooltip', { skip: !CHROME }, async () => {
  const r = await evaluate(sichtbar('supervisor-btn'));
  assert.ok(!r.fehlt && r.sichtbar, 'Verwaltungsknopf in der Kopfzeile nicht sichtbar: ' + JSON.stringify(r));
  /* Frank-Vorgabe: keine sichtbare Beschriftung in der Leiste — sie steht im Tooltip. */
  assert.match(r.title, /Verwaltung/);
  assert.ok(!/Verwaltung/.test(r.text), 'sichtbare Beschriftung trotz Tooltip: ' + JSON.stringify(r.text));
  assert.ok(r.lblBreite === null, 'es gibt noch ein Beschriftungs-Element (.lbl): ' + r.lblBreite);
});

test('Dashboard: Verwaltung ist als Supervisor sichtbar', { skip: !CHROME }, async () => {
  const r = await evaluate(sichtbar('dash-verwaltung'));
  assert.ok(!r.fehlt && r.sichtbar, 'Verwaltungsknopf im Dashboard nicht sichtbar: ' + JSON.stringify(r));
  assert.match(r.text, /Verwaltung/);
});

test('Nachrichtenknöpfe sind gleich groß', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const box = document.getElementById('messages');
    box.innerHTML = '';
    renderMessage({ id: 1, user_id: 2, user_name: 'Anna', created_at: new Date().toISOString(),
                    body: 'Kurze Nachricht', reactions: [] }, false);
    const btns = [...box.querySelectorAll('.msg-actions .act')].map((b) => b.getBoundingClientRect());
    return { anzahl: btns.length, breiten: btns.map((r) => Math.round(r.width)), hoehen: btns.map((r) => Math.round(r.height)) };
  })()`);
  assert.strictEqual(r.anzahl, 2);
  assert.strictEqual(r.breiten[0], r.breiten[1], 'Breiten unterscheiden sich: ' + JSON.stringify(r));
  assert.strictEqual(r.hoehen[0], r.hoehen[1], 'Höhen unterscheiden sich: ' + JSON.stringify(r));
  assert.ok(r.breiten[0] >= 20 && r.breiten[0] <= 40, 'unerwartete Knopfgröße: ' + r.breiten[0]);
});
