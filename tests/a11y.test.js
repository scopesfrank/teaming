'use strict';
/**
 * Teaming — Barrierefreiheit: Farbkontrast (WCAG AA) und Tastatur-Fokus.
 *
 * Echter Headless-Chrome-Test gegen einen echten Server (temporäre DB):
 *  - Kernflächen (Text, gedämpfter Text, Primärknopf, Link, Status) erreichen
 *    ein Kontrastverhältnis von mindestens 4,5:1 (WCAG AA für normalen Text).
 *  - Per Tastatur (Tab) fokussierte Elemente bekommen einen sichtbaren Ring
 *    (:focus-visible), nicht nur der Mausklick.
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
  const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('JS-Fehler: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || JSON.stringify(r.exceptionDetails)));
  return r.result.value;
}

before(async () => {
  srv = createServer({ dbPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-a11y-')), 't.db'), jwtSecret: 'test', supervisor: null });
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
    if (await evaluate('typeof renderMessage === "function"')) break;
    await sleep(250);
  }
  assert.strictEqual(await evaluate('typeof renderMessage'), 'function', 'app.js nicht geladen');
  await evaluate('document.getElementById("app-view").classList.remove("hidden"); true');
});

after(async () => {
  try { if (ws) ws.close(); } catch (e) {}
  try { if (chrome) chrome.kill(); } catch (e) {}
  try { await srv.close(); } catch (e) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
});

/* Kontrast im Browser berechnen — dieselbe WCAG-Formel wie im Stylesheet geprüft. */
const CONTRAST_HELPER = `
window.__kontrast = function (el) {
  const rgb = (s) => { const m = /rgba?\\((\\d+)[,\\s]+(\\d+)[,\\s]+(\\d+)(?:[,\\s]+([\\d.]+))?/.exec(s); return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null; };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  /* effektiver Hintergrund: bis zum ersten nicht-transparenten Vorfahren */
  let bg = null, node = el;
  while (node) { const c = rgb(getComputedStyle(node).backgroundColor); if (c && c[3] > 0.9) { bg = c; break; } node = node.parentElement; }
  const fg = rgb(getComputedStyle(el).color);
  if (!fg || !bg) return null;
  const l1 = lum(fg), l2 = lum(bg);
  const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
};
true;`;

const PROBE = `(() => {
  ${CONTRAST_HELPER}
  /* Nachricht anlegen, damit Link- und Meta-Farben im echten Kontext gemessen werden. */
  const box = document.getElementById('messages');
  box.innerHTML = '';
  renderMessage({ id: 1, user_id: 2, user_name: 'Anna', created_at: new Date().toISOString(),
                  body: 'Siehe https://example.com/kurs fuer Details', reactions: [] }, false);
  const link = box.querySelector('a.msg-link');
  const meta = box.querySelector('.msg-meta');
  const auth = document.querySelector('.auth-card');
  const primary = document.querySelector('.btn.primary');
  const label = document.querySelector('.muted');
  return {
    link: link ? window.__kontrast(link) : null,
    meta: meta ? window.__kontrast(meta) : null,
    primary: primary ? window.__kontrast(primary) : null,
    muted: label ? window.__kontrast(label) : null,
    auth: auth ? window.__kontrast(auth.querySelector('.brand h1')) : null,
  };
})()`;

test('Kontrast: Kernflächen erreichen WCAG AA (>= 4,5:1)', { skip: !CHROME }, async () => {
  const r = await evaluate(PROBE);
  const schwelle = 4.5;
  for (const [name, wert] of Object.entries(r)) {
    assert.ok(wert !== null, 'Kontrast nicht messbar: ' + name);
    assert.ok(wert >= schwelle, name + ' zu wenig Kontrast: ' + wert + ':1 (Ziel >= ' + schwelle + ')');
  }
});

test('Tastatur: fokussierte Schaltfläche zeigt einen sichtbaren Ring', { skip: !CHROME }, async () => {
  /* Fokus zuerst weg vom Körper, dann real die Tabulatortaste drücken — nur so
   * setzt der Browser :focus-visible (nicht beim Mausklick). */
  await evaluate('document.activeElement && document.activeElement.blur(); true');
  await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, key: 'Tab', code: 'Tab' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, key: 'Tab', code: 'Tab' });
  await sleep(150);

  const r = await evaluate(`(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return { tag: el && el.tagName, fokus: false };
    const s = getComputedStyle(el);
    return {
      tag: el.tagName, id: el.id || null,
      fokus: true,
      outlineStil: s.outlineStyle,
      outlineBreite: parseFloat(s.outlineWidth) || 0,
      passt: el.matches(':focus-visible'),
    };
  })()`);

  assert.ok(r.fokus, 'Kein Element per Tab fokussiert');
  assert.ok(r.passt, 'Fokussiertes Element ist nicht :focus-visible');
  assert.strictEqual(r.outlineStil, 'solid', 'Kein Fokusrahmen gesetzt: ' + JSON.stringify(r));
  assert.ok(r.outlineBreite >= 2, 'Fokusrahmen zu dünn: ' + r.outlineBreite + 'px');
});
