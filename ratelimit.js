'use strict';
/**
 * Kleiner In-Memory-Rate-Limiter (keine Abhängigkeit).
 *
 * Zweck: Brute-Force auf Login/Registrierung bremsen und grobes Flooding
 * einzelner Adressen abfangen. Zustand liegt im Speicher — nach einem Neustart
 * beginnt das Fenster neu (bewusst: kein Schreibverkehr, keine Datei).
 */

/**
 * @param {object} opts
 * @param {number} opts.windowMs  Länge des Zeitfensters
 * @param {number} opts.max       erlaubte Treffer je Schlüssel und Fenster
 * @param {(req:any)=>string} opts.key  Schlüsselbildung (z. B. IP + E-Mail)
 * @param {string} [opts.meldung]
 * @returns {(req:any,res:any,next:any)=>void}
 */
function createRateLimiter(opts) {
  const windowMs = Math.max(1000, Number(opts.windowMs) || 60000);
  const max = Math.max(1, Number(opts.max) || 60);
  const keyFn = opts.key || ((req) => req.ip || 'unbekannt');
  const meldung = opts.meldung || 'Zu viele Anfragen — bitte kurz warten.';
  const MAX_EINTRAEGE = 5000;
  const treffer = new Map();   /* key -> number[] (Zeitstempel im Fenster) */

  function jetzt() { return Date.now(); }

  function aufraeumen(grenze) {
    for (const [k, zeiten] of treffer) {
      const gueltig = zeiten.filter((t) => t > grenze);
      if (gueltig.length) treffer.set(k, gueltig);
      else treffer.delete(k);
    }
  }

  return function limiter(req, res, next) {
    const jetztMs = jetzt();
    const grenze = jetztMs - windowMs;
    const key = String(keyFn(req) || 'unbekannt').slice(0, 200);

    let zeiten = treffer.get(key);
    if (!zeiten) { zeiten = []; treffer.set(key, zeiten); }
    else {
      /* abgelaufene Zeitstempel dieses Schlüssels verwerfen */
      while (zeiten.length && zeiten[0] <= grenze) zeiten.shift();
    }
    if (treffer.size > MAX_EINTRAEGE) aufraeumen(grenze);

    if (zeiten.length >= max) {
      const wartenS = Math.max(1, Math.ceil((zeiten[0] + windowMs - jetztMs) / 1000));
      res.setHeader('Retry-After', String(wartenS));
      return res.status(429).json({ error: meldung, retry_after: wartenS });
    }
    zeiten.push(jetztMs);
    next();
  };
}

/** Client-Adresse - hinter einem Tunnel/Proxy steht sie in CF-Connecting-IP
 *  (vom Proxy gesetzt, nicht vom Client fälschbar) oder X-Forwarded-For. */
function clientIp(req, trustProxy = false) {
  if (!req || !req.socket) return 'unbekannt';
  if (trustProxy) {
    const echt = String(req.headers['cf-connecting-ip'] || '').trim();
    if (echt) return echt;
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff;
  }
  return req.socket.remoteAddress || 'unbekannt';
}

/** Einfacher Limiter für WebSocket-Nachrichten (Zähler je Socket). */
function wsLimiter({ windowMs = 10000, max = 60 } = {}) {
  return function erlaubt(ws) {
    const jetztMs = Date.now();
    if (!ws._rl) ws._rl = { start: jetztMs, n: 0 };
    if (jetztMs - ws._rl.start > windowMs) { ws._rl.start = jetztMs; ws._rl.n = 0; }
    ws._rl.n++;
    return ws._rl.n <= max;
  };
}

module.exports = { createRateLimiter, clientIp, wsLimiter };
