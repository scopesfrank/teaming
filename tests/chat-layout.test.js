'use strict';
/**
 * Teaming — Chat-Layout der Nachrichten.
 *
 * Echter Headless-Chrome-Test gegen einen echten Server (temporäre DB):
 *  - Aktionsknöpfe (Antworten / Emoji) stehen untereinander
 *  - große Nachrichten dürfen breiter werden (Ziel: ~88 % der Chatbreite)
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
  const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true });
  if (r.exceptionDetails) throw new Error('JS-Fehler: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || JSON.stringify(r.exceptionDetails)));
  return r.result.value;
}

before(async () => {
  srv = createServer({ dbPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-chat-')), 't.db'), jwtSecret: 'test', supervisor: null });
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
  /* Breites Fenster erzwingen: bei schmaler Chatspalte begrenzen Avatar und
   * Knopfspalte die Nachrichtenbreite, nicht die max-width-Regel. */
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: base + '/' });

  for (let i = 0; i < 80; i++) {
    if (await evaluate('typeof renderMessage === "function"')) break;
    await sleep(250);
  }
  assert.strictEqual(await evaluate('typeof renderMessage'), 'function', 'app.js nicht geladen');
  /* Chatbereich sichtbar machen (ohne Anmeldung liegt die App hinter „hidden“). */
  await evaluate('document.getElementById("app-view").classList.remove("hidden"); true');
});

after(async () => {
  try { if (ws) ws.close(); } catch (e) {}
  try { if (chrome) chrome.kill(); } catch (e) {}
  try { await srv.close(); } catch (e) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
});

const PROBE = `(() => {
  /* Die Chatspalte ist standardmäßig schmal (330 px, per Zieh-Anker
   * --w-right verstellbar). Für die Breitenmessung auf eine breite Chatspalte
   * stellen — genau das, was der Zieh-Anker tut. */
  document.documentElement.style.setProperty('--w-right', '820px');
  const box = document.getElementById('messages');
  box.innerHTML = '';
  renderMessage({ id: 1, user_id: 2, user_name: 'Anna', created_at: new Date().toISOString(),
                  body: 'Eine längere Nachricht. '.repeat(40), reactions: [] }, false);
  const msg = box.querySelector('.msg');
  const acts = msg.querySelector('.msg-actions');
  const btns = [...acts.querySelectorAll('.act')];
  const r0 = btns[0].getBoundingClientRect(), r1 = btns[1].getBoundingClientRect();
  const main = msg.querySelector('.msg-main').getBoundingClientRect();
  return {
    richtung: getComputedStyle(acts).flexDirection,
    anzahl: btns.length,
    titel: btns.map((b) => b.title),
    gestapelt: r1.top >= r0.bottom - 1 && r1.left >= r0.left - 1,
    linksGleich: Math.abs(r0.left - r1.left) <= 1,
    breiteAnteil: main.width / box.clientWidth,
    boxBreite: box.clientWidth,
    msgBreite: msg.getBoundingClientRect().width,
    mainBreite: main.width,
    mainMax: getComputedStyle(msg.querySelector('.msg-main')).maxWidth,
    innerW: window.innerWidth,
  };
})()`;

test('Chat: Antworten und Emoji-Reaktion stehen untereinander', { skip: !CHROME }, async () => {
  const r = await evaluate(PROBE);
  assert.strictEqual(r.anzahl, 2, 'erwartet 2 Aktionsknöpfe');
  assert.deepStrictEqual(r.titel, ['Antworten', 'Mit Emoji reagieren']);
  assert.strictEqual(r.richtung, 'column', 'Knöpfe nicht untereinander: ' + r.richtung);
  assert.ok(r.gestapelt, 'Knöpfe liegen nicht untereinander');
  assert.ok(r.linksGleich, 'Knöpfe stehen nicht bündig untereinander');
});

test('Chat: große Nachricht darf breiter werden (~88 %)', { skip: !CHROME }, async () => {
  const r = await evaluate(PROBE);
  assert.ok(r.boxBreite > 200, 'Chatbereich ohne Breite: ' + r.boxBreite);
  assert.ok(r.breiteAnteil >= 0.8, 'Nachricht zu schmal: ' + Math.round(r.breiteAnteil * 100) + '% — ' + JSON.stringify(r));
  assert.ok(r.breiteAnteil <= 0.92, 'Nachricht zu breit: ' + Math.round(r.breiteAnteil * 100) + '% — ' + JSON.stringify(r));
});
