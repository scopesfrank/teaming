/* Hintergrund-Segmentierung im Web Worker.
 *
 * Zweck: Das MediaPipe-Modell (der teuerste Teil des Hintergrundfilters) läuft hier
 * statt im Hauptthread. Auf Handys bleibt die Bedienung dadurch flüssig und der Ton
 * stabil — der Hauptthread macht nur noch das Zusammensetzen der Bilder.
 *
 * Protokoll
 *   rein : { type:'init', url, model }
 *          { type:'frame', bitmap, ts }        (ImageBitmap wird übertragen)
 *   raus : { type:'ready' }
 *          { type:'mask', w, h, kind:'f32'|'u8', buf, ts }
 *          { type:'error', message }
 */
'use strict';

let seg = null;

self.onmessage = async (ev) => {
  const m = ev.data || {};
  if (m.type === 'init') return init(m);
  if (m.type === 'frame') return frame(m);
};

/* Das tasks-vision-Bundle lädt seinen WASM-Loader im Worker über importScripts();
 * in einem Modul-Worker ist das gesperrt ("Module scripts don't support
 * importScripts()"). Deshalb die Loader-Skripte vorab holen und importScripts
 * selbst nachbilden — synchron aus dem Cache. */
const IMPORT_CACHE = new Map();
async function schimImportScripts(wasmBasis) {
  const basis = wasmBasis.replace(/\/$/, '');
  for (const n of ['vision_wasm_internal.js', 'vision_wasm_nosimd_internal.js']) {
    try {
      const r = await fetch(basis + '/' + n);
      if (r.ok) IMPORT_CACHE.set(basis + '/' + n, await r.text());
    } catch (e) { /* egal — init scheitert sonst sichtbar */ }
  }
  self.importScripts = function (...urls) {
    for (const u of urls) {
      const s = String(u);
      let txt = IMPORT_CACHE.get(s);
      if (!txt) {
        const name = s.split('/').pop();
        for (const [k, v] of IMPORT_CACHE) if (k.endsWith('/' + name)) { txt = v; break; }
      }
      if (!txt) throw new Error('importScripts nicht verfügbar: ' + s);
      (0, eval)(txt);   /* indirektes eval → globaler Worker-Scope */
    }
  };
}

async function init(m) {
  try {
    const wasmBasis = m.url + '/wasm';
    await schimImportScripts(wasmBasis);
    const mod = await import(m.url);
    const fileset = await mod.FilesetResolver.forVisionTasks(wasmBasis);
    const opts = (delegate) => ({
      baseOptions: { modelAssetPath: m.model, delegate },
      runningMode: 'VIDEO',
      outputCategoryMask: false,
      outputConfidenceMasks: true,
    });
    try {
      seg = await mod.ImageSegmenter.createFromOptions(fileset, opts('GPU'));
    } catch (e) {
      seg = await mod.ImageSegmenter.createFromOptions(fileset, opts('CPU'));
    }
    self.postMessage({ type: 'ready' });
  } catch (err) {
    letzterFehler = String((err && err.message) || err);
    self.postMessage({ type: 'error', message: letzterFehler });
  }
}

function frame(m) {
  const bmp = m.bitmap;
  if (!seg || !bmp) {
    if (bmp && bmp.close) bmp.close();
    return;
  }
  let res = null;
  try {
    /* VIDEO-Modus: segmentForVideo(frame, timestamp). segment() gilt nur für Einzelbilder. */
    const ts = m.ts || performance.now();
    res = seg.segmentForVideo ? seg.segmentForVideo(bmp, ts) : seg.segment(bmp, ts);
    const masks = res && res.confidenceMasks;
    if (!masks || !masks[0]) throw new Error('keine Maske');
    const mm = masks[0];
    const istFloat = typeof mm.getAsFloat32Array === 'function';
    const roh = istFloat ? mm.getAsFloat32Array() : mm.getAsUint8Array();
    /* Kopie: der Puffer des Modells wird beim nächsten Aufruf wiederverwendet. */
    const kopie = istFloat ? Float32Array.from(roh) : Uint8Array.from(roh);
    self.postMessage(
      { type: 'mask', w: mm.width, h: mm.height, kind: istFloat ? 'f32' : 'u8', buf: kopie.buffer },
      [kopie.buffer]
    );
  } catch (err) {
    self.postMessage({ type: 'error', message: String((err && err.message) || err) });
  } finally {
    try { if (res && res.close) res.close(); } catch (e) { /* ignore */ }
    try { if (bmp.close) bmp.close(); } catch (e) { /* ignore */ }
  }
}
