'use strict';
/**
 * Teaming — neue Oberflächen-Funktionen (headless Chrome, echter Server).
 *
 * Prüft die sichtbaren Änderungen an der echten App:
 *  - TopBar: keine sichtbaren Beschriftungen mehr, Bezeichnung als Tooltip
 *  - Sammelknopf Mikrofon+Kamera: nur rot, wenn wirklich beide aus sind
 *  - Bühne (Bildschirm teilen): eigenes Fenster, Maximieren/Normalgröße, Zieh-Griff
 *  - Gemuteter Teilnehmer bekommt einen roten Rahmen (Klasse .muted)
 *  - Medien im Chat: Bild sichtbar + „Speichern", andere Dateien als Karte
 *  - Kontextmenü in der Raumleiste: Löschen nur für den Administrator
 *  - Anwesenheit: Sprechen/Kamerabewegung hält den Status auf „aktiv"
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
  srv = createServer({ dbPath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-ui-')), 't.db'), jwtSecret: 'test', supervisor: null });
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
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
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

test('TopBar: Bezeichnungen stehen im Tooltip, nicht als Text', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const ids = ['mic-btn', 'cam-btn', 'mirror-btn', 'screen-btn', 'leave-call-btn', 'supervisor-btn'];
    return ids.map((id) => {
      const b = document.getElementById(id);
      return { id, hatTitel: !!(b && b.title), label: b ? !!b.querySelector('.lbl') : true, text: b ? b.textContent.trim() : '' };
    });
  })()`);
  for (const b of r) {
    assert.ok(b.hatTitel, b.id + ' ohne Tooltip');
    assert.ok(!b.label, b.id + ' hat noch ein Beschriftungs-Element (.lbl)');
  }
});

test('Sammelknopf: rot nur, wenn Mikrofon UND Kamera aus sind, sonst hellorange', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const b = document.getElementById('av-btn');
    const mess = () => ({ on: b.classList.contains('on'), off: b.classList.contains('off'), teil: b.classList.contains('teil'), farbe: getComputedStyle(b).backgroundColor });
    const alt = { m: state.call.micOn, c: state.call.camOn };
    const out = {};
    state.call.micOn = true; state.call.camOn = true; avStandAnpassen(); out.beideAn = mess();
    state.call.micOn = true; state.call.camOn = false; avStandAnpassen(); out.nurMikro = mess();
    state.call.micOn = false; state.call.camOn = true; avStandAnpassen(); out.nurKamera = mess();
    state.call.micOn = false; state.call.camOn = false; avStandAnpassen(); out.beideAus = mess();
    state.call.micOn = alt.m; state.call.camOn = alt.c; avStandAnpassen();
    return out;
  })()`);
  assert.deepStrictEqual([r.beideAn.on, r.beideAn.off, r.beideAn.teil], [true, false, false]);
  assert.deepStrictEqual([r.beideAus.on, r.beideAus.off, r.beideAus.teil], [false, true, false]);
  assert.deepStrictEqual([r.nurMikro.on, r.nurMikro.off, r.nurMikro.teil], [false, false, true], 'genau ein Gerät aus -> Zwischenzustand');
  assert.deepStrictEqual([r.nurKamera.on, r.nurKamera.off, r.nurKamera.teil], [false, false, true], 'genau ein Gerät aus -> Zwischenzustand');
  /* Frank-Vorgabe: Zwischenzustand ist hellorange (nicht neutral-grau). */
  assert.strictEqual(r.nurMikro.farbe, 'rgb(255, 241, 224)', 'Zwischenzustand nicht hellorange: ' + r.nurMikro.farbe);
  assert.strictEqual(r.nurKamera.farbe, 'rgb(255, 241, 224)', 'Zwischenzustand nicht hellorange: ' + r.nurKamera.farbe);
});

test('Bühne: Kacheln als Leiste oben, kein Kopfband, Maximieren-Knopf auf dem Bild', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const stage = document.getElementById('share-stage');
    const panel = document.querySelector('.layout > .call-panel');
    const alt = state.call.screenStream;
    state.call.screenStream = new MediaStream();
    updateBuehne();
    const sichtbar = !stage.classList.contains('hidden');
    const griff = !!document.getElementById('share-resize');
    /* Kein Kopfband mehr im Fenster (kostete Höhe) — Beschriftung steht oben. */
    const keinKopf = !document.getElementById('share-stage-title') && !stage.querySelector('.share-stage-head');
    const teilt = panel.classList.contains('teilt');
    const gridEl = document.getElementById('video-grid');
    /* Werte SOFORT ablesen — getComputedStyle ist live und die Teilen-Ansicht
     * wird am Testende wieder abgeschaltet. */
    const gcs = getComputedStyle(gridEl);
    const gridDisplay = gcs.display, gridRichtung = gcs.flexDirection, gridScroll = gcs.overflowX;
    const knopf = getComputedStyle(document.getElementById('share-max-btn'));
    const knopfPosition = knopf.position, knopfDeckkraft = Number(knopf.opacity);
    const knopfImBild = knopfPosition === 'absolute' && knopfDeckkraft >= 0.9 &&
      stage.querySelector('.share-stage-body #share-max-btn') === document.getElementById('share-max-btn');
    const vorher = stage.classList.contains('maximized');
    /* Per Zieh-Griff gesetzte Höhe darf beim Maximieren nicht stören. */
    stage.style.height = '420px';
    buehneMaxUmschalten();
    const nachher = stage.classList.contains('maximized');
    const hoeheMax = stage.style.height;
    const titelMax = document.getElementById('share-max-btn').title;
    buehneMaxUmschalten();
    const zurueck = stage.classList.contains('maximized');
    const hoeheZurueck = stage.style.height;
    stage.style.height = '';
    state.call.screenStream = alt; updateBuehne();
    return { sichtbar, griff, keinKopf, teilt, gridDisplay, gridRichtung, gridScroll,
             vorher, nachher, zurueck, titelMax, knopfImBild, knopfPosition, knopfDeckkraft, hoeheMax, hoeheZurueck,
             versteckt: stage.classList.contains('hidden'), teiltAus: panel.classList.contains('teilt') };
  })()`);
  assert.ok(r.sichtbar, 'Bühne beim Teilen nicht sichtbar');
  assert.ok(r.griff, 'kein Zieh-Griff an der Bühne');
  assert.ok(r.keinKopf, 'die Bühne hat noch ein Kopfband mit Beschriftung');
  assert.ok(r.teilt, 'Panel wurde nicht auf die Teilen-Ansicht umgestellt');
  assert.strictEqual(r.gridDisplay, 'flex', 'Kacheln stehen nicht als Leiste: ' + r.gridDisplay);
  assert.strictEqual(r.gridRichtung, 'row', 'Kachelleiste läuft nicht waagerecht');
  assert.strictEqual(r.gridScroll, 'auto', 'Kachelleiste ist nicht waagerecht scrollbar');
  assert.ok(r.knopfImBild, 'Maximieren-Knopf liegt nicht sichtbar auf dem Bild');
  assert.strictEqual(r.vorher, false);
  assert.strictEqual(r.nachher, true, 'Maximieren setzt die Klasse nicht');
  assert.match(r.titelMax, /Normalgröße/);
  assert.strictEqual(r.zurueck, false, 'Normalgröße setzt die Klasse nicht zurück');
  assert.strictEqual(r.hoeheMax, '', 'gesetzte Höhe überstimmt die Vollbild-Ansicht');
  assert.strictEqual(r.hoeheZurueck, '420px', 'Höhe wird nach dem Maximieren nicht wiederhergestellt');
  assert.ok(r.versteckt, 'Bühne bleibt ohne Freigabe sichtbar');
  assert.ok(!r.teiltAus, 'Teilen-Ansicht bleibt nach dem Beenden aktiv');
});

test('Doppelklick auf eine Kachel maximiert sie (erneut: zurück)', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    document.getElementById('video-grid').innerHTML = '';
    const altMe = state.me;
    state.me = { id: 1, name: 'Ich' };
    createTile('88', 'Kachel');
    const tile = document.getElementById('tile-88');
    const ev = new MouseEvent('dblclick', { bubbles: true, cancelable: true });
    tile.dispatchEvent(ev);
    const an = tile.classList.contains('tile-max');
    const pos = getComputedStyle(tile).position;
    tile.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    const zurueck = tile.classList.contains('tile-max');
    state.me = altMe;
    return { an, pos, zurueck, titel: tile.title };
  })()`);
  assert.ok(r.an, 'Doppelklick maximiert die Kachel nicht');
  assert.strictEqual(r.pos, 'fixed');
  assert.strictEqual(r.zurueck, false, 'zweiter Doppelklick stellt nicht zurück');
  assert.match(r.titel, /Doppelklick/);
});

test('Vollbild: Kachel des Teilenden sichtbar und frei verschiebbar', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const pip = document.getElementById('share-pip');
    const alt = state.call.screenStream, altLs = state.call.localStream;
    state.call.localStream = new MediaStream();
    state.call.screenStream = new MediaStream();
    updateBuehne();
    const imNormal = pip.classList.contains('hidden');
    buehneMaxUmschalten();                       /* -> Vollbild */
    const an = !pip.classList.contains('hidden');
    const pos = getComputedStyle(pip).position;
    const quelle = !!pip.querySelector('video');
    const vorher = pip.style.left + '|' + pip.style.top;
    const p = (t, x, y) => pip.dispatchEvent(new PointerEvent(t, { clientX: x, clientY: y, pointerId: 1, bubbles: true, cancelable: true }));
    p('pointerdown', 100, 100);
    p('pointermove', 160, 140);
    const links = pip.style.left, oben = pip.style.top;
    p('pointerup', 160, 140);
    buehneMaxUmschalten();                       /* -> Normalgröße */
    const zurueck = pip.classList.contains('hidden');
    state.call.screenStream = alt; state.call.localStream = altLs;
    updateBuehne();
    return { imNormal, an, pos, quelle, vorher, links, oben, zurueck };
  })()`);
  assert.ok(r.imNormal, 'Kachel ist schon ohne Vollbild eingeblendet');
  assert.ok(r.an, 'Kachel des Teilenden fehlt im Vollbild');
  assert.strictEqual(r.pos, 'absolute');
  assert.ok(r.quelle, 'Kachel ohne Videoelement');
  assert.strictEqual(r.vorher, '|', 'Kachel sollte zunächst ohne eigene Position sitzen');
  assert.ok(/px$/.test(String(r.links)) && parseFloat(r.links) > 12, 'Ziehen hat die linke Position nicht gesetzt: ' + r.links);
  assert.ok(/px$/.test(String(r.oben)) && parseFloat(r.oben) > 12, 'Ziehen hat die obere Position nicht gesetzt: ' + r.oben);
  assert.ok(parseFloat(r.links) > 12, 'Kachel wurde nicht nach rechts verschoben: ' + r.links);
  assert.ok(r.zurueck, 'Kachel bleibt nach dem Verlassen des Vollbilds stehen');
});

test('Gemuteter Teilnehmer: roter Rahmen (.muted) an der Kamerakachel', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    document.getElementById('video-grid').innerHTML = '';
    const altMe = state.me;
    state.me = { id: 1, name: 'Ich' };
    createTile('77', 'Gemutet');
    const tile = document.getElementById('tile-77');
    handleWs({ type: 'mic-state', room_id: 1, user: { id: 77, name: 'Gemutet' }, on: false });
    const aus = tile.classList.contains('muted');
    const farbeAus = getComputedStyle(tile).boxShadow;
    handleWs({ type: 'mic-state', room_id: 1, user: { id: 77, name: 'Gemutet' }, on: true });
    const nachAn = tile.classList.contains('muted');
    state.me = altMe;
    return { aus, farbeAus, nachAn };
  })()`);
  assert.ok(r.aus, 'kein .muted bei gemutetem Teilnehmer');
  assert.match(r.farbeAus, /220, 38, 38|239, 68, 68/, 'kein roter Rahmen: ' + r.farbeAus);
  assert.strictEqual(r.nachAn, false, '.muted bleibt nach dem Entstummen');
});

test('Medien im Chat: Bild sichtbar + Speichern, andere Dateien als Karte', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const box = document.getElementById('messages');
    box.innerHTML = '';
    renderMessage({ id: 1, user_id: 2, user_name: 'Anna', created_at: new Date().toISOString(), body: '',
                    media: { id: 5, name: 'foto.png', mime: 'image/png', size: 2048 }, reactions: [] }, false);
    renderMessage({ id: 2, user_id: 2, user_name: 'Anna', created_at: new Date().toISOString(), body: 'Anbei',
                    media: { id: 6, name: 'bericht.pdf', mime: 'application/pdf', size: 1048576 }, reactions: [] }, false);
    const bild = box.querySelector('.msg-media-img');
    const speichern = [...box.querySelectorAll('.msg-media-save')];
    return {
      bildSrc: bild ? bild.getAttribute('src') : null,
      speichern: speichern.map((a) => a.getAttribute('href')),
      downloads: speichern.map((a) => a.getAttribute('download')),
      bildOhneImg: box.querySelectorAll('.msg[data-id="2"] .msg-media-img').length,
      text: [...box.querySelectorAll('.msg-media-name')].map((s) => s.textContent),
    };
  })()`);
  assert.strictEqual(r.bildSrc, '/api/media/5');
  assert.deepStrictEqual(r.speichern, ['/api/media/5', '/api/media/6']);
  assert.deepStrictEqual(r.downloads, ['foto.png', 'bericht.pdf']);
  assert.strictEqual(r.bildOhneImg, 0, 'Nicht-Bild wurde als Bild gerendert');
  assert.ok(r.text[1].includes('bericht.pdf'), 'Dateiname fehlt: ' + r.text[1]);
});

test('Kontextmenü in der Raumleiste: Löschen nur für den Administrator', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const ev = { clientX: 40, clientY: 40, preventDefault() {} };
    const out = {};
    zeigeRaumMenue(ev, { id: 5, name: 'Mein Raum', my_role: 'admin', is_open: 0 });
    out.admin = document.getElementById('raum-menu').textContent.trim();
    schliesseRaumMenue();
    zeigeRaumMenue(ev, { id: 6, name: 'Fremd', my_role: 'member', is_open: 0 });
    out.mitglied = document.getElementById('raum-menu').textContent.trim();
    schliesseRaumMenue();
    zeigeRaumMenue(ev, { id: 1, name: 'Allgemein', my_role: null, is_open: 1 });
    out.standard = document.getElementById('raum-menu').textContent.trim();
    schliesseRaumMenue();
    out.geschlossen = !document.getElementById('raum-menu');
    return out;
  })()`);
  assert.match(r.admin, /Raum löschen/);
  assert.ok(!/löschen/i.test(r.mitglied) || /nur durch den Administrator/i.test(r.mitglied), 'Mitglied sieht Löschen: ' + r.mitglied);
  assert.match(r.standard, /nicht löschbar/);
  assert.ok(r.geschlossen, 'Menü wurde nicht geschlossen');
});

test('Raumliste + Dashboard: Zahnrad für Verwalter, Löschen für den Administrator', { skip: !CHROME }, async () => {
  const r = await evaluate(`(async () => {
    const altApi = api, altRooms = state.rooms, altSup = state.supervisor;
    const arrange = [
      { id: 11, name: 'Kurs A', my_role: 'admin', is_open: 0, member_count: 1 },
      { id: 12, name: 'Fremd', my_role: 'member', is_open: 0, member_count: 1 },
      { id: 1, name: 'Allgemein', my_role: null, is_open: 1, member_count: 3 },
    ];
    state.supervisor = false;
    api = async () => ({ rooms: arrange, supervisor: false });   /* nur für diesen Test */
    await loadRooms();
    const li = (id) => document.querySelector('#room-list li[data-id="' + id + '"]');
    const gsvg = li(11) && li(11).querySelector('.room-gear svg');
    const liste = {
      adminGear: !!gsvg,
      fremdGear: !!(li(12) && li(12).querySelector('.room-gear')),
      gearTitel: (li(11) && li(11).querySelector('.room-gear') || {}).title || '',
      /* Piktogramm im Logofarben-Verlauf statt Emoji */
      gearStroke: gsvg ? gsvg.getAttribute('stroke') : '',
      gearText: (li(11) && li(11).querySelector('.room-gear') || {}).textContent || '',
    };
    state.rooms = arrange;
    renderDashboard();
    const karten = [...document.querySelectorAll('#dash-raeume .dash-raum')];
    const dsvg = karten[0] && karten[0].querySelector('.dash-aktionen button[title="Raum löschen"] svg');
    const dgear = karten[0] && karten[0].querySelector('.dash-aktionen button[title="Raumeinstellungen"] svg');
    const jeKarte = karten.map((k) => ({
      gear: !!k.querySelector('.dash-aktionen button[title="Raumeinstellungen"] svg'),
      del: !!k.querySelector('.dash-aktionen button[title="Raum löschen"] svg'),
    }));
    const verlauf = !!document.getElementById('teaming-icon-grad');
    api = altApi; state.rooms = altRooms; state.supervisor = altSup;
    return { liste, jeKarte, verlauf,
             delStroke: dsvg ? dsvg.getAttribute('stroke') : '',
             delFill: dsvg ? dsvg.getAttribute('fill') : '',
             dashGearStroke: dgear ? dgear.getAttribute('stroke') : '' };
  })()`);
  assert.ok(r.liste.adminGear, 'Zahnrad fehlt am eigenen Raum in der Raumleiste');
  assert.ok(!r.liste.fremdGear, 'Zahnrad erscheint auch bei fremden Räumen');
  assert.match(r.liste.gearTitel, /Raumeinstellungen/);
  /* Frank-Vorgabe: Piktogramm in den Logofarben, kein Emoji. */
  assert.ok(r.verlauf, 'Farbverlaufs-Definition (teaming-icon-grad) fehlt');
  assert.match(r.liste.gearStroke || '', /teaming-icon-grad/, 'Zahnrad nutzt nicht den Logofarben-Verlauf');
  assert.strictEqual(r.liste.gearText.trim(), '', 'Zahnrad enthält noch Text/Emoji');
  assert.match(r.dashGearStroke || '', /teaming-icon-grad/, 'Dashboard-Zahnrad ohne Logofarben-Verlauf');
  assert.match(r.delStroke || '', /teaming-icon-grad/, 'Mülleimer ohne Logofarben-Verlauf');
  assert.strictEqual(r.delFill, 'none');
  assert.deepStrictEqual(r.jeKarte[0], { gear: true, del: true }, 'Admin-Karte: ' + JSON.stringify(r.jeKarte[0]));
  assert.deepStrictEqual(r.jeKarte[1], { gear: false, del: false }, 'fremde Karte: ' + JSON.stringify(r.jeKarte[1]));
  assert.deepStrictEqual(r.jeKarte[2], { gear: false, del: false }, 'Standardraum: ' + JSON.stringify(r.jeKarte[2]));
});

test('Hintergrund einfarbig: kleine Option für leichten Verlauf', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const alt = { mode: BG.mode, color: BG.color, verlauf: BG.verlauf, gl: BG.glAktiv, bgStatic: BG.bgStatic };
    const label = document.getElementById('bg-grad-label');
    const cb = document.getElementById('bg-grad');
    const vorhanden = !!(label && cb) && cb.type === 'checkbox';
    const text = label ? label.textContent.trim() : '';
    BG.glAktiv = false; BG.mode = 'color'; BG.color = '#808080';
    const c = document.createElement('canvas'); c.width = 16; c.height = 16;
    BG.bgStatic = c;
    setzeVerlauf(false); renderStaticBg();
    const flach = c.getContext('2d').getImageData(0, 0, 1, 1).data;
    setzeVerlauf(true); renderStaticBg();
    const ctx = c.getContext('2d');
    const links = ctx.getImageData(0, 0, 1, 1).data;
    const rechts = ctx.getImageData(15, 15, 1, 1).data;
    const gespeichert = localStorage.getItem('teaming.bggrad');
    const f = bgVerlaufsFarben();
    BG.mode = alt.mode; BG.color = alt.color; BG.glAktiv = alt.gl; BG.bgStatic = alt.bgStatic;
    BG.verlauf = alt.verlauf;
    if (cb) cb.checked = !!alt.verlauf;
    return { vorhanden, text, flach: [flach[0], flach[1], flach[2]],
             links: [links[0], links[1], links[2]], rechts: [rechts[0], rechts[1], rechts[2]],
             gespeichert, hell: f.hell, dunkel: f.dunkel };
  })()`);
  assert.ok(r.vorhanden, 'kleine Option „Verlauf" fehlt (Checkbox)');
  assert.match(r.text, /Verlauf/);
  assert.deepStrictEqual(r.flach, [128, 128, 128], 'flache Füllung stimmt nicht: ' + JSON.stringify(r.flach));
  assert.ok(r.links[0] > r.rechts[0] + 40, 'kein Verlauf hell→dunkel: ' + JSON.stringify(r));
  assert.strictEqual(r.gespeichert, '1', 'Einstellung wird nicht gemerkt');
  assert.strictEqual(r.hell, '#acacac', 'helle Verlaufsfarbe falsch: ' + r.hell);
  assert.strictEqual(r.dunkel, '#575757', 'dunkle Verlaufsfarbe falsch: ' + r.dunkel);
});

test('Schriftgröße für die ganze Oberfläche: „Aa" neben dem Logo, Prozentanzeige, gemerkt', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const btn = document.getElementById('font-btn');
    const pop = document.getElementById('font-pop');
    const alt = localStorage.getItem('teaming.ui.font');
    /* Der Knopf sitzt oben links direkt neben dem Logo. */
    const zone = btn && btn.closest('.brand-zone');
    const imTopbar = !!(zone && zone.querySelector('#brand-home'));
    const vorhanden = !!btn && !!pop;
    btn.click();
    const offen = !pop.classList.contains('hidden');
    const expanded = btn.getAttribute('aria-expanded');
    const klein = pop.querySelector('button[data-schritt="-1"]');
    const gross = pop.querySelector('button[data-schritt="1"]');
    setzeUiSchrift(16);
    const davor = getComputedStyle(document.documentElement).fontSize;
    gross.click(); gross.click();
    const groesser = uiSchrift();
    const wertText = document.getElementById('font-wert').textContent;
    for (let i = 0; i < 30; i++) gross.click();
    const max = uiSchrift();
    for (let i = 0; i < 40; i++) klein.click();
    const min = uiSchrift();
    const wurzel = getComputedStyle(document.documentElement).fontSize;
    const gemerkt = localStorage.getItem('teaming.ui.font');
    /* Ganze Oberfläche: mehrere Beschriftungen außerhalb des Chats wachsen mit. */
    const messen = () => ({
      inhalt: parseFloat(getComputedStyle(document.querySelector('.brand .app-name') || document.body).fontSize),
      titel: parseFloat(getComputedStyle(document.getElementById('room-title')).fontSize),
      chat: parseFloat(getComputedStyle(document.getElementById('chat-input')).fontSize),
    });
    setzeUiSchrift(16); const m16 = messen();
    setzeUiSchrift(22); const m22 = messen();
    const aria = btn.getAttribute('aria-label');
    setzeUiSchrift(alt ? Number(alt) : 16);
    if (alt === null) { try { localStorage.removeItem('teaming.ui.font'); } catch (e) { /* ignore */ } }
    return { vorhanden, imTopbar, offen, expanded, davor, groesser, wertText, max, min, wurzel, gemerkt, m16, m22, aria };
  })()`);
  assert.ok(r.vorhanden, 'Aa-Knopf oder Bedienfeld fehlt');
  assert.ok(r.imTopbar, 'Aa-Knopf sitzt nicht neben dem Teaming-Logo');
  assert.ok(r.offen, 'Bedienfeld öffnet sich nicht');
  assert.strictEqual(r.expanded, 'true', 'aria-expanded wird nicht gesetzt');
  assert.strictEqual(r.davor, '16px', 'Wurzelgröße startet nicht bei 16px');
  assert.strictEqual(r.groesser, 18, 'A+ erhöht nicht um ein Pixel: ' + r.groesser);
  assert.match(r.wertText, /113 %/, 'Anzeige ist nicht in Prozent: ' + r.wertText);
  assert.ok(!/px/.test(r.wertText), 'Anzeige verrät weiterhin Pixelwerte');
  assert.strictEqual(r.max, 24, 'Obergrenze nicht 24');
  assert.strictEqual(r.min, 12, 'Untergrenze nicht 12');
  assert.strictEqual(r.wurzel, '12px');
  assert.strictEqual(r.gemerkt, '12', 'Einstellung wird nicht gemerkt');
  assert.match(r.aria, /Prozent/, 'keine Screenreader-Ansage am Knopf');
  for (const k of ['inhalt', 'titel', 'chat']) {
    assert.ok(r.m22[k] > r.m16[k] + 0.5, 'Schrift außerhalb des Chats wächst nicht: ' + k + ' (' + r.m16[k] + ' → ' + r.m22[k] + ')');
  }
});

test('Chat: eigene Nachricht bearbeiten und löschen', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const box = document.getElementById('messages');
    box.innerHTML = '';
    const altMe = state.me;
    state.me = { id: 5, name: 'Ich' };
    renderMessage({ id: 31, user_id: 5, user_name: 'Ich', created_at: new Date().toISOString(), body: 'Alt', reactions: [] }, false);
    renderMessage({ id: 32, user_id: 9, user_name: 'Fremd', created_at: new Date().toISOString(), body: 'Fremd', reactions: [] }, false);
    const eigene = box.querySelector('.msg[data-id="31"]');
    const fremde = box.querySelector('.msg[data-id="32"]');
    const titel = (m) => [...m.querySelectorAll('.msg-actions .act')].map((b) => b.title);
    const eigeneTitel = titel(eigene), fremdeTitel = titel(fremde);
    eigene.querySelector('.msg-actions .act[title="Nachricht bearbeiten"]').click();
    const hatEingabe = !!eigene.querySelector('.msg-edit');
    eigene.querySelector('.msg-edit-knoepfe .btn.ghost').click();   /* Abbrechen */
    const nachAbbrechen = eigene.querySelector('.msg-content').textContent;
    setzeNachricht(31, 'Neu **fett**', '2026-11-17 12:00:00');
    const nachEdit = eigene.querySelector('.msg-content').innerHTML;
    const meta = eigene.querySelector('.msg-meta').textContent;
    entferneNachricht(31);
    const weg = !box.querySelector('.msg[data-id="31"]');
    state.me = altMe;
    return { eigeneTitel, fremdeTitel, hatEingabe, nachAbbrechen, nachEdit, meta, weg };
  })()`);
  assert.ok(r.eigeneTitel.includes('Nachricht bearbeiten'), 'Bearbeiten-Knopf fehlt: ' + JSON.stringify(r.eigeneTitel));
  assert.ok(r.eigeneTitel.includes('Nachricht löschen'), 'Löschen-Knopf fehlt');
  assert.ok(!r.fremdeTitel.includes('Nachricht bearbeiten'), 'fremde Nachricht bietet Bearbeiten an');
  assert.ok(!r.fremdeTitel.includes('Nachricht löschen'), 'fremde Nachricht bietet Löschen an');
  assert.ok(r.hatEingabe, 'Editor öffnet nicht');
  assert.strictEqual(r.nachAbbrechen, 'Alt', 'Abbrechen stellt den Text nicht wieder her');
  assert.match(r.nachEdit, /<strong>fett<\/strong>/, 'geänderter Text wird nicht formatiert dargestellt');
  assert.match(r.meta, /bearbeitet/, 'Bearbeitet-Hinweis fehlt');
  assert.ok(r.weg, 'Nachricht wurde nicht entfernt');
});

test('PDF-Anhang: Vorschau-Element für die erste Seite, keine bei Bildern', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const box = document.getElementById('messages');
    box.innerHTML = '';
    /* Rendern hier nicht auslösen — nur den Aufbau prüfen. */
    const alt = pdfVorschau;
    let aufgerufen = 0;
    pdfVorschau = async () => { aufgerufen++; };
    renderMessage({ id: 21, user_id: 2, user_name: 'Anna', created_at: new Date().toISOString(), body: '',
                    media: { id: 71, name: 'skript.pdf', mime: 'application/pdf', size: 52428 }, reactions: [] }, false);
    renderMessage({ id: 22, user_id: 2, user_name: 'Anna', created_at: new Date().toISOString(), body: '',
                    media: { id: 72, name: 'foto.png', mime: 'image/png', size: 2048 }, reactions: [] }, false);
    renderMessage({ id: 23, user_id: 2, user_name: 'Anna', created_at: new Date().toISOString(), body: '',
                    media: { id: 73, name: 'notizen.txt', mime: 'text/plain', size: 900 }, reactions: [] }, false);
    const pdfZeile = box.querySelector('.msg[data-id="21"]');
    const bildZeile = box.querySelector('.msg[data-id="22"]');
    const txtZeile = box.querySelector('.msg[data-id="23"]');
    const thumb = pdfZeile && pdfZeile.querySelector('.msg-media-thumb');
    const erg = {
      thumb: !!thumb,
      thumbTitel: thumb ? thumb.title : '',
      thumbKlick: thumb ? thumb.getAttribute('class') : '',
      speichern: !!(pdfZeile && pdfZeile.querySelector('.msg-media-save')),
      keinThumbBeimBild: !!(bildZeile && !bildZeile.querySelector('.msg-media-thumb')),
      keinThumbBeiText: !!(txtZeile && !txtZeile.querySelector('.msg-media-thumb')),
      aufgerufen,
    };
    pdfVorschau = alt;
    return erg;
  })()`);
  assert.ok(r.thumb, 'PDF-Anhang ohne Vorschau-Element');
  assert.match(r.thumbTitel, /Erste Seite/, 'Vorschau ohne Hinweis');
  assert.ok(r.speichern, 'PDF ohne „Speichern"');
  assert.ok(r.keinThumbBeimBild, 'Bild bekommt fälschlich eine PDF-Vorschau');
  assert.ok(r.keinThumbBeiText, 'Textdatei bekommt fälschlich eine PDF-Vorschau');
});

test('Filter-Labor: Schalter für die einzelnen Optimierungen', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const box = document.getElementById('lab');
    const alt = JSON.stringify(LAB);
    const vorhanden = !!box;
    box.classList.remove('hidden');
    const felder = [...box.querySelectorAll('[data-lab]')].map((f) => f.dataset.lab);
    const dup = box.querySelector('[data-lab="dupSkip"]');
    dup.checked = false; dup.dispatchEvent(new Event('change'));
    const nachAus = LAB.dupSkip;
    dup.checked = true; dup.dispatchEvent(new Event('change'));
    const nachAn = LAB.dupSkip;
    const gemerkt = JSON.parse(localStorage.getItem('teaming.lab') || '{}').dupSkip;
    document.getElementById('lab-all-off').click();
    const ref = { dup: LAB.dupSkip, up: LAB.maskUpload, interp: LAB.interp };
    document.getElementById('lab-all-on').click();
    const alle = { dup: LAB.dupSkip, up: LAB.maskUpload, interp: LAB.interp };
    const altObj = JSON.parse(alt);
    Object.keys(altObj).forEach((k) => { LAB[k] = altObj[k]; });
    labSpeichern(); box.classList.add('hidden');
    return { vorhanden, felder, nachAus, nachAn, gemerkt, ref, alle, metrics: !!document.getElementById('lab-metrics') };
  })()`);
  assert.ok(r.vorhanden, 'Labor-Fenster fehlt');
  for (const k of ['dupSkip', 'maskUpload', 'segRate', 'interp', 'blurOnly', 'renderer']) {
    assert.ok(r.felder.includes(k), 'Schalter fehlt: ' + k);
  }
  assert.strictEqual(r.nachAus, false, 'Schalter wirkt nicht auf LAB.dupSkip');
  assert.strictEqual(r.nachAn, true);
  assert.strictEqual(r.gemerkt, true, 'Einstellung wird nicht gemerkt');
  assert.deepStrictEqual(r.ref, { dup: false, up: false, interp: false }, '"Alles aus" setzt nicht alle zurück');
  assert.deepStrictEqual(r.alle, { dup: true, up: true, interp: true }, '"Alles an" aktiviert nicht alle');
  assert.ok(r.metrics, 'Messwert-Anzeige fehlt');
});

test('Anwesenheit: Sprechen hält den Status auf aktiv', { skip: !CHROME }, async () => {
  const r = await evaluate(`(() => {
    const alt = { aktiv: state.call.active, cam: state.call.camOn, last: lastActivity };
    state.call.active = true; state.call.camOn = false;
    /* Basis: seit 3 Minuten keine Eingabe -> wäre normalerweise „inaktiv". */
    lastActivity = Date.now() - 3 * 60 * 1000;
    const ruhig = currentStatus();
    VAD.nodes.set('self', { speaking: true });
    const sprechend = currentStatus();
    VAD.nodes.delete('self');
    state.call.active = alt.aktiv; state.call.camOn = alt.cam; lastActivity = alt.last;
    return { sprechend, ruhig };
  })()`);
  assert.strictEqual(r.ruhig, 'idle', 'Basisstatus sollte inaktiv sein, war: ' + r.ruhig);
  assert.strictEqual(r.sprechend, 'active', 'Sprechen zählt nicht als aktiv');
});
