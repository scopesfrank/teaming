'use strict';
/**
 * Teaming — Chat-Links (Client-Rendering).
 *
 * Prüft die ECHTEN Funktionen aus public/app.js (per Quelltext-Extraktion,
 * keine Kopie) in zwei Stufen:
 *  1. Logik: escapeHtml + linkify/formatBody im Node-Kontext.
 *  2. DOM: dieselben Funktionen in headless Chrome rendern und das Ergebnis
 *     inspizieren (href, target="_blank", rel, kein XSS, Code-Spans ohne Link).
 * Stufe 2 wird übersprungen, wenn kein Chrome/Edge gefunden wird.
 */

const { test, before } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const APP = path.join(__dirname, '..', 'public', 'app.js');
const SRC = fs.readFileSync(APP, 'utf8');

/* Nur die Render-Helfer aus app.js holen (escapeHtml … formatBody). */
function extractHelpers() {
  const start = SRC.indexOf('function escapeHtml');
  const endMark = 'function renderMessage';
  const end = SRC.indexOf(endMark, start);
  assert.ok(start > 0 && end > start, 'Render-Helfer nicht in app.js gefunden');
  return SRC.slice(start, end);
}
const HELPERS = extractHelpers();
const load = () => new Function(HELPERS + '\nreturn { escapeHtml, linkifyText, linkifyHtml, formatBody };')();
const H = load();

function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  return cands.find((p) => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }) || null;
}

test('http(s)-URL wird Link mit target=_blank', () => {
  const html = H.formatBody('Siehe https://example.org/kurs?id=7 und weiter');
  assert.match(html, /<a class="msg-link" href="https:\/\/example\.org\/kurs\?id=7" target="_blank" rel="noopener noreferrer">/);
});

test('www. bekommt https:// im href, Text bleibt wie getippt', () => {
  const html = H.formatBody('www.example.org');
  assert.match(html, /href="https:\/\/www\.example\.org"/);
  assert.match(html, />www\.example\.org<\/a>/);
});

test('Satzzeichen am Ende bleibt außerhalb des Links', () => {
  const html = H.formatBody('Schau: https://example.org/a.');
  assert.match(html, /href="https:\/\/example\.org\/a"/);
  assert.match(html, /<\/a>\./);
});

test('URL mit & und Umlauten bleibt intakt und wird escaped', () => {
  const html = H.formatBody('https://example.org/s?q=a&b=2 und https://example.org/ü');
  assert.match(html, /href="https:\/\/example\.org\/s\?q=a&amp;b=2"/);
  assert.match(html, /href="https:\/\/example\.org\/ü"/);
});

test('kein Link in Code-Span, Markdown bleibt unberührt', () => {
  const html = H.formatBody('`https://example.org/x` und **fett**');
  assert.match(html, /<code>https:\/\/example\.org\/x<\/code>/);
  assert.ok(!/href=/.test(html), 'Code-Span darf keinen Link erhalten: ' + html);
  assert.match(html, /<strong>fett<\/strong>/);
});

test('XSS: Markup in URL/Text wird escaped, keine aktiven Attribute', () => {
  const html = H.formatBody('https://example.org/"><img src=x onerror=alert(1)>');
  assert.ok(!/<img/.test(html), 'rohes img-Tag durchgelassen: ' + html);
  assert.match(html, /href="https:\/\/example\.org\/"/);
  assert.ok(!/href="[^"]*&quot;/.test(html), 'href bricht aus dem Attribut aus: ' + html);
  const js = H.formatBody('javascript:alert(1)');
  assert.ok(!/<a /.test(js), 'javascript:-Schema darf keinen Link erzeugen: ' + js);
});

test('E-Mail und internes Schema werden NICHT verlinkt', () => {
  assert.ok(!/href=/.test(H.formatBody('mailto:a@b.test')));
  assert.ok(!/href=/.test(H.formatBody('ftp://example.org/f')));
});

test('DOM (headless Chrome): gerenderte Nachricht hat anklickbaren Link', { skip: !findChrome() }, () => {
  const chrome = findChrome();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-links-'));
  const samples = [
    'Kursunterlagen: https://example.org/kurs (PDF)',
    'www.example.org',
    '`https://example.org/nur-code`',
    'https://example.org/x"><img src=x onerror=alert(1)>',
  ];
  const page = [
    '<!doctype html><meta charset="utf-8"><div id="out"></div><pre id="result"></pre>',
    '<script>',
    HELPERS,
    'const s = ' + JSON.stringify(samples) + ';',
    'const out = document.getElementById("out");',
    'for (const t of s) { const d = document.createElement("div"); d.className = "msg-content"; d.innerHTML = formatBody(t); out.appendChild(d); }',
    'document.getElementById("result").textContent = [...out.querySelectorAll("a.msg-link")].map(a => a.outerHTML).join("\\n");',
    '<\/script>',
  ].join('\n');
  const pagePath = path.join(dir, 'harness.html');
  fs.writeFileSync(pagePath, page, 'utf8');

  let dom = '';
  try {
    dom = execFileSync(chrome, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
      '--user-data-dir=' + path.join(dir, 'profile'),
      '--virtual-time-budget=3000', '--dump-dom', 'file:///' + pagePath.replace(/\\/g, '/'),
    ], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
  } finally {
    /* Aufräumen nach dem Lauf, aber DOM-Ausgabe behalten. */
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}

  const anchors = (/(?<=<pre id="result">)[\s\S]*?(?=<\/pre>)/.exec(dom) || [''])[0]
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .match(/<a [^>]*>/g) || [];
  /* 3 Links: https-URL, www-URL, URL-Teil des XSS-Samples — Code-Span bekommt keinen. */
  assert.strictEqual(anchors.length, 3, 'erwartet 3 Links, DOM: ' + dom.slice(0, 1200));
  for (const a of anchors) {
    assert.match(a, /target="_blank"/);
    assert.match(a, /rel="noopener noreferrer"/);
    assert.match(a, /href="https?:\/\//);
    assert.ok(!/&quot;/.test(a), 'Anführungszeichen im href — Attribut-Ausbruch: ' + a);
  }
  assert.match(dom, /<code>https:\/\/example\.org\/nur-code<\/code>/);
});
