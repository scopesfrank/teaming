'use strict';
/* Teaming — Frontend (vanilla JS). Chat + WebRTC-Mesh-Call + Bildschirmfreigabe.
 *
 * Sicherheit: Alle nutzergenerierten Texte werden vor dem Einsetzen in innerHTML
 * durch escapeHtml() geschickt; formatBody() escaped zuerst und ergänzt danach nur
 * die erlaubten Markdown-Tags (**fett**, *kursiv*, `code`). Kein XSS. */

const STUN = { urls: 'stun:stun.l.google.com:19302' };
/* ICE-Server: STUN reicht im gleichen Netz. Für Verbindungen über verschiedene Netze
 * (Handy im Mobilfunknetz) braucht es einen TURN-Server — er wird, wenn vorhanden,
 * aus /ice.json geladen (siehe README). */
const ICE = { servers: [STUN], geladen: false };
async function ladeIceServer() {
  try {
    const r = await fetch('/ice.json', { cache: 'no-store' });
    if (r.ok) {
      const data = await r.json();
      if (Array.isArray(data.iceServers) && data.iceServers.length) ICE.servers = data.iceServers;
    }
  } catch (e) { /* keine Datei -> nur STUN */ }
  ICE.geladen = true;
}
const EMOJIS = ['😀','😄','😊','😉','😍','🤔','👍','👎','👏','🙌','🎉','🔥','✅','❤️','😂','😎','🤝','📚','💡','❗'];

const state = {
  me: null,
  rooms: [],
  currentRoom: null,
  ws: null,
  call: {
    active: false,
    localStream: null,
    rawStream: null,
    screenStream: null,          /* eigene Bildschirmfreigabe */
    screenRemoteStream: null,    /* geteilter Bildschirm einer Gegenstelle */
    micOn: true,
    camOn: true,
    peers: new Map(),
    remoteInfo: new Map(),
    pendingIce: new Map(),
  },
  replyTo: null,
  chatColors: new Map(),
  presence: new Map(),
  shareUser: null,   /* wer gerade seinen Bildschirm teilt */
  mirror: (typeof localStorage !== 'undefined' ? localStorage.getItem('teaming.mirror') !== '0' : true),
};

const $ = (id) => document.getElementById(id);

/* ---------------- API helper ---------------- */
async function api(method, url, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

/* ---------------- Auth UI ---------------- */
$('tab-login').onclick = () => switchAuth('login');
$('tab-register').onclick = () => switchAuth('register');
function switchAuth(which) {
  const login = which === 'login';
  $('tab-login').classList.toggle('active', login);
  $('tab-register').classList.toggle('active', !login);
  $('login-form').classList.toggle('hidden', !login);
  $('register-form').classList.toggle('hidden', login);
  showAuthError('');
}
function showAuthError(msg) {
  const el = $('auth-error');
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
}

$('login-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const { user } = await api('POST', '/api/login', { email: $('login-email').value, password: $('login-password').value });
    enterApp(user);
  } catch (err) { showAuthError(err.message); }
};

$('register-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const { user } = await api('POST', '/api/register', {
      name: $('reg-name').value, email: $('reg-email').value, password: $('reg-password').value,
    });
    enterApp(user);
  } catch (err) { showAuthError(err.message); }
};

$('logout-btn').onclick = async () => {
  try { await api('POST', '/api/logout'); } catch (e) { /* ignore */ }
  location.reload();
};

function initials(name) {
  return (name || '?').trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
}

/* Ruhige Pastell-Palette: jeder Teilnehmer bekommt eine eigene, stabile Färbung
 * (nur der Avatar-Kreis — der Text bleibt neutral, damit es ruhig wirkt). */
const AVATAR_COLORS = [
  ['#e8f0fe', '#2f5fb3'],
  ['#e7f6ee', '#217a4b'],
  ['#fdf0e3', '#9a5b16'],
  ['#f3ecfb', '#6b4bab'],
  ['#fdecec', '#b03a3a'],
  ['#e6f4f7', '#1f6d7a'],
  ['#f7efdc', '#7c5f10'],
  ['#eef1f6', '#4b5a6e'],
  ['#f0f7e9', '#4c7a25'],
  ['#fceef5', '#a03a72'],
  ['#eaf2f0', '#2f6f5e'],
  ['#f3f0e6', '#6f6440'],
];
function avatarColorFor(key) {
  const s = String(key == null ? '' : key);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}
function tintAvatar(el, key) {
  const pair = avatarColorFor(key);
  el.style.background = pair[0];
  el.style.color = pair[1];
}

/* Im Chat: Farben je Raum der Reihe nach vergeben (stabile Reihenfolge über die
 * Nachrichtenliste) — so sind sie garantiert unterschiedlich, bis die Palette
 * erschöpft ist. Dieselbe Zuordnung nutzt auch die Kachel-Anzeige. */
function chatColorIndex(userKey) {
  if (!state.chatColors.has(userKey)) {
    state.chatColors.set(userKey, state.chatColors.size % AVATAR_COLORS.length);
  }
  return state.chatColors.get(userKey);
}
function tintChatAvatar(el, userKey) {
  const pair = AVATAR_COLORS[chatColorIndex(userKey)];
  el.style.background = pair[0];
  el.style.color = pair[1];
}

/* ---------------- App bootstrap ---------------- */
async function boot() {
  try {
    const { user } = await api('GET', '/api/me');
    enterApp(user);
  } catch (e) { /* nicht angemeldet -> Auth-Ansicht bleibt */ }
}

function enterApp(user) {
  state.me = user;
  /* Supervisor-Kennzeichen kommt schon mit /api/me (Name aus supervisor.json),
   * damit die Verwaltungsknöpfe nicht erst auf /api/rooms warten müssen. */
  if (typeof user.supervisor === 'boolean') state.supervisor = user.supervisor;
  $('auth-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
  /* Kopfzeile (Verwaltung) sofort an das Supervisor-Kennzeichen anpassen —
   * sonst bleibt der Knopf bis zum Öffnen eines Raums verborgen. */
  updateRoomRoleUi();
  $('me-name').textContent = user.name;
  $('me-avatar').textContent = initials(user.name);
  tintAvatar($('me-avatar'), 'u' + user.id);
  connectWs();
  loadRooms();
  preloadSegmenter();
  refreshDevices();
}

/* Segmentierungsmodell vorab laden, damit der Anrufstart nicht schwarz startet */
function preloadSegmenter() {
  const mode = ($('bg-mode') && $('bg-mode').value) || 'blur';
  if (mode === 'none') return;
  /* Bevorzugt den Worker vorwärmen — dann liegt die Arbeit nicht im Hauptthread. */
  if (ensureBgWorker()) return;
  loadSegmenter().catch(() => { /* still: beim Anruf wird erneut versucht */ });
}

/* ---------------- Rooms ---------------- */
async function loadRooms() {
  const { rooms, supervisor } = await api('GET', '/api/rooms');
  state.rooms = rooms;
  state.supervisor = !!supervisor;
  $('room-count').textContent = String(rooms.length);
  const list = $('room-list');
  list.innerHTML = '';
  rooms.forEach((r) => {
    const li = document.createElement('li');
    li.dataset.id = String(r.id);
    const closed = Number(r.is_open) === 0 && !r.my_role;
    const dot = document.createElement('span'); dot.className = 'room-dot';
    const nm = document.createElement('span'); nm.className = 'room-name'; nm.textContent = r.name;
    const cnt = document.createElement('span');
    cnt.className = 'room-count-inline';
    const n = Number(r.member_count) || 0;
    cnt.textContent = '(' + n + ' Benutzer' + (Number(r.members_are_online) === 1 ? ' online' : '') + ')';
    li.appendChild(dot); li.appendChild(nm); li.appendChild(cnt);
    /* Zahnrad direkt am Eintrag: Raumeinstellungen ohne Betreten des Raums. */
    if (state.supervisor || r.my_role === 'admin' || r.my_role === 'moderator') {
      const gear = document.createElement('button');
      gear.type = 'button';
      gear.className = 'room-gear';
      gear.title = 'Raumeinstellungen';
      gear.innerHTML = ICONS.gearFarbe;   /* Piktogramm in Logofarben (fester Satz) */
      gear.onclick = (ev) => { ev.stopPropagation(); openRoomSettings(r); };
      li.appendChild(gear);
    }
    if (closed) { li.classList.add('locked'); li.title = 'Geschlossener Raum — kein Mitglied'; }
    li.onclick = () => {
      initSystemActivity();
      if (closed) { showToast('Geschlossener Raum — du bist kein Mitglied.'); return; }
      if (state.currentRoom && state.currentRoom.id === r.id) return;
      frageRaumBeitritt(r);
    };
    /* Kontextmenü in der Raumleiste (Rechtsklick) — u. a. „Raum löschen" für den
     * Administrator des Raums. */
    li.addEventListener('contextmenu', (ev) => { ev.preventDefault(); zeigeRaumMenue(ev, r); });
    list.appendChild(li);
  });
  if (state.currentRoom) highlightRoom(state.currentRoom.id);
  else zeigeDashboard();   /* Start: Dashboard, Raum wird ausdrücklich gewählt */
}

/* Dashboard: Start- und Übersichtsseite in der mittleren Spalte (Meeting-Fenster). */
function zeigeDashboard() {
  const alt = state.currentRoom;
  /* Erst austreten (Anruf + Chat-Abo), DANN den Raum vergessen — sonst bleiben
   * Teilnehmer im Meeting/der Teilnehmerliste stehen. */
  if (alt) {
    if (state.call.active) leaveCall();
    wsSend({ type: 'leave', room_id: alt.id });
    state.presence.clear();
  }
  state.currentRoom = null;

  /* Chat bleibt sichtbar, ist aber stillgelegt („Keine Chat Verbindung“) */
  const msg = $('messages');
  if (msg) { msg.classList.remove('hidden'); msg.innerHTML = ''; }
  setChatSperre(true);
  if ($('emoji-picker')) $('emoji-picker').classList.add('hidden');
  if ($('react-pop')) $('react-pop').classList.add('hidden');
  if ($('share-banner')) $('share-banner').classList.add('hidden');
  clearReply();

  if ($('dashboard')) $('dashboard').classList.remove('hidden');
  const panel = document.querySelector('.layout > .call-panel');
  if (panel) panel.classList.add('zeigt-dashboard');
  if ($('call-panel-title')) $('call-panel-title').textContent = 'Dashboard';
  $('room-title').textContent = 'Kein Raum gewählt';
  if ($('room-settings-btn')) $('room-settings-btn').classList.add('hidden');
  highlightRoom(-1);
  renderDashboard();
  if (KLEINES_GERAET) setMobilePanel('meeting');
}

/* Chat-Feld sperren/entsperren — gesperrt steht „Keine Chat Verbindung“ drin. */
function setChatSperre(gesperrt) {
  const form = $('chat-form');
  const inp = $('chat-input');
  const send = form ? form.querySelector('button[type="submit"]') : null;
  const emoji = $('emoji-btn');
  if (form) form.classList.toggle('gesperrt', !!gesperrt);
  if (inp) {
    inp.disabled = !!gesperrt;
    inp.value = '';
    inp.placeholder = gesperrt ? 'Keine Chat Verbindung' : 'Nachricht schreiben … ( **fett**, *kursiv*, `code` )';
  }
  if (send) send.disabled = !!gesperrt;
  if (emoji) emoji.disabled = !!gesperrt;
  if ($('chat-offline')) $('chat-offline').classList.toggle('hidden', !gesperrt);
}

function renderDashboard() {
  const rooms = state.rooms || [];
  if ($('dash-titel')) $('dash-titel').textContent = 'Willkommen' + (state.me ? ', ' + state.me.name : '');
  if ($('dash-info')) $('dash-info').textContent = rooms.length + ' Räume · wähle einen Raum, um zu chatten oder am Meeting teilzunehmen.';
  if ($('dash-verwaltung')) $('dash-verwaltung').classList.toggle('hidden', !state.supervisor);
  const box = $('dash-raeume');
  if (!box) return;
  box.innerHTML = '';   /* nur Leeren, kein Fremdinhalt */
  rooms.forEach((r) => {
    const gesperrt = Number(r.is_open) === 0 && !r.my_role;
    const karte = el('div', 'dash-raum' + (gesperrt ? ' gesperrt' : ''));
    const links = el('div');
    links.appendChild(el('div', 'dash-raum-name', r.name));
    const teile = [];
    teile.push((Number(r.member_count) || 0) + ' Benutzer' + (Number(r.members_are_online) === 1 ? ' online' : ''));
    if (r.owner_name) teile.push('Ersteller: ' + r.owner_name);
    if (Number(r.is_open) === 1) teile.push('offen für alle');
    if (gesperrt) teile.push('kein Mitglied');
    else if (r.my_role) teile.push('Rolle: ' + r.my_role);
    links.appendChild(el('div', 'dash-raum-info', teile.join(' · ')));
    karte.appendChild(links);
    const aktionen = el('div', 'dash-aktionen');
    if (!gesperrt) {
      if (state.supervisor || r.my_role === 'admin' || r.my_role === 'moderator') {
        const gear = el('button', 'btn ghost icon');
        gear.type = 'button';
        gear.title = 'Raumeinstellungen';
        gear.innerHTML = ICONS.gearFarbe;
        gear.onclick = (ev) => { ev.stopPropagation(); openRoomSettings(r); };
        aktionen.appendChild(gear);
      }
      if (state.supervisor || r.my_role === 'admin') {
        const del = el('button', 'btn ghost icon dash-del');
        del.type = 'button';
        del.title = 'Raum löschen';
        del.innerHTML = ICONS.trash;
        del.onclick = (ev) => { ev.stopPropagation(); raumLoeschen(r); };
        aktionen.appendChild(del);
      }
    }
    const rechts = el('button', 'btn', gesperrt ? 'Gesperrt' : 'Betreten');
    rechts.type = 'button';
    rechts.disabled = gesperrt;
    rechts.onclick = (ev) => { ev.stopPropagation(); if (!gesperrt) frageRaumBeitritt(r); };
    aktionen.appendChild(rechts);
    karte.appendChild(aktionen);
    if (!gesperrt) karte.onclick = () => frageRaumBeitritt(r);
    box.appendChild(karte);
  });
}

function highlightRoom(id) {
  [...$('room-list').children].forEach((li) => li.classList.toggle('active', Number(li.dataset.id) === id));
}

/* ---------------- Kontextmenü in der Raumleiste ---------------- */
let raumMenueCleanup = null;
function schliesseRaumMenue() {
  const m = $('raum-menu');
  if (m) m.remove();
  if (raumMenueCleanup) { raumMenueCleanup(); raumMenueCleanup = null; }
}
function zeigeRaumMenue(ev, r) {
  schliesseRaumMenue();
  const menu = document.createElement('div');
  menu.id = 'raum-menu';
  menu.className = 'raum-menu';
  /* Löschen darf nur der Administrator des Raums (oder der Supervisor); der
   * Standardraum ohne Eigentümer ist fest. */
  const darf = !!(state.supervisor || r.my_role === 'admin');
  if (Number(r.is_open) === 1) {
    menu.appendChild(el('div', 'raum-menu-item hint', 'Standardraum — nicht löschbar'));
  } else if (darf) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'raum-menu-item danger';
    b.textContent = 'Raum löschen';
    b.onclick = () => { schliesseRaumMenue(); raumLoeschen(r); };
    menu.appendChild(b);
  } else {
    menu.appendChild(el('div', 'raum-menu-item hint', 'Löschen nur durch den Administrator'));
  }
  menu.style.position = 'fixed';
  menu.style.left = Math.min(ev.clientX, Math.max(8, window.innerWidth - 220)) + 'px';
  menu.style.top = Math.min(ev.clientY, Math.max(8, window.innerHeight - 56)) + 'px';
  document.body.appendChild(menu);
  const onDown = (e) => { if (!menu.contains(e.target)) schliesseRaumMenue(); };
  const onCtx = (e) => { if (!menu.contains(e.target)) schliesseRaumMenue(); };
  const onKey = (e) => { if (e.key === 'Escape') schliesseRaumMenue(); };
  document.addEventListener('mousedown', onDown);
  document.addEventListener('contextmenu', onCtx, true);
  document.addEventListener('keydown', onKey);
  raumMenueCleanup = () => {
    document.removeEventListener('mousedown', onDown);
    document.removeEventListener('contextmenu', onCtx, true);
    document.removeEventListener('keydown', onKey);
  };
}

async function raumLoeschen(r) {
  if (!window.confirm('Raum „' + r.name + '" wirklich entfernen? Alle Nachrichten gehen verloren.')) return;
  try {
    await api('DELETE', '/api/rooms/' + r.id);
    if (state.currentRoom && state.currentRoom.id === r.id) {
      if (state.call.active) leaveCall();
      state.currentRoom = null;
      zeigeDashboard();
    }
    await loadRooms();
    showToast('Raum entfernt.');
  } catch (err) { showToast(err.message); }
}

$('room-form').onsubmit = async (e) => {
  e.preventDefault();
  const name = $('new-room-name').value.trim();
  if (!name) return;
  try {
    const { room } = await api('POST', '/api/rooms', { name });
    $('new-room-name').value = '';
    await loadRooms();
    /* Gleicher Weg wie beim Betreten: erst fragen, womit man teilnimmt. */
    frageRaumBeitritt(state.rooms.find((r) => r.id === room.id) || room);
  } catch (err) { alert(err.message); }
};

async function openRoom(room, opts) {
  if (state.currentRoom && state.currentRoom.id !== room.id) {
    if (state.call.active) {
      /* Wurde der Wechsel nicht schon per Dialog bestätigt, hier nachfragen */
      if (!(opts && opts.skipConfirm)) {
        if (!window.confirm('Der Anruf läuft noch. Raum wechseln und den Anruf beenden?')) return;
      }
      leaveCall();
    }
    wsSend({ type: 'leave', room_id: state.currentRoom.id });
  }
  state.currentRoom = room;
  if ($('dashboard')) $('dashboard').classList.add('hidden');
  const panel = document.querySelector('.layout > .call-panel');
  if (panel) panel.classList.remove('zeigt-dashboard');
  if ($('call-panel-title')) $('call-panel-title').textContent = 'Meeting';
  setChatSperre(false);
  if ($('messages')) $('messages').classList.remove('hidden');
  if ($('chat-form')) $('chat-form').classList.remove('hidden');
  state.presence.clear();
  state.shareUser = null;
  clearReply();
  state.chatColors.clear();
  highlightRoom(room.id);
  $('room-title').textContent = room.name;
  const box = $('messages');
  box.innerHTML = '';
  const { messages } = await api('GET', `/api/rooms/${room.id}/messages`);
  messages.forEach((m) => renderMessage(m, false));
  scrollMessages();
  if (window.matchMedia && window.matchMedia('(max-width: 900px)').matches) setMobilePanel('chat');
  wsSend({ type: 'enter', room_id: room.id });
  myStatus = currentStatus();
  sendPresence();
  updateStatusLamps();
  updateRoomRoleUi();
}

/* ---------------- Message rendering (simple markdown) ---------------- */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
/* Links im Chat anklickbar machen — öffnen in neuem Tab.
 * Es wird NUR innerhalb bereits escapter Textteile verlinkt; vorhandene
 * Markup-Tags (<code>/<strong>/<em>) bleiben unberührt und Code-Spans
 * werden komplett übersprungen. */
function linkifyText(text) {
  return text.replace(/(^|[\s([{«"'*>])((?:https?:\/\/|www\.)(?:(?!&quot;|&lt;|&gt;|&#39;)[^\s<>"'])+)/gi, (all, pre, url) => {
    let trail = '';
    const m = /[.,;:!?)}\]]+$/.exec(url);
    if (m) { trail = m[0]; url = url.slice(0, -trail.length); }
    if (!url || url === 'www.') return all;
    const href = /^www\./i.test(url) ? 'https://' + url : url;
    return pre + '<a class="msg-link" href="' + href + '" target="_blank" rel="noopener noreferrer">' + url + '</a>' + trail;
  });
}
function linkifyHtml(html) {
  let inCode = 0;
  return html.split(/(<[^>]+>)/g).map((part) => {
    if (part.charAt(0) === '<') {
      if (/^<code[\s>]/i.test(part)) inCode++;
      else if (/^<\/code/i.test(part)) inCode = Math.max(0, inCode - 1);
      return part;
    }
    return inCode > 0 ? part : linkifyText(part);
  }).join('');
}
function formatBody(body) {
  let html = escapeHtml(body);
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
  return linkifyHtml(html);
}

function renderMessage(m, isNew) {
  const box = $('messages');
  if (box.querySelector('.empty-hint')) box.innerHTML = '';
  const own = state.me && m.user_id === state.me.id;
  const el = document.createElement('div');
  el.className = 'msg' + (own ? ' own' : '');
  el.dataset.id = String(m.id);

  const av = document.createElement('div'); av.className = 'avatar'; av.textContent = initials(m.user_name);
  tintChatAvatar(av, m.user_id != null ? 'u' + m.user_id : m.user_name);
  const main = document.createElement('div'); main.className = 'msg-main';
  const bodyWrap = document.createElement('div'); bodyWrap.className = 'msg-body';

  if (m.reply_to) {
    const rq = document.createElement('div'); rq.className = 'msg-reply';
    rq.textContent = '↩ ' + (m.reply_user || '?') + ': ' + snippet(m.reply_body);
    bodyWrap.appendChild(rq);
  }
  const meta = document.createElement('div'); meta.className = 'msg-meta';
  meta.textContent = m.user_name + ' · ' + fmtTime(m.created_at) + (m.edited_at ? ' · bearbeitet' : '');
  bodyWrap.appendChild(meta);
  if (m.media) bodyWrap.appendChild(mediaNode(m.media));
  const content = document.createElement('div'); content.className = 'msg-content';
  content.innerHTML = formatBody(m.body);
  if (String(m.body || '').trim()) bodyWrap.appendChild(content);

  const reactions = document.createElement('div'); reactions.className = 'msg-reactions';
  main.appendChild(bodyWrap); main.appendChild(reactions);

  const actions = document.createElement('div'); actions.className = 'msg-actions';
  const bReply = document.createElement('button'); bReply.type = 'button'; bReply.className = 'act'; bReply.title = 'Antworten'; bReply.textContent = '↩';
  bReply.onclick = () => startReply(m);
  const bReact = document.createElement('button'); bReact.type = 'button'; bReact.className = 'act'; bReact.title = 'Mit Emoji reagieren'; bReact.textContent = '😊';
  bReact.onclick = (ev) => { ev.stopPropagation(); openReactPicker(bReact, m.id); };
  actions.appendChild(bReply); actions.appendChild(bReact);
  /* Eigene Nachricht: bearbeiten und löschen. */
  if (own) {
    const bEdit = document.createElement('button');
    bEdit.type = 'button'; bEdit.className = 'act'; bEdit.title = 'Nachricht bearbeiten'; bEdit.textContent = '✏️';
    bEdit.onclick = () => startEdit(m);
    const bDel = document.createElement('button');
    bDel.type = 'button'; bDel.className = 'act'; bDel.title = 'Nachricht löschen'; bDel.textContent = '🗑️';
    bDel.onclick = () => loescheNachricht(m);
    actions.appendChild(bEdit); actions.appendChild(bDel);
  }

  el.appendChild(av); el.appendChild(main); el.appendChild(actions);
  box.appendChild(el);
  renderReactionChips(el, m.reactions || []);
  if (isNew) scrollMessages();
}

/* ---------------- Eigene Nachricht bearbeiten / löschen ---------------- */
function nachrichtZeile(id) { return document.querySelector('.msg[data-id="' + id + '"]'); }

function setzeNachricht(id, body, editedAt) {
  const row = nachrichtZeile(id);
  if (!row) return;
  const bodyWrap = row.querySelector('.msg-body');
  if (!bodyWrap) return;
  let content = row.querySelector('.msg-content');
  if (!content) {
    content = document.createElement('div');
    content.className = 'msg-content';
    bodyWrap.appendChild(content);
  }
  content.innerHTML = formatBody(body);
  delete content.dataset.editing;
  const meta = row.querySelector('.msg-meta');
  if (meta && editedAt && !/bearbeitet/.test(meta.textContent)) meta.textContent += ' · bearbeitet';
}

function entferneNachricht(id) {
  const row = nachrichtZeile(id);
  if (row && row.parentNode) row.parentNode.removeChild(row);
}

function startEdit(m) {
  const row = nachrichtZeile(m.id);
  if (!row) return;
  const bodyWrap = row.querySelector('.msg-body');
  if (!bodyWrap) return;
  let content = row.querySelector('.msg-content');
  let neu = false;
  if (!content) {
    content = document.createElement('div');
    content.className = 'msg-content';
    bodyWrap.appendChild(content);
    neu = true;
  }
  if (content.dataset.editing) return;
  content.dataset.editing = '1';
  const alt = content.innerHTML;
  content.innerHTML = '';
  const eingabe = document.createElement('input');
  eingabe.type = 'text';
  eingabe.className = 'msg-edit';
  eingabe.value = m.body || '';
  const knoepfe = document.createElement('div');
  knoepfe.className = 'msg-edit-knoepfe';
  const speichern = document.createElement('button');
  speichern.type = 'button'; speichern.className = 'btn primary'; speichern.textContent = 'Speichern';
  const abbrechen = document.createElement('button');
  abbrechen.type = 'button'; abbrechen.className = 'btn ghost'; abbrechen.textContent = 'Abbrechen';
  const zurueck = () => {
    delete content.dataset.editing;
    if (neu && !alt) { if (content.parentNode) content.parentNode.removeChild(content); return; }
    content.innerHTML = alt;
  };
  abbrechen.onclick = zurueck;
  eingabe.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') zurueck(); });
  speichern.onclick = async () => {
    const text = eingabe.value.trim();
    if (!text) { eingabe.focus(); return; }
    if (!state.currentRoom) return;
    try {
      const { message } = await api('PATCH', '/api/rooms/' + state.currentRoom.id + '/messages/' + m.id, { body: text });
      setzeNachricht(m.id, message.body, message.edited_at);
    } catch (err) { showToast(err.message); }
  };
  knoepfe.appendChild(speichern); knoepfe.appendChild(abbrechen);
  content.appendChild(eingabe); content.appendChild(knoepfe);
  eingabe.focus();
  try { eingabe.setSelectionRange(eingabe.value.length, eingabe.value.length); } catch (e) { /* ignore */ }
}

async function loescheNachricht(m) {
  if (!state.currentRoom) return;
  if (!window.confirm('Nachricht wirklich löschen?')) return;
  try {
    await api('DELETE', '/api/rooms/' + state.currentRoom.id + '/messages/' + m.id);
    entferneNachricht(m.id);   /* eigener Klick soll sofort wirken (Broadcast kommt zusätzlich) */
  } catch (err) { showToast(err.message); }
}

function snippet(s) { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > 70 ? t.slice(0, 70) + '…' : t; }

/* ---------------- Medien im Chat (Dateien aus dem Ordner media/) ------------- */
function formatSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace('.', ',') + ' KB';
  return (n / 1024 / 1024).toFixed(1).replace('.', ',') + ' MB';
}
/* ---------------- PDF-Vorschau (erste Seite) ----------------
 * pdf.js wird erst beim ersten PDF von jsdelivr geladen; das Worker-Skript wird
 * als Blob bereitgestellt, weil Worker gleicher Herkunft sein müssen
 * (CSP: worker-src 'self' blob:). Schlägt alles fehl, bleibt die Dateikarte. */
const PDFJS_BASIS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/';
let pdfjsLib = null, pdfjsLaden = null;
const PDF_THUMBS = new Map();
const PDF_MAX_BREITE = 220;

async function pdfjsHolen() {
  if (pdfjsLib) return pdfjsLib;
  if (pdfjsLaden) return pdfjsLaden;
  pdfjsLaden = (async () => {
    const mod = await import(PDFJS_BASIS + 'pdf.min.mjs');
    const lib = mod.default || mod;
    try {
      const r = await fetch(PDFJS_BASIS + 'pdf.worker.min.mjs');
      if (r.ok) {
        const txt = await r.text();
        lib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([txt], { type: 'text/javascript' }));
      }
    } catch (e) { /* ohne Worker rechnet pdf.js im Hauptthread */ }
    pdfjsLib = lib;
    return lib;
  })().catch((err) => { pdfjsLaden = null; throw err; });
  return pdfjsLaden;
}

async function pdfVorschau(mediaId, img) {
  if (PDF_THUMBS.has(mediaId)) { img.src = PDF_THUMBS.get(mediaId); return; }
  const lib = await pdfjsHolen();
  const res = await fetch('/api/media/' + encodeURIComponent(mediaId), { credentials: 'same-origin' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.arrayBuffer();
  const doc = await lib.getDocument({ data, isEvalSupported: false }).promise;
  try {
    const seite = await doc.getPage(1);
    const roh = seite.getViewport({ scale: 1 });
    const vp = seite.getViewport({ scale: PDF_MAX_BREITE / roh.width });
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(vp.width));
    c.height = Math.max(1, Math.round(vp.height));
    await seite.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    const url = c.toDataURL('image/jpeg', 0.82);
    PDF_THUMBS.set(mediaId, url);
    img.src = url;
  } finally {
    try { doc.destroy(); } catch (e) { /* ignore */ }
  }
}

/* Anhang: Bilder direkt sichtbar, alles andere als Dateikarte. In beiden Fällen
 * gibt es „Speichern" — damit landet die Datei lokal beim Empfänger. */
function mediaNode(media) {
  const wrap = document.createElement('div');
  wrap.className = 'msg-media';
  const url = '/api/media/' + encodeURIComponent(media.id);
  const mime = String(media.mime || '');
  const istBild = /^image\//.test(mime);
  if (istBild) {
    const img = document.createElement('img');
    img.className = 'msg-media-img';
    img.src = url;
    img.alt = media.name || 'Bild';
    img.loading = 'lazy';
    img.onclick = () => { try { window.open(url, '_blank', 'noopener'); } catch (e) { /* ignore */ } };
    wrap.appendChild(img);
  } else if (mime === 'application/pdf') {
    /* Vorschau der ersten Seite — erscheint, sobald sie gerendert ist. */
    const th = document.createElement('img');
    th.className = 'msg-media-thumb';
    th.alt = 'Vorschau: ' + (media.name || 'PDF');
    th.title = 'Erste Seite des PDF';
    th.loading = 'lazy';
    th.onclick = () => { try { window.open(url, '_blank', 'noopener'); } catch (e) { /* ignore */ } };
    wrap.appendChild(th);
    pdfVorschau(media.id, th).catch(() => { th.remove(); });
  }
  const bar = document.createElement('div');
  bar.className = 'msg-media-bar';
  const name = document.createElement('span');
  name.className = 'msg-media-name';
  name.textContent = (istBild ? '🖼️ ' : '📎 ') + (media.name || 'Datei') + ' · ' + formatSize(media.size);
  const save = document.createElement('a');
  save.className = 'btn ghost msg-media-save';
  save.href = url;
  save.setAttribute('download', media.name || 'datei');
  save.textContent = 'Speichern';
  bar.appendChild(name); bar.appendChild(save);
  wrap.appendChild(bar);
  return wrap;
}

/* Reaktions-Chips unter der Nachricht (leicht überlappend, Tooltip = wer) */
function renderReactionChips(el, reactions) {
  const box = el.querySelector('.msg-reactions');
  if (!box) return;
  box.innerHTML = '';
  (reactions || []).forEach((r) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.dataset.emoji = r.emoji;
    chip.textContent = r.emoji + (r.count > 1 ? ' ' + r.count : '');
    chip.title = r.emoji + ' von ' + (r.users || []).join(', ');
    if (state.me && r.user_ids && r.user_ids.includes(state.me.id)) chip.classList.add('mine');
    chip.onclick = () => {
      const el = chip.closest('.msg');
      if (!canAddReaction(el, r.emoji)) return;
      wsSend({ type: 'react', room_id: state.currentRoom.id, message_id: Number(el.dataset.id), emoji: r.emoji });
    };
    box.appendChild(chip);
  });
  box.classList.toggle('hidden', !(reactions && reactions.length));
}

/* Grenze: höchstens 2 verschiedene Emojis je Nutzer und Nachricht.
 * Das eigene Emoji darf man immer wieder entfernen. */
const MAX_REACTIONS = 2;
function canAddReaction(el, emoji) {
  if (!el) return true;
  const chips = [...el.querySelectorAll('.msg-reactions .chip')];
  const own = chips.filter((c) => c.classList.contains('mine'));
  if (own.some((c) => c.dataset.emoji === emoji)) return true;
  if (own.length >= MAX_REACTIONS) {
    showToast('Maximal ' + MAX_REACTIONS + ' Emojis pro Nachricht.');
    return false;
  }
  return true;
}

let infoTimer = 0;
/* Kurze Info direkt unter der Kopfzeile. Ohne Dauer bleibt sie stehen. */
function infoBar(text, dauerMs, art) {
  const el = $('info-bar');
  if (!el) return;
  el.textContent = text || '';
  el.classList.remove('warn', 'ok');
  if (art) el.classList.add(art);
  el.classList.toggle('hidden', !text);
  clearTimeout(infoTimer);
  if (text && dauerMs) infoTimer = setTimeout(() => el.classList.add('hidden'), dauerMs);
}

let toastTimer = 0;
function showToast(text) {
  const el = $('toast');
  if (!el) return;
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}

/* Antwort auf eine Nachricht vorbereiten */
function startReply(m) {
  state.replyTo = { id: m.id, user_name: m.user_name, body: m.body };
  const bar = $('reply-bar');
  bar.querySelector('.reply-quote').textContent = '↩ ' + m.user_name + ': ' + snippet(m.body);
  bar.classList.remove('hidden');
  $('chat-input').focus();
}
function clearReply() {
  state.replyTo = null;
  $('reply-bar').classList.add('hidden');
  $('reply-bar').querySelector('.reply-quote').textContent = '';
}

/* Kleines Emoji-Popup direkt an der Nachricht */
function openReactPicker(anchor, messageId) {
  const pop = $('react-pop');
  pop.innerHTML = '';
  EMOJIS.forEach((emo) => {
    const s = document.createElement('span');
    s.textContent = emo;
    s.onclick = () => {
      const el = document.querySelector('.msg[data-id="' + messageId + '"]');
      if (!canAddReaction(el, emo)) { pop.classList.add('hidden'); return; }
      wsSend({ type: 'react', room_id: state.currentRoom.id, message_id: messageId, emoji: emo });
      pop.classList.add('hidden');
    };
    pop.appendChild(s);
  });
  pop.classList.remove('hidden');
  const r = anchor.getBoundingClientRect();
  pop.style.position = 'fixed';
  pop.style.top = Math.max(8, r.top - 46) + 'px';
  pop.style.left = Math.max(8, Math.min(window.innerWidth - 270, r.left - 180)) + 'px';
}
function fmtTime(created) {
  try { return new Date(String(created).replace(' ', 'T') + 'Z').toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }); }
  catch (e) { return ''; }
}
function scrollMessages() { const b = $('messages'); b.scrollTop = b.scrollHeight; }

/* ---------------- Chat send ---------------- */
$('chat-form').onsubmit = (e) => {
  e.preventDefault();
  const input = $('chat-input');
  const body = input.value.trim();
  if (!body || !state.currentRoom) return;
  const payload = { type: 'chat', room_id: state.currentRoom.id, body };
  if (state.replyTo) payload.reply_to = state.replyTo.id;
  wsSend(payload);
  input.value = '';
  clearReply();
  $('emoji-picker').classList.add('hidden');   /* Smiley-Auswahl beim Senden schließen */
};

/* ---------------- Medien senden (Datei hochladen) ---------------- */
if ($('media-btn')) $('media-btn').onclick = () => { if ($('media-file')) $('media-file').click(); };
if ($('media-file')) $('media-file').onchange = async () => {
  const inp = $('media-file');
  const f = inp.files && inp.files[0];
  inp.value = '';
  if (!f || !state.currentRoom) return;
  const caption = ($('chat-input') && $('chat-input').value.trim()) || '';
  try {
    infoBar('Datei wird gesendet …', 0);
    const res = await fetch('/api/rooms/' + state.currentRoom.id + '/media', {
      method: 'POST',
      headers: {
        'Content-Type': f.type || 'application/octet-stream',
        'X-File-Name': encodeURIComponent(f.name || 'datei'),
        'X-Caption': encodeURIComponent(caption),
      },
      body: f,
    });
    if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || ('HTTP ' + res.status)); }
    if (caption) { $('chat-input').value = ''; clearReply(); }
    infoBar('', 0);
  } catch (err) {
    infoBar('Datei konnte nicht gesendet werden: ' + err.message, 8000, 'warn');
  }
};

/* ---------------- Emoji picker ---------------- */
const picker = $('emoji-picker');
EMOJIS.forEach((emo) => {
  const s = document.createElement('span');
  s.textContent = emo;
  s.onclick = () => { const i = $('chat-input'); i.value += emo; i.focus(); };
  picker.appendChild(s);
});
$('emoji-btn').onclick = () => picker.classList.toggle('hidden');
$('reply-cancel').onclick = clearReply;

/* ---------------- Schriftgröße der gesamten Oberfläche (Aa) ----------------
 * Skaliert die WURZELGRÖSSE (--ui-basis). Alle Schriftgrößen im Stylesheet sind
 * in rem angegeben — deshalb wächst die ganze Oberfläche, nicht nur der Chat. */
const FONT_KEY = 'teaming.ui.font';
const FONT_DEF = 16, FONT_MIN = 12, FONT_MAX = 24;
function uiSchrift() {
  let v = 0;
  try { v = Number(localStorage.getItem(FONT_KEY)); } catch (e) { /* ignore */ }
  return (v >= FONT_MIN && v <= FONT_MAX) ? Math.round(v) : FONT_DEF;
}
function setzeUiSchrift(px) {
  const v = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(Number(px) || FONT_DEF)));
  const prozent = Math.round((v / FONT_DEF) * 100);
  document.documentElement.style.setProperty('--ui-basis', v + 'px');
  try { localStorage.setItem(FONT_KEY, String(v)); } catch (e) { /* ignore */ }
  if ($('font-wert')) $('font-wert').textContent = prozent + ' %';
  /* Für Screenreader: aktuelle Größe am Knopf ansagen. */
  if ($('font-btn')) $('font-btn').setAttribute('aria-label', 'Schriftgröße der Oberfläche: ' + prozent + ' Prozent');
  return v;
}
/* Öffnen/Schließen mit Tastaturfokus (Esc gibt den Fokus zurück). */
function fontPopZeigen(an, fokus) {
  const pop = $('font-pop'), b = $('font-btn');
  if (!pop || !b) return;
  pop.classList.toggle('hidden', !an);
  b.setAttribute('aria-expanded', String(!!an));
  if (an) {
    const r = b.getBoundingClientRect();
    pop.style.position = 'fixed';
    pop.style.top = Math.round(r.bottom + 6) + 'px';
    pop.style.left = Math.round(Math.max(8, Math.min(window.innerWidth - 210, r.left))) + 'px';
    const erst = pop.querySelector('button[data-schritt]');
    if (erst && fokus !== false) erst.focus();
  } else if (fokus) {
    b.focus();
  }
}
if ($('font-btn')) {
  const pop = $('font-pop');
  $('font-btn').onclick = (ev) => {
    ev.stopPropagation();
    fontPopZeigen(pop.classList.contains('hidden'));
  };
  if (pop) {
    [...pop.querySelectorAll('button[data-schritt]')].forEach((b) => {
      b.onclick = () => setzeUiSchrift(uiSchrift() + Number(b.dataset.schritt));
    });
    document.addEventListener('click', (ev) => {
      if (pop.classList.contains('hidden')) return;
      if (ev.target.closest && (ev.target.closest('#font-pop') || ev.target.closest('#font-btn'))) return;
      fontPopZeigen(false);
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && !pop.classList.contains('hidden')) fontPopZeigen(false, true);
    });
  }
  setzeUiSchrift(uiSchrift());
}
if ($('react-pop')) {
  document.addEventListener('click', (ev) => {
    const pop = $('react-pop');
    if (pop.classList.contains('hidden')) return;
    if (ev.target.closest && (ev.target.closest('#react-pop') || ev.target.closest('.act'))) return;
    pop.classList.add('hidden');
  });
}

/* ---------------- Spaltenbreiten: ziehbar + persistent ---------------- */
const COLS = [
  { key: 'left', sel: '.rz-left', panel: '.sidebar', cssVar: '--w-left', min: 170, def: 250 },
  { key: 'right', sel: '.rz-right', panel: '.center', cssVar: '--w-right', min: 220, def: 330 },
];

function initResizers() {
  COLS.forEach((c) => {
    const handle = document.querySelector(c.sel);
    if (!handle) return;
    const saved = Number(localStorage.getItem('teaming.w.' + c.key));
    if (saved >= c.min) document.documentElement.style.setProperty(c.cssVar, saved + 'px');
    handle.addEventListener('mousedown', (ev) => startColDrag(ev, c, handle));
    handle.addEventListener('dblclick', () => {
      document.documentElement.style.setProperty(c.cssVar, c.def + 'px');
      localStorage.setItem('teaming.w.' + c.key, String(c.def));
    });
  });
}

function startColDrag(ev, cfg, handle) {
  ev.preventDefault();
  const panelEl = document.querySelector(cfg.panel);
  const layout = document.querySelector('.layout');
  if (!panelEl || !layout) return;
  const startX = ev.clientX;
  const startW = panelEl.getBoundingClientRect().width;
  const layoutW = layout.getBoundingClientRect().width;
  /* Mittlere Spalte bleibt immer die größte → jede Seite max. 33 % */
  const maxW = Math.round(layoutW * 0.33);
  handle.classList.add('active');
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';

  const onMove = (e) => {
    const delta = cfg.key === 'left' ? (e.clientX - startX) : (startX - e.clientX);
    const w = Math.max(cfg.min, Math.min(maxW, Math.round(startW + delta)));
    document.documentElement.style.setProperty(cfg.cssVar, w + 'px');
  };
  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    handle.classList.remove('active');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    const w = parseInt(getComputedStyle(document.documentElement).getPropertyValue(cfg.cssVar), 10) || cfg.def;
    localStorage.setItem('teaming.w.' + cfg.key, String(w));
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}
initResizers();

/* ---------------- Einfarbige Piktogramme (monochrom, currentColor) ---------------- */
const SVG_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">';
const ICONS = {
  mic: SVG_OPEN + '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>',
  cam: SVG_OPEN + '<rect x="3" y="6" width="12" height="12" rx="2"/><path d="M15 11l6-3v8l-6-3z"/></svg>',
  mirror: SVG_OPEN + '<path d="M12 3v18" stroke-dasharray="3 3"/><path d="M9 8 5 12l4 4"/><path d="M15 8l4 4-4 4"/></svg>',
  screen: SVG_OPEN + '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
  leave: SVG_OPEN + '<path d="M4 15c4-3 12-3 16 0"/><path d="M4 15l2 4 3-2"/><path d="M20 15l-2 4-3-2"/></svg>',
  join: SVG_OPEN + '<rect x="2" y="6" width="12" height="12" rx="2"/><path d="M14 11l6-3v8l-6-3z"/><path d="M8 12h5M10.5 9.5v5"/></svg>',
  smile: SVG_OPEN + '<circle cx="12" cy="12" r="9"/><path d="M8.5 14a4 4 0 0 0 7 0"/><circle cx="9.5" cy="10" r="1" fill="currentColor" stroke="none"/><circle cx="14.5" cy="10" r="1" fill="currentColor" stroke="none"/></svg>',
  gear: SVG_OPEN + '<circle cx="12" cy="12" r="3.2"/><path d="M12 3v2.4M12 18.6V21M3 12h2.4M18.6 12H21M5.6 5.6l1.7 1.7M16.7 16.7l1.7 1.7M18.4 5.6l-1.7 1.7M7.3 16.7l-1.7 1.7"/></svg>',
  /* Piktogramme in den Logofarben (Verlauf --accent → --accent-2, siehe index.html) */
  gearFarbe: '<svg viewBox="0 0 24 24" fill="none" stroke="url(#teaming-icon-grad)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.2"/><path d="M12 3v2.4M12 18.6V21M3 12h2.4M18.6 12H21M5.6 5.6l1.7 1.7M16.7 16.7l1.7 1.7M18.4 5.6l-1.7 1.7M7.3 16.7l-1.7 1.7"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="url(#teaming-icon-grad)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7"/><path d="M6 7l1 12.2A1.8 1.8 0 0 0 8.8 21h6.4a1.8 1.8 0 0 0 1.8-1.8L18 7"/><path d="M10 11v6M14 11v6"/></svg>',
  shield: SVG_OPEN + '<path d="M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z"/><path d="M9.5 12.5l2 2 3.5-4"/></svg>',
  room: SVG_OPEN + '<path d="M4 6h16M4 12h16M4 18h10"/></svg>',
  /* Hintergrund-Filter (Fokus-Symbol) */
  bgfilter: SVG_OPEN + '<circle cx="12" cy="12" r="6.6"/><circle cx="12" cy="12" r="3"/><path d="M12 2.4v1.8M12 19.8v1.8M2.4 12h1.8M19.8 12h1.8" stroke-dasharray="2 2"/></svg>',
  /* Mikrofon + Kamera zusammen (Sammelschalter) */
  mikcam: SVG_OPEN + '<rect x="3.5" y="4" width="4" height="7.5" rx="2"/><path d="M1.8 10.2a3.7 3.7 0 0 0 7.4 0"/><path d="M5.5 14v3"/><rect x="12" y="9" width="8" height="7" rx="1.6"/><path d="M20 11.5l2.2-1.3v6.6L20 13.5"/></svg>',
};

function iconize(btnId, iconName, text) {
  const b = $(btnId);
  if (!b || !ICONS[iconName]) return;
  const target = b.querySelector('.btn-label') || b;
  target.textContent = '';
  /* Symbol aus unserem eigenen, festen Icon-Satz (kein Fremdinhalt). */
  const ico = document.createElement('span');
  ico.className = 'ico';
  ico.innerHTML = ICONS[iconName];
  target.appendChild(ico);
  /* Keine sichtbare Beschriftung in der Leiste — die Bezeichnung steht im Tooltip. */
  if (text) b.title = text;
}

/* Sammelknopf: Mikrofon und Kamera als ZWEI Symbole, jedes in der normalen Größe. */
function iconizeAv() {
  const b = $('av-btn');
  if (!b) return;
  const target = b.querySelector('.btn-label') || b;
  target.textContent = '';
  ['mic', 'cam'].forEach((n) => {
    const ico = document.createElement('span');
    ico.className = 'ico';
    ico.innerHTML = ICONS[n];
    target.appendChild(ico);
  });
}

function applyIcons() {
  iconize('mic-btn', 'mic', 'Mikrofon');
  iconize('cam-btn', 'cam', 'Kamera');
  iconizeAv();   /* nur Symbole, kein Text */
  iconize('bg-btn', 'bgfilter', '');
  iconize('mirror-btn', 'mirror', 'Spiegeln');
  iconize('screen-btn', 'screen', 'Teilen');
  iconize('leave-call-btn', 'leave', 'Verlassen');
  iconize('emoji-btn', 'smile', '');
  iconize('room-settings-btn', 'gear', '');
  iconize('supervisor-btn', 'shield', 'Verwaltung');
}
applyIcons();

/* ---------------- Mobilansicht: ein Bereich nach dem anderen ---------------- */
function setMobilePanel(name) {
  document.body.dataset.panel = name;
  document.querySelectorAll('#mobile-tabs .mtab').forEach((b) => b.classList.toggle('active', b.dataset.panel === name));
  try { localStorage.setItem('teaming.panel', name); } catch (e) { /* ignore */ }
}
function initMobileTabs() {
  const tabs = [...document.querySelectorAll('#mobile-tabs .mtab')];
  if (!tabs.length) return;
  const map = { chat: 'smile', meeting: 'cam', rooms: 'room' };
  tabs.forEach((b) => {
    b.onclick = () => setMobilePanel(b.dataset.panel);
    const ic = ICONS[map[b.dataset.panel]];
    if (ic) b.innerHTML = ic + ' ' + b.textContent.trim() + ' <span class="mtab-badge hidden">0</span>';
  });
  let start = 'chat';
  try { start = localStorage.getItem('teaming.panel') || 'chat'; } catch (e) { /* ignore */ }
  setMobilePanel(start);
}
initMobileTabs();



/* ---------------- WebSocket ---------------- */
function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(proto + '://' + location.host + '/ws');
  state.ws = ws;
  ws.onopen = () => {
    $('conn-status').textContent = 'online';
    $('conn-status').className = 'conn-status online';
    if (state.currentRoom) wsSend({ type: 'enter', room_id: state.currentRoom.id });
  };
  ws.onclose = () => {
    $('conn-status').textContent = 'offline';
    $('conn-status').className = 'conn-status offline';
    setTimeout(connectWs, 2000);
  };
  ws.onmessage = (ev) => { try { handleWs(JSON.parse(ev.data)); } catch (e) { /* ignore */ } };
}
function wsSend(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(obj));
}

function handleWs(msg) {
  switch (msg.type) {
    case 'chat':
      if (state.currentRoom && msg.message.room_id === state.currentRoom.id) renderMessage(msg.message, true);
      break;
    case 'reactions':
      if (state.currentRoom && msg.room_id === state.currentRoom.id) {
        const el = document.querySelector('.msg[data-id="' + msg.message_id + '"]');
        if (el) renderReactionChips(el, msg.reactions || []);
      }
      break;
    case 'chat-edited':
      if (state.currentRoom && msg.room_id === state.currentRoom.id) setzeNachricht(msg.message_id, msg.body, msg.edited_at);
      break;
    case 'chat-deleted':
      if (state.currentRoom && msg.room_id === state.currentRoom.id) entferneNachricht(msg.message_id);
      break;
    case 'sharing':
      state.shareUser = msg.sharing ? { id: msg.user.id, name: msg.user.name, streamId: msg.stream_id || null } : null;
      if (!msg.sharing) state.call.screenRemoteStream = null;
      if (msg.sharing && KLEINES_GERAET && state.call.active) setMobilePanel('meeting');
      applyShareLayout();
      break;
    case 'mic-state':
      if (state.me && msg.user && msg.user.id !== state.me.id) {
        const t = $('tile-' + msg.user.id);
        if (t) t.classList.toggle('muted', !msg.on);
      }
      break;
    case 'presence':
      if (msg.status === 'offline') state.presence.delete(msg.user.id);
      else state.presence.set(msg.user.id, { status: msg.status, name: msg.user.name });
      syncRoomView();
      break;
    case 'presence-list':
      (msg.list || []).forEach((p) => state.presence.set(p.id, { status: p.status, name: p.name }));
      syncRoomView();
      break;
    case 'room-removed':
      if (state.currentRoom && msg.room_id === state.currentRoom.id) {
        if (state.call.active) leaveCall();
        state.currentRoom = null;
        showToast('Dieser Raum wurde entfernt.');
      }
      loadRooms().catch(() => {});
      break;
    case 'peers':
      setTimeout(setzeBitrate, 800);
      (msg.peers || []).forEach((p) => {
        state.call.remoteInfo.set(p.id, p.name);
        if (state.call.active) offerTo(p.id, p.name);
      });
      updateParticipants();
      /* Eigenen Mikrofon-Zustand an die schon Anwesenden melden (roter Rahmen). */
      mikroZustandMelden(state.call.micOn);
      break;
    case 'video-state':
      if (state.me && msg.user && msg.user.id !== state.me.id) {
        showTileAvatar(String(msg.user.id), msg.user.id, msg.user.name, !msg.on);
      }
      break;
    case 'peer-joined':
      state.call.remoteInfo.set(msg.user.id, msg.user.name);
      updateParticipants();
      /* Wer neu dazukommt, soll sofort den richtigen Zustand sehen. */
      videoZustandMelden(state.call.camOn && !state.call.filterWartet);
      mikroZustandMelden(state.call.micOn);
      setTimeout(setzeBitrate, 800);   /* Bitrate der neuen Verbindung setzen */
      break;
    case 'peer-left':
      removePeer(msg.user.id);
      state.call.remoteInfo.delete(msg.user.id);
      updateParticipants();
      break;
    case 'signal':
      onSignal(msg.from, msg.data);
      break;
    case 'error':
      console.warn('WS-Fehler:', msg.error);
      showToast(msg.error || 'Aktion nicht möglich.');
      break;
    default: break;
  }
}

/* ---------------- WebRTC Mesh ---------------- */
/* Verlassen beendet den Anruf und führt zurück aufs Dashboard. */
$('leave-call-btn').onclick = () => {
  leaveCall();
  zeigeDashboard();
};
$('av-btn').onclick = toggleAv;
$('mic-btn').onclick = () => {
  /* Freigabe nur aus einer echten Nutzeraktion heraus anfordern: die Anfrage wird
   * hier unmittelbar im Klick erzeugt (kein await davor, keine Hintergrund-Anfrage). */
  const spur = state.call.active && state.call.localStream && state.call.localStream.getAudioTracks()[0];
  if (state.call.active && (!spur || spur.readyState !== 'live' || spur.muted)) {
    if (state.call.mikNachholen) { showToast('Mikrofon-Abfrage läuft — bitte bestätigen.'); return; }
    micNeuAnfordern('Mikrofon-Knopf');
    return;
  }
  toggleMic();
};
$('cam-btn').onclick = toggleCam;
$('screen-btn').onclick = toggleScreen;
$('share-stop-btn').onclick = toggleScreen;
$('mirror-btn').onclick = () => {
  state.mirror = !state.mirror;
  try { localStorage.setItem('teaming.mirror', state.mirror ? '1' : '0'); } catch (e) { /* ignore */ }
  applyMirror();
};

/* Eigenes Kamerabild spiegeln (betrifft nur die eigene Vorschau; beim
 * Bildschirm-Teilen wird nicht gespiegelt). */
function applyMirror() {
  const tile = $('tile-self');
  if (!tile) return;
  tile.classList.toggle('mirrored', !!state.mirror && !tile.classList.contains('screen'));
  setToggle($('mirror-btn'), !!state.mirror);
}

/* ---------------- Geräteauswahl: Mikrofon / Kamera (Topbar) ---------------- */
async function refreshDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    fillDeviceSelect($('mic-select'), devs.filter((d) => d.kind === 'audioinput'), 'audio', '🎤', 'Mikrofon');
    fillDeviceSelect($('cam-select'), devs.filter((d) => d.kind === 'videoinput'), 'video', '🎥', 'Kamera');
    /* Ausgabegeräte: nur zeigen, wenn der Browser umschalten kann (setSinkId). */
    if ($('out-select')) {
      const kannAusgabe = typeof HTMLMediaElement !== 'undefined' && !!HTMLMediaElement.prototype.setSinkId;
      $('out-select').classList.toggle('hidden', !kannAusgabe);
      if (kannAusgabe) fillDeviceSelect($('out-select'), devs.filter((d) => d.kind === 'audiooutput'), 'audiooutput', '🔊', 'Ausgabe');
    }
  } catch (e) { /* ignore */ }
}

function fillDeviceSelect(sel, devices, kind, icon, labelBase) {
  if (!sel) return;
  sel.innerHTML = '';   /* nur Leeren, kein Fremdinhalt — Optionen werden per createElement/textContent gebaut */
  const def = document.createElement('option');
  def.value = '';
  def.textContent = icon + ' Standard';
  sel.appendChild(def);
  devices.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = icon + ' ' + (d.label || (labelBase + ' ' + (i + 1)));
    sel.appendChild(o);
  });
  const active = currentDeviceId(kind);
  const stored = storedDevice(kind);
  if (stored && devices.some((d) => d.deviceId === stored)) sel.value = stored;
  else if (stored) storeDevice(kind, '');   /* gemerktes Gerät gibt es nicht mehr -> verwerfen */
  else if (active && devices.some((d) => d.deviceId === active)) sel.value = active;
  else sel.value = '';
}

function currentDeviceId(kind) {
  const s = state.call.rawStream;
  if (!s) return '';
  const t = (kind === 'audio' ? s.getAudioTracks() : s.getVideoTracks())[0];
  try { return (t && t.getSettings && t.getSettings().deviceId) || ''; } catch (e) { return ''; }
}

/* Gemerkte Gerätewahl (überlebt Neuladen). */
function storedDevice(kind) {
  try { return localStorage.getItem('teaming.dev.' + kind) || ''; } catch (e) { return ''; }
}
function storeDevice(kind, id) {
  try {
    if (id) localStorage.setItem('teaming.dev.' + kind, id);
    else localStorage.removeItem('teaming.dev.' + kind);
  } catch (e) { /* ignore */ }
}

/* Anruf-Stream mit gemerkter Gerätewahl; ist ein Gerät nicht (mehr) verfügbar,
 * fällt es auf die Standardgeräte zurück.
 *
 * Wichtig auf Android: Ist nur EINES der beiden Geräte systemseitig gesperrt
 * (z. B. Kamera in den Chrome-App-Rechten), scheitert der kombinierte Aufruf
 * komplett mit NotAllowedError. Dann wird hier getrennt nachgefragt — was
 * funktioniert, wird benutzt; welches Gerät blockt, steht danach in
 * state.call.teilFehler (und wird angezeigt). */
async function getCallStream(mitKamera = true, mitMikro = true) {
  const mic = storedDevice('audio');
  const cam = storedDevice('video');
  /* Ohne gemerktes Gerät: auf Handys die Frontkamera und ein sinnvolles Format wählen. */
  /* 4:3 wie die Kacheln; am Handy kleiner — das spart Rechenzeit im Filter und beim Senden. */
  const bildWunsch = () => ({ facingMode: 'user',
    width: { ideal: qual().cam.width }, height: { ideal: qual().cam.height },
    /* Höchstens 30 Bilder/s: mehr Bilder kosten nur Rechenzeit, ohne dass die
     * Kachel oder die Übertragung davon profitiert. */
    frameRate: { ideal: 30, max: 30 } });
  const videoWunsch = !mitKamera ? false : (cam ? { deviceId: { exact: cam } } : bildWunsch());
  const audioWunsch = !mitMikro ? false : (mic ? { deviceId: { exact: mic } } : true);

  state.call.teilFehler = null;
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: audioWunsch, video: videoWunsch });
  } catch (err) {
    /* Berechtigungsfehler NICHT automatisch aufteilen: die zweite Anfrage im selben
     * Klick hat keine Nutzeraktivierung mehr und wird von Chrome still abgelehnt.
     * Stattdessen meldet startCall das fehlende Gerät, und der jeweilige Knopf
     * fordert es mit einem frischen Klick einzeln an. */
    const art = (err && err.name) || '';
    if (art === 'NotAllowedError' || art === 'SecurityError' || art === 'NotReadableError' || art === 'TrackStartError') {
      throw err;
    }
    if (!mic && !cam) return await getrenntVersuchen(err, audioWunsch, videoWunsch);
    console.warn('Gemerkte Geräte nicht verfügbar — Fallback auf Standard:', err && err.name);
    storeDevice('audio', '');
    storeDevice('video', '');
    /* Auswahlfelder auf „Standard" zurückstellen */
    if ($('mic-select')) $('mic-select').value = '';
    if ($('cam-select')) $('cam-select').value = '';
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: mitMikro ? true : false,
        video: mitKamera ? bildWunsch() : false,
      });
    } catch (err2) {
      return await getrenntVersuchen(err2, mitMikro ? true : false, mitKamera ? bildWunsch() : false);
    }
  }
}

/* Kamera und Mikrofon einzeln anfordern: so bleibt der Anruf nutzbar, auch wenn
 * Android nur ein Gerät freigibt. Fehlername + Systemtext wandern in teilFehler. */
async function getrenntVersuchen(origFehler, audioWunsch, videoWunsch) {
  /* Jeden kombinierten Fehlschlag einzeln nachprüfen (egal welcher Name) — nur wenn
   * eines der beiden Geräte ohnehin nicht angefragt war, gibt es nichts zu trennen. */
  if (!audioWunsch || !videoWunsch) throw origFehler;
  let ton = null, bild = null, tonFehler = null, bildFehler = null;
  try { ton = await navigator.mediaDevices.getUserMedia({ audio: audioWunsch, video: false }); }
  catch (e) { tonFehler = e; }
  try { bild = await navigator.mediaDevices.getUserMedia({ audio: false, video: videoWunsch }); }
  catch (e) { bildFehler = e; }
  if (!ton && !bild) throw (bildFehler || tonFehler || origFehler);
  const tracks = [...(ton ? ton.getTracks() : []), ...(bild ? bild.getTracks() : [])];
  state.call.teilFehler = {
    audio: tonFehler ? (tonFehler.name || 'Fehler') : null,
    video: bildFehler ? (bildFehler.name || 'Fehler') : null,
    audioText: tonFehler ? String(tonFehler.message || '') : '',
    videoText: bildFehler ? String(bildFehler.message || '') : '',
  };
  return new MediaStream(tracks);
}

/* Medien SOFORT im Klick holen — nicht erst nach einem await/fetch. Chrome (Android)
 * verwirft die Nutzeraktivierung sonst und verweigert mit NotAllowedError ohne Dialog. */
function starteMedienVorab(mitKamera, mitMikro) {
  stoppeAlteMedien();
  const p = getCallStream(mitKamera, mitMikro);
  p.catch(() => { /* Fehler wird in startCall ausgewertet */ });
  return p;
}

/* Ausgabe (Lautsprecher/Kopfhörer) auf alle Kacheln legen und merken.
 * setSinkId gibt es nur in Chrome/Edge — sonst bleibt das Feld versteckt. */
async function wendeAusgabegeraetAn(deviceId) {
  storeDevice('audiooutput', deviceId || '');
  const videos = [...document.querySelectorAll('.video-tile video')];
  let fehler = null;
  for (const v of videos) {
    if (typeof v.setSinkId !== 'function') continue;
    try { await v.setSinkId(deviceId || ''); } catch (e) { fehler = e; }
  }
  if (fehler) infoBar('Ausgabegerät ließ sich nicht umstellen (' + (fehler.name || 'Fehler') + ') — bitte im Browser erlauben.', 12000, 'warn');
}
if ($('out-select')) $('out-select').onchange = () => wendeAusgabegeraetAn($('out-select').value);
/* Neue Kachel übernimmt die gemerkte Ausgabe */
function ausgabeAufKachel(video) {
  const id = storedDevice('audiooutput');
  if (!id || !video || typeof video.setSinkId !== 'function') return;
  video.setSinkId(id).catch(() => { /* z. B. Gerät weg — Standard bleibt */ });
}

async function switchDevice(kind, deviceId) {
  if (!state.call.active || !state.call.rawStream) {
    storeDevice(kind, deviceId);   /* außerhalb eines Anrufs nur merken — gilt beim Anrufstart */
    return;
  }
  const constraints = kind === 'audio'
    ? { audio: deviceId ? { deviceId: { exact: deviceId } } : true }
    : { video: deviceId ? { deviceId: { exact: deviceId } } : true };
  let s;
  try { s = await navigator.mediaDevices.getUserMedia(constraints); }
  catch (err) { alert('Gerät konnte nicht geöffnet werden: ' + err.message); refreshDevices(); return; }
  const newTrack = kind === 'audio' ? s.getAudioTracks()[0] : s.getVideoTracks()[0];
  if (!newTrack) { refreshDevices(); return; }
  try { storeDevice(kind, (newTrack.getSettings && newTrack.getSettings().deviceId) || deviceId); } catch (e) { /* ignore */ }

  const olds = kind === 'audio' ? state.call.rawStream.getAudioTracks() : state.call.rawStream.getVideoTracks();
  olds.forEach((t) => {
    try { state.call.rawStream.removeTrack(t); } catch (e) { /* ignore */ }
    try { if (state.call.localStream) state.call.localStream.removeTrack(t); } catch (e) { /* ignore */ }
    try { t.stop(); } catch (e) { /* ignore */ }
  });
  state.call.rawStream.addTrack(newTrack);

  if (kind === 'audio') {
    state.call.localStream.addTrack(newTrack);
    newTrack.enabled = state.call.micOn;
    state.call.peers.forEach((peer) => {
      const sender = peer.pc.getSenders().find((x) => x.track && x.track.kind === 'audio');
      if (sender) sender.replaceTrack(newTrack).catch(() => {});
    });
    unwatchAudio('self');
    watchAudio('self', state.call.localStream, $('tile-self'));
  } else {
    /* Neues Kamerabild: erst schwarz, dann Filter anwenden, dann freigeben */
    stopBgPipeline();
    holdBlack();
    const mode = ($('bg-mode') && $('bg-mode').value) || 'blur';
    if (mode === 'none') applyVideoTrack(newTrack);
    else setBackground(mode, true);
  }
  refreshDevices();
}

if ($('mic-select')) $('mic-select').onchange = (e) => switchDevice('audio', e.target.value);
if ($('cam-select')) $('cam-select').onchange = (e) => switchDevice('video', e.target.value);
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', refreshDevices);
}

/* Berechtigungs-Zustand für Kamera/Mikrofon ermitteln (soweit der Browser das meldet).
 * 'prompt' = der Browser fragt beim nächsten Zugriff selbst; 'denied' = nur über die
 * Browser-Einstellungen wieder freizugeben. */
/* Geräteauswahl rot markieren, wenn kein Zugriff auf Kamera/Mikrofon möglich ist. */
function markiereGeraeteFehler(an) {
  ['mic-select', 'cam-select'].forEach((id) => {
    const e = $(id);
    if (e) e.classList.toggle('fehler', !!an);
  });
}

/* Fehler beim Anrufstart groß und unübersehbar anzeigen (wichtig auf Handys). */
function zeigeAnrufFehler(text, zusatzText, zusatzAktion, kompakt) {
  const grid = $('video-grid');
  if (!grid) return;
  grid.innerHTML = '';   /* nur Leeren, kein Fremdinhalt */
  const box = el('div', 'call-error' + (kompakt ? ' kompakt' : ''));
  box.appendChild(el('div', 'call-error-text', text));
  const reihe = el('div', 'modal-row');
  const b = el('button', 'btn primary', zusatzText || 'Erneut versuchen');
  b.type = 'button';
  b.onclick = () => { box.remove(); if (zusatzAktion) zusatzAktion(); else startCall(); };
  reihe.appendChild(b);
  if (zusatzAktion) {
    const b2 = el('button', 'btn', 'Wieder versuchen');
    b2.type = 'button';
    b2.onclick = () => { box.remove(); startCall(); };
    reihe.appendChild(b2);
  }
  box.appendChild(reihe);
  grid.appendChild(box);
  if (KLEINES_GERAET) setMobilePanel('meeting');
}

/* Teilnehmen OHNE eigene Kamera/Mikrofon — man sieht und hört dann nur zu. */
async function joinOhneMedien() {
  if (!state.currentRoom || state.call.active) return;
  state.call.rawStream = null;
  state.call.localStream = new MediaStream();   /* leer: wir senden nichts */
  state.call.micOn = false;
  state.call.camOn = false;
  state.call.ohneMedien = true;
  state.call.active = true;
  if (!$('tile-self')) createTile('self', state.me.name + ' (ich)');
  showTileAvatar('self', state.me.id, state.me.name, true);
  if ($('join-call-btn')) $('join-call-btn').classList.add('hidden');
  $('in-call-controls').classList.remove('hidden');
  if (KLEINES_GERAET) setMobilePanel('meeting');
  setToggle($('mic-btn'), false);
  setToggle($('cam-btn'), false);
  /* Sammelknopf passend setzen (nur rot, wenn wirklich beide Geräte aus sind). */
  avStandAnpassen();
  mikroZustandMelden(false);
  /* Ohne Bild gibt es nichts zu spiegeln -> auch rot. */
  state.mirror = false;
  if ($('mirror-btn')) setToggle($('mirror-btn'), false);
  applyMirror();
  state.call.roomId = state.currentRoom ? state.currentRoom.id : null;
  wsSend({ type: 'call-join', room_id: state.currentRoom.id });
  updateParticipants();
  qualitaetAnwenden();   /* Bitrate/Bildrate für die Verbindung setzen */
  showToast('Du bist ohne Kamera/Mikrofon dabei — Bild und Ton der anderen kommen an.');
}

/* Hintergrund im laufenden Meeting umschalten (Handy: Knopf in der Leiste). */
function oeffneHintergrundDialog() {
  const box = el('div');
  box.appendChild(el('div', 'beitritt-hinweis', 'Hintergrund für dein Kamerabild. Änderungen gelten sofort.'));

  const row = el('div', 'beitritt-zeile');
  row.appendChild(el('span', 'beitritt-titel', 'Filter'));
  const sel = el('select', 'role-select');
  sel.id = 'dlg-bg-mode';
  if ($('bg-mode')) {
    [...$('bg-mode').options].forEach((o) => {
      const n = document.createElement('option');
      n.value = o.value; n.textContent = o.textContent;
      sel.appendChild(n);
    });
    sel.value = $('bg-mode').value;
  }
  row.appendChild(sel);
  box.appendChild(row);

  const colorRow = el('div', 'beitritt-zeile');
  colorRow.appendChild(el('span', 'beitritt-titel', 'Farbe'));
  const color = document.createElement('input');
  color.type = 'color';
  color.value = BG.color;
  colorRow.appendChild(color);
  /* Kleine Option direkt an der Farbe: leichter Verlauf hell → dunkel. */
  const gradLabel = document.createElement('label');
  gradLabel.className = 'beitritt-label';
  gradLabel.title = 'Leichter Verlauf von hell nach dunkel in der gewählten Farbe';
  const gradCb = document.createElement('input');
  gradCb.type = 'checkbox';
  gradCb.checked = !!BG.verlauf;
  gradCb.onchange = () => { setzeVerlauf(gradCb.checked); };
  gradLabel.appendChild(gradCb);
  gradLabel.appendChild(el('span', null, 'Leichter Verlauf (hell → dunkel)'));
  colorRow.appendChild(gradLabel);
  box.appendChild(colorRow);

  const bildRow = el('div', 'beitritt-zeile');
  bildRow.appendChild(el('span', 'beitritt-titel', 'Bild'));
  const bildBtn = el('button', 'btn', 'Bilddatei wählen');
  bildBtn.type = 'button';
  bildBtn.onclick = () => { if ($('bg-file')) $('bg-file').click(); };
  bildRow.appendChild(bildBtn);
  box.appendChild(bildRow);

  const zeigeZeilen = () => {
    colorRow.classList.toggle('hidden', sel.value !== 'color');
    bildRow.classList.toggle('hidden', sel.value !== 'image');
  };
  sel.onchange = async () => {
    zeigeZeilen();
    if ($('bg-mode')) $('bg-mode').value = sel.value;
    await onBgModeChange();
  };
  color.oninput = () => {
    BG.color = color.value;
    try { localStorage.setItem('teaming.bgcolor', BG.color); } catch (e) { /* ignore */ }
    if (BG.mode === 'color') renderStaticBg();
  };
  zeigeZeilen();

  const fertig = el('div', 'modal-row beitritt-knoepfe');
  const labBtn = el('button', 'btn ghost', '🧪 Filter-Labor');
  labBtn.type = 'button';
  labBtn.title = 'Temporär: Filter-Optionen einzeln ausprobieren';
  labBtn.onclick = () => { const b = $('lab'); if (b) b.classList.remove('hidden'); };
  fertig.appendChild(labBtn);
  const ok = el('button', 'btn primary', 'Fertig');
  ok.type = 'button';
  ok.onclick = () => closeModal();
  fertig.appendChild(ok);
  box.appendChild(fertig);
  openModal('Hintergrund', box);
}
if ($('bg-btn')) $('bg-btn').onclick = oeffneHintergrundDialog;

/* Übertragungsqualität anwenden: Bitrate/Bildrate der Videospur sofort,
 * Filter-Ausgabe über einen kurzen Neustart der Pipeline. */
/* Nur die Bitrate/Bildrate der laufenden Verbindungen setzen (kein Pipeline-Neustart). */
function setzeBitrate() {
  const q = qual();
  state.call.peers.forEach((peer) => {
    const sender = videoSender(peer);
    if (!sender || typeof sender.setParameters !== 'function') return;
    try {
      const p = sender.getParameters();
      p.encodings = (p.encodings && p.encodings.length) ? p.encodings : [{}];
      p.encodings[0].maxBitrate = q.bitrate;
      p.encodings[0].maxFramerate = q.fps;
      sender.setParameters(p);
    } catch (e) { /* Browser unterstützt das nicht — dann bleibt es beim Standard */ }
  });
}

async function qualitaetAnwenden() {
  setzeBitrate();
  if (BG.running && BG.mode !== 'none') {
    const modus = BG.mode;
    zeigeWartezustand(true);           /* solange neu gebaut wird: Dummy */
    stopBgPipeline();
    BG.mode = modus;
    try {
      await startBgPipeline();
      if (BG.outStream) applyVideoTrack(BG.outStream.getVideoTracks()[0]);
    } catch (e) { console.warn('Qualitätswechsel fehlgeschlagen:', e); }
  }
}
/* Wird am Ende des Skripts aufgerufen (QUAL_PRESETS/BG_LIGHT sind erst dann fertig). */
function initQualitaetSelect() {
  const sel = $('quality-select');
  if (!sel) return;
  sel.value = qualStufe();
  sel.onchange = async () => {
    try { localStorage.setItem(QUAL_KEY, sel.value); } catch (e) { /* ignore */ }
    await qualitaetAnwenden();
  };
}

/* Freigabe-Status des Mikrofons (soweit der Browser ihn meldet). */
async function mikroStatus() {
  try {
    if (!navigator.permissions || !navigator.permissions.query) return 'unbekannt';
    const p = await navigator.permissions.query({ name: 'microphone' });
    return p.state;   /* 'granted' | 'prompt' | 'denied' */
  } catch (e) { return 'unbekannt'; }
}

/* Was bei einem Mikrofon-Fehler zu tun ist — auf dem Handy entscheidet fast immer
 * die Android-Berechtigung der Chrome-App, nicht die Website-Einstellung. */
function koerperMikroHinweis(name) {
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Kein Mikrofonzugriff (' + name + '). Auf dem Handy: Android-Einstellungen → Apps → Chrome → Berechtigungen → Mikrofon auf „Nur während der Nutzung zulassen"; zusätzlich im Schnellmenü prüfen, ob „Mikrofonzugriff" eingeschaltet ist. Danach hier den Mikrofon-Knopf antippen.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Mikrofon ist belegt (' + name + ') — eine andere App hält es. Diese schließen und den Mikrofon-Knopf erneut antippen.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'Kein Mikrofon gefunden — bitte ein Mikrofon anschließen bzw. freigeben.';
  }
  return 'Mikrofon nicht verfügbar (' + name + ').';
}

/* Wachhund für die eigene Tonspur: Android schaltet das Mikrofon gern still, ohne
 * dass ein 'mute'-Ereignis bei uns ankommt (oder es kommt, bevor wir zuhören).
 * Deshalb regelmäßig prüfen statt nur auf Ereignisse zu warten. */
let mikroWache = 0;
function starteMikroUeberwachung() {
  if (mikroWache) clearInterval(mikroWache);
  mikroWache = setInterval(() => {
    if (!state.call.active) { clearInterval(mikroWache); mikroWache = 0; return; }
    if (state.call.mikNachholen) return;             /* läuft schon */
    if (state.call.mikVerweigert) return;            /* verweigert: nur auf ausdrücklichen Klick erneut */
    if (!state.call.micOn) return;                   /* vom Nutzer bewusst ausgeschaltet */
    const t = state.call.localStream && state.call.localStream.getAudioTracks()[0];
    const kaputt = !t || t.readyState !== 'live' || t.muted;
    if (kaputt) {
      const grund = !t ? 'keine Tonspur' : (t.readyState !== 'live' ? 'Spur ' + t.readyState : 'Spur stumm');
      mikroStatus().then((st) => {
        if (st === 'granted') mikNachholen('Wachhund: ' + grund);
        else {
          /* Ohne Freigabe darf nur ein Klick fragen — sonst blockt der Browser dauerhaft. */
          stoppeMikroUeberwachung();
          infoBar('Mikrofon ist aus (' + grund + '). Bitte den Mikrofon-Knopf antippen und die Abfrage bestätigen.', 20000, 'warn');
        }
      });
    }
  }, 2000);
}
function stoppeMikroUeberwachung() {
  if (mikroWache) { clearInterval(mikroWache); mikroWache = 0; }
}

/* Mikrofon im Klick anfordern und das Ergebnis in den Anruf einhängen.
 * Die getUserMedia-Anfrage entsteht SYNCHRON im Klick-Handler — nur so fragt
 * Chrome/Android überhaupt nach der Freigabe. */
function micNeuAnfordern(grund) {
  if (!state.call.active) return Promise.resolve(false);
  let anfrage;
  try {
    anfrage = navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  } catch (e) {
    return Promise.resolve(false);
  }
  return mikNachholen(grund, anfrage);
}

/* Mikrofon erneut holen und in den laufenden Anruf einhängen.
 * Ursache auf Android: nach getrennten Anfragen (Ton, dann Bild) bleibt die Tonspur
 * stumm oder endet — der Anruf läuft, aber es wird nichts übertragen. */
async function mikNachholen(grund, anfrage) {
  if (!state.call.active) return false;
  /* Läuft schon eine Abfrage, nicht still schlucken: sagen, dass bestätigt werden muss.
   * Hängt eine Abfrage länger als 25 s (z. B. unbemerkt offener Dialog), freigeben —
   * sonst wäre der Mikrofon-Knopf dauerhaft wirkungslos. */
  if (state.call.mikNachholen && Date.now() - (state.call.mikSeit || 0) < 25000) {
    showToast('Mikrofon-Abfrage läuft — bitte im Browser bestätigen.');
    return false;
  }
  state.call.mikNachholen = true;
  state.call.mikSeit = Date.now();
  try {
    const s = await (anfrage || navigator.mediaDevices.getUserMedia({ audio: true, video: false }));
    const track = s.getAudioTracks()[0];
    if (!track) throw new Error('kein Mikrofonzugriff');
    if (!state.call.localStream) state.call.localStream = new MediaStream();
    const ls = state.call.localStream;
    state.call.ohneMedien = false;   /* wir senden jetzt wieder etwas */
    /* Alte, unbrauchbare Tonspuren entfernen (sonst hängen zwei im Anruf). */
    ls.getAudioTracks().forEach((t) => {
      if (t === track) return;
      try { ls.removeTrack(t); t.stop(); } catch (e) { /* ignore */ }
    });
    ls.addTrack(track);
    state.call.micOn = true;
    track.enabled = true;
    setToggle($('mic-btn'), true);
    $('mic-btn').classList.remove('off');
    $('mic-btn').classList.remove('fehler');
    hideTileNotice('self');
    $('mic-btn').title = 'Mikrofon aus-/einschalten';
    avStandAnpassen();
    const nachverhandeln = [];
    state.call.peers.forEach((peer, id) => {
      const sender = peer.pc.getSenders().find((x) => x.track && x.track.kind === 'audio');
      if (sender) sender.replaceTrack(track).catch(() => {});
      else {
        /* Es gab noch keine Tonspur-Zeile: neue Spur anhängen und die Verbindung
         * neu verhandeln — sonst käme sie beim Gegenüber nie an. */
        peer.pc.addTrack(track, ls);
        nachverhandeln.push(id);
      }
    });
    /* Pegelanzeige auf die NEUE Spur umhängen — watchAudio kehrt bei vorhandenem
     * Eintrag sofort zurück und würde sonst weiter die tote Spur messen (Knopf
     * zeigt dann keinen Pegel, obwohl das Mikrofon läuft). */
    unwatchAudio('self');
    watchAudio('self', s, $('tile-self'));
    if (state.call.rawStream) {
      state.call.rawStream.getAudioTracks().forEach((t) => { if (t !== track) { try { state.call.rawStream.removeTrack(t); t.stop(); } catch (e) { /* ignore */ } } });
      state.call.rawStream.addTrack(track);
    }
    for (const id of nachverhandeln) offerTo(id, state.call.remoteInfo.get(id) || ('Nutzer ' + id));

    state.call.mikVerweigert = false;
    starteMikroUeberwachung();
    mikroZustandMelden(true);
    console.warn('Mikrofon nachgeholt:', grund);
    return true;
  } catch (err) {
    const name = (err && err.name) || 'Fehler';
    /* Wichtig: NICHT automatisch weiterprobieren. Android/Chrome merkt sich die
     * Ablehnung — wiederholte Aufrufe ohne Klick fragen nie wieder nach dem Zugriff. */
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      state.call.mikVerweigert = true;
      stoppeMikroUeberwachung();
    }
    const st = await mikroStatus();
    const zusatz = st === 'denied'
      ? ' Der Browser hat die Freigabe für diese Adresse blockiert (Status: denied) und fragt deshalb nicht mehr. So lösen: Symbol links in der Adresszeile (Schloss/Schalter) → Berechtigungen → Mikrofon auf „Zulassen" bzw. „Zurücksetzen", danach Seite neu laden.'
      : st === 'prompt'
        ? ' Der Browser müsste fragen (Status: prompt) — beim nächsten Klick im Dialog „Zulassen" wählen. Erscheint kein Dialog, die Berechtigung über das Symbol links in der Adresszeile zurücksetzen.'
        : '';
    infoBar(koerperMikroHinweis(name) + zusatz, 30000, 'warn');
    window.__letzterFehler = 'Mikrofon: ' + name + ' — ' + ((err && err.message) || '');
    /* Knopf sichtbar markieren: Klick darauf ist die einzige Chance auf eine Abfrage. */
    if ($('mic-btn')) {
      $('mic-btn').classList.add('fehler');
      $('mic-btn').title = 'Mikrofon nicht freigegeben — erneut versuchen (Klick fragt den Browser)';
    }
    /* Eigene Kachel: Knopf für einen frischen, isolierten Berechtigungs-Versuch.
     * Genau EIN Klick -> genau EINE Anfrage; so lässt sich prüfen, ob der Browser
     * überhaupt noch fragen darf (sonst blockt die gespeicherte Website-Einstellung). */
    if (state.call.active && $('tile-self')) {
      showTileNotice('self', 'Mikrofon nicht freigegeben (' + name + ').' +
        (st === 'denied' ? ' Der Browser hat die Freigabe für diese Adresse gespeichert blockiert.' : ''),
        'Mikrofon erneut anfragen', () => { hideTileNotice('self'); micNeuAnfordern('Knopf in der Fehleranzeige'); });
    }
    console.warn('Mikrofon-Nachholen fehlgeschlagen:', err);
    return false;
  } finally {
    state.call.mikNachholen = false;
  }
}

async function ensureMediaPermission() {
  /* Browser geben Kamera/Mikrofon nur in einem sicheren Kontext frei (https:// oder
   * localhost). Über http:// mit einer IP fragt das Handy deshalb GAR NICHT nach. */
  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return { state: 'insecure' };
  }
  if (!navigator.permissions || !navigator.permissions.query) return { state: 'unknown' };
  try {
    const [cam, mic] = await Promise.all([
      navigator.permissions.query({ name: 'camera' }),
      navigator.permissions.query({ name: 'microphone' }),
    ]);
    const st = (cam.state === 'denied' || mic.state === 'denied') ? 'denied'
      : (cam.state === 'granted' && mic.state === 'granted') ? 'granted' : 'prompt';
    return { state: st, camera: cam.state, microphone: mic.state };
  } catch (e) {
    return { state: 'unknown' };   /* z. B. Firefox/Safari: dann fragt getUserMedia selbst */
  }
}

/* Reste frueherer Streams beenden (Android erlaubt nur einen Kamera-Stream). */
function stoppeAlteMedien() {
  [state.call.localStream, state.call.rawStream].forEach((st) => {
    if (!st) return;
    st.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* ignore */ } });
  });
  state.call.localStream = null;
  state.call.rawStream = null;
}

async function startCall(opts) {
  const mitKamera = !(opts && opts.withCam === false);
  const mitMikro = !(opts && opts.withMic === false);
  if (!state.currentRoom) return alert('Erst einen Raum wählen.');
  if (state.call.active) return;

  /* Nur SYNCHRONE Vorprüfung — sie kostet keine Nutzeraktivierung. */
  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const text = 'Kamera und Mikrofon brauchen eine sichere Verbindung (https). Über http:// mit einer IP-Adresse fragt der Browser nicht nach der Freigabe — dafür bitte die App über https aufrufen.';
    window.__permStand = 'unsicherer Kontext';
    showToast(text);
    infoBar('Kamera und Mikrofon brauchen https — bitte die App über https aufrufen.', 12000, 'warn');
    zeigeAnrufFehler(text);
    return;
  }

  /* WICHTIG: getUserMedia SOFORT im Klick aufrufen. Chrome verlangt für die
   * Freigabe-Abfrage eine „transiente Nutzeraktivierung" aus diesem Klick; ein
   * await davor (z. B. eine Berechtigungsabfrage) kann sie verbrauchen — dann
   * verweigert Chrome OHNE Dialog mit NotAllowedError („Permission denied"). */
  /* bewusst kein Hinweistext — der Browser fragt selbst */
  /* Android gibt nur EINEN Kamera-Stream frei: Reste eines früheren Versuchs zuerst
   * beenden, sonst scheitert der neue Aufruf sofort mit NotReadableError. */
  stoppeAlteMedien();
  let stream;
  try {
    /* vorab: Medien wurden schon im Klick geholt (Beitritts-Dialog) — sonst jetzt. */
    stream = (opts && opts.vorab) ? await opts.vorab : await getCallStream(mitKamera, mitMikro);
  } catch (err) {
    /* Berechtigungen verständlich melden (v. a. auf Handys der häufigste Fall) */
    const name = (err && err.name) || '';
    let text;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      text = 'Kamera/Mikrofon sind nicht freigegeben. Bitte im Browser für diese Seite erlauben und es erneut versuchen.';
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      text = 'Kein Mikrofon und keine Kamera gefunden — bitte ein Gerät anschließen bzw. freigeben.';
    } else if (name === 'NotReadableError' || name === 'TrackStartError') {
      text = 'Kamera oder Mikrofon wird gerade von einem anderen Programm benutzt (Android erlaubt nur einen Kamera-Zugriff gleichzeitig — andere App/Tab schließen). Bitte dort schließen und erneut versuchen.';
    } else {
      text = 'Kamera/Mikrofon nicht verfügbar: ' + ((err && err.message) || name || 'unbekannter Fehler');
    }
    window.__letzterFehler = name + ': ' + ((err && err.message) || '');
    /* Fehlercode immer mit anzeigen — auf dem Handy gibt es keine Konsole, und der
     * Code (NotAllowedError / NotReadableError / OverconstrainedError) sagt genau,
     * ob Android, Chrome oder die Website-Einstellung blockt. */
    const code = name || 'unbekannt';
    text += '\n\nFehlercode: ' + code;
    markiereGeraeteFehler(true);   /* Geräteauswahl rot = kein Zugriff */
    infoBar('Kein Zugriff auf Kamera/Mikrofon (' + code + ') — du nimmst ohne eigene Kamera und ohne Mikrofon teil.', 15000, 'warn');
    zeigeAnrufFehler(text + '\n\nDu nimmst trotzdem teil — ohne eigene Kamera und ohne Mikrofon.',
      'Kamera erneut versuchen', () => { markiereGeraeteFehler(false); leaveCall(); startCall(); }, true);
    showToast(text);
    await joinOhneMedien();        /* automatisch teilnehmen (nur zuhören/zuschauen) */
    return;
  }

  state.call.rawStream = stream;
  /* Kamera und Mikrofon können getrennt gesperrt sein: was fehlt, wird ehrlich
   * gemeldet statt den ganzen Anruf scheitern zu lassen. */
  const hatBild = stream.getVideoTracks().length > 0;
  const hatTon = stream.getAudioTracks().length > 0;
  /* Eigener Stream-Container für die effektive Spur, damit das echte Kamerabild in
   * rawStream unangetastet bleibt (sonst zerstört der Hintergrund-Effekt die Kamera).
   * Start: nur Audio + SCHWARZES Bild — das Kamerabild wird erst freigegeben, wenn der
   * Hintergrundfilter erfolgreich angewendet wurde. */
  state.call.localStream = new MediaStream([...stream.getAudioTracks(), ...(hatBild ? [blackTrack()] : [])]);
  state.call.micOn = hatTon;
  state.call.camOn = hatBild;
  state.call.active = true;
  if (state.call.teilFehler) {
    const f = state.call.teilFehler;
    const teile = [];
    if (f.audio) teile.push('Mikrofon: ' + f.audio + (f.audioText ? ' — ' + f.audioText : ''));
    if (f.video) teile.push('Kamera: ' + f.video + (f.videoText ? ' — ' + f.videoText : ''));
    infoBar('Ein Gerät ist gesperrt (' + teile.join(' · ') + '). Du nimmst ohne dieses Gerät teil — Details in der Anruf-Fehleranzeige.', 20000, 'warn');
    if (f.audio && $('mic-btn')) {
      $('mic-btn').classList.add('fehler');
      $('mic-btn').title = 'Mikrofon nicht freigegeben — erneut versuchen (Klick fragt den Browser)';
    }
    window.__letzterFehler = teile.join(' | ');
  }
  bgHint('');
  /* Zusatzinfos nachgelagert (nur Anzeige/Diagnose, kein Einfluss auf die Freigabe) */
  ensureMediaPermission().then((p) => {
    window.__permStand = p.state + ' | Kamera:' + (p.camera || '?') + ' Mikrofon:' + (p.microphone || '?');
  }).catch(() => { /* ignore */ });
  initSystemActivity();   /* systemweite Aktivitätserkennung (Chrome/Edge) */
  markiereGeraeteFehler(false);   /* Zugriff hat geklappt */

  if ($('join-call-btn')) $('join-call-btn').classList.add('hidden');
  $('in-call-controls').classList.remove('hidden');
  if (KLEINES_GERAET) setMobilePanel('meeting');   /* sonst läuft der Anruf im verdeckten Bereich */
  if ($('bg-file')) $('bg-file').value = '';
  $('bg-hint').classList.add('hidden');
  BG.mode = 'none';
  setToggle($('mic-btn'), state.call.micOn);
  setToggle($('cam-btn'), state.call.camOn);
  avStandAnpassen();
  setToggle($('screen-btn'), false);
  if (!$('tile-self')) createTile('self', state.me.name + ' (ich)');
  attachStream('self', state.call.localStream);
  updateSelfTileVisual();
  if (state.call.mikHinweis) {
    state.call.mikHinweis = false;
    showTileNotice('self', 'Mikrofon ist nicht freigegeben. Tippe auf den Knopf — der Browser fragt dann nach dem Zugriff.',
      'Mikrofon anfragen', () => { hideTileNotice('self'); micNeuAnfordern('Knopf in der Fehleranzeige'); });
  }
  setToggle($('mirror-btn'), state.mirror);
  applyMirror();
  watchAudio('self', stream, $('tile-self'));
  refreshDevices();   /* Gerätelisten jetzt gefüllt (Berechtigung liegt vor) */
  if (storedDevice('audiooutput')) wendeAusgabegeraetAn(storedDevice('audiooutput'));

  /* Mikrofon-Selbstheilung: Android kann die Tonspur stillschweigend verlieren
   * (z. B. bei zwei getrennten getUserMedia-Aufrufen). Dann nachfassen, statt
   * stumm dabeizusitzen — erkennbar daran, dass der Mic-Knopf keinen Pegel zeigt. */
  const tonspur = state.call.localStream.getAudioTracks()[0];
  if (!tonspur) {
    /* Kein Ton beim Start: NICHT automatisch nachfordern — Chrome fragt nur nach
     * einer echten Nutzeraktion. Der Mikrofon-Knopf ist dafür da. */
    state.call.mikVerweigert = true;
    if ($('mic-btn')) {
      $('mic-btn').classList.add('fehler');
      $('mic-btn').title = 'Mikrofon nicht freigegeben — antippen, dann fragt der Browser';
    }
    infoBar('Kein Mikrofon freigegeben — Mikrofon-Knopf antippen, dann fragt der Browser nach dem Zugriff.', 25000, 'warn');
    /* Hinweis auf der eigenen Kachel wird gleich nach dem Anlegen gezeigt. */
    state.call.mikHinweis = true;
  } else {
    tonspur.addEventListener('mute', () => {
      setTimeout(() => { if (state.call.active && tonspur.muted) mikNachholen('Tonspur wurde stummgeschaltet'); }, 1200);
    });
    tonspur.addEventListener('ended', () => {
      if (state.call.active) mikNachholen('Tonspur wurde beendet');
    });
  }
  starteMikroUeberwachung();

  /* Beim Beitritt gewünschter Zustand von Kamera/Mikrofon */
  if (!mitMikro && state.call.micOn) toggleMic();
  if (!mitKamera && state.call.camOn) toggleCam();

  const filterGewaehlt = ($('bg-mode') && $('bg-mode').value) || 'none';
  if (filterGewaehlt !== 'none') zeigeWartezustand(true);   /* erst Dummy, dann Filterbild */

  state.call.roomId = state.currentRoom ? state.currentRoom.id : null;
  wsSend({ type: 'call-join', room_id: state.currentRoom.id });
  updateParticipants();

  /* Hintergrund-Einstellung anwenden — Standard ist „Weichzeichnen" */
  applySelectedBackground();
}

function applySelectedBackground() {
  if (state.call.ohneMedien || !state.call.camOn || !cameraTrack()) return;   /* ohne Kamera nichts zu filtern */
  const mode = ($('bg-mode') && $('bg-mode').value) || 'blur';
  setBackground(mode, true);
}

function setToggle(btn, on) {
  btn.classList.toggle('on', on);
  btn.classList.toggle('off', !on);
}

/* Teilen-Ansicht: Der geteilte Inhalt liegt in einer EIGENEN Bühne über den
 * Kacheln; die Kamerakacheln bleiben unverändert stehen. (Früher wanderte die
 * Kachel des Teilenden selbst auf die Bühne — dadurch ging dessen Kamerabild
 * beim Teilen verloren.) */
function applyShareLayout() { updateBuehne(); }

/* Bühne (geteilter Bildschirm): ein eigenes, größenverstellbares Fenster. */
function buehneVideospur() { return $('share-stage-video'); }
function updateBuehne() {
  const stage = $('share-stage');
  if (!stage) return;
  const v = buehneVideospur();
  const panel = document.querySelector('.layout > .call-panel');
  const stop = $('share-stop-btn');
  const self = !!(state.call && state.call.screenStream);
  const remote = !self && !!state.shareUser;
  if (!self && !remote) {
    stage.classList.add('hidden');
    if (panel) panel.classList.remove('teilt');
    if (v) { try { v.srcObject = null; } catch (e) { /* ignore */ } }
    hideShareBanner();
    updatePip();
    return;
  }
  stage.classList.remove('hidden');
  /* Panel-Layout umschalten: Kacheln als Leiste oben, Bühne darunter groß. */
  if (panel) panel.classList.add('teilt');
  if (self) {
    if (v && v.srcObject !== state.call.screenStream) { v.srcObject = state.call.screenStream; v.play().catch(() => {}); }
    showShareBanner(shareLabel(state.call.screenStream));
    if (stop) stop.classList.remove('hidden');
  } else {
    const strm = state.call.screenRemoteStream;
    if (v && strm && v.srcObject !== strm) { v.srcObject = strm; v.play().catch(() => {}); }
    /* Beschriftung bewusst NICHT im Fenster (kostete Höhe) — hier in der
     * Hinweisleiste darüber; „Teilen beenden" gibt es nur für den Teilenden. */
    showShareBanner('🖥️ ' + ((state.shareUser && state.shareUser.name) || 'Ein Teilnehmer') + ' teilt den Bildschirm');
    if (stop) stop.classList.add('hidden');
  }
  updatePip();
}

/* Kamera des Teilenden im Vollbild: kleines, frei verschiebbares Fenster.
 * Quelle ist der Kamerastream des Teilenden (eigene Kamera bzw. dessen Kachel). */
function updatePip() {
  const stage = $('share-stage');
  const pip = $('share-pip');
  const v = $('share-pip-video');
  const lab = $('share-pip-label');
  if (!stage || !pip || !v) return;
  const teilt = !!(state.call && state.call.screenStream) || !!state.shareUser;
  const an = stage.classList.contains('maximized') && teilt;
  if (!an) { pip.classList.add('hidden'); if (v.srcObject) { try { v.srcObject = null; } catch (e) { /* ignore */ } } return; }
  let strm = null, name = '';
  if (state.call.screenStream) {
    strm = state.call.localStream;
    name = (state.me ? state.me.name : 'Du') + ' (ich)';
  } else if (state.shareUser) {
    const t = $('tile-' + state.shareUser.id);
    const tv = t && t.querySelector('video');
    strm = tv ? tv.srcObject : null;
    name = state.shareUser.name || 'Teilender';
  }
  if (strm && v.srcObject !== strm) { v.srcObject = strm; v.play().catch(() => {}); }
  if (lab) lab.textContent = name;
  pip.classList.remove('hidden');
}

/* Ziehen (Maus/Finger) innerhalb der Bühne; Position wird begrenzt. */
function initPipDrag() {
  const pip = $('share-pip');
  const stage = $('share-stage');
  if (!pip || !stage) return;
  let drag = null;
  pip.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    const r = pip.getBoundingClientRect();
    drag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top };
    pip.classList.add('dragging');
    try { pip.setPointerCapture(ev.pointerId); } catch (e) { /* synthetisch/kein Zeiger */ }
  });
  pip.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const b = stage.getBoundingClientRect();
    const w = pip.offsetWidth, h = pip.offsetHeight;
    const x = Math.min(Math.max(0, ev.clientX - drag.dx - b.left), Math.max(0, b.width - w));
    const y = Math.min(Math.max(0, ev.clientY - drag.dy - b.top), Math.max(0, b.height - h));
    pip.style.left = x + 'px';
    pip.style.top = y + 'px';
  });
  const ende = () => { drag = null; pip.classList.remove('dragging'); };
  pip.addEventListener('pointerup', ende);
  pip.addEventListener('pointercancel', ende);
}

function buehneMaxUmschalten() {
  const stage = $('share-stage');
  if (!stage) return;
  const max = !stage.classList.contains('maximized');
  /* Eine per Zieh-Griff gesetzte Höhe (Inline-Stil) würde „maximiert" überstimmen —
   * darum beim Maximieren parken und beim Zurückschalten wieder einsetzen. */
  if (max) { stage._hoeheVorMax = stage.style.height; stage.style.height = ''; }
  else if (stage._hoeheVorMax) { stage.style.height = stage._hoeheVorMax; stage._hoeheVorMax = ''; }
  stage.classList.toggle('maximized', max);
  const b = $('share-max-btn');
  if (b) { b.title = max ? 'Normalgröße' : 'Maximieren'; b.textContent = max ? '🗗' : '⛶'; b.setAttribute('aria-pressed', String(max)); }
  updatePip();
}

/* Doppelklick auf eine Kachel: groß über den Rest legen (erneut: zurück). */
function kachelMaxUmschalten(tile) {
  if (!tile) return;
  const an = !tile.classList.contains('tile-max');
  document.querySelectorAll('.video-tile.tile-max').forEach((t) => t.classList.remove('tile-max'));
  if (an) tile.classList.add('tile-max');
}

function initBuehne() {
  const stage = $('share-stage');
  const h = $('share-resize');
  if (!stage) return;
  if ($('share-max-btn')) $('share-max-btn').onclick = buehneMaxUmschalten;
  initPipDrag();
  /* Doppelklick auf das geteilte Bild maximiert ebenfalls. */
  const bild = $('share-stage-video');
  if (bild) bild.addEventListener('dblclick', buehneMaxUmschalten);
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (stage.classList.contains('maximized')) { buehneMaxUmschalten(); return; }
    const t = document.querySelector('.video-tile.tile-max');
    if (t) t.classList.remove('tile-max');
  });
  if (h) {
    h.addEventListener('mousedown', (ev) => {
      if (stage.classList.contains('maximized')) return;
      ev.preventDefault();
      const startY = ev.clientY;
      const startH = stage.getBoundingClientRect().height;
      const move = (e) => {
        const nh = Math.max(140, Math.min(window.innerHeight - 120, startH + (e.clientY - startY)));
        stage.style.height = nh + 'px';
      };
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        try { localStorage.setItem('teaming.stageH', String(Math.round(stage.getBoundingClientRect().height))); } catch (e2) { /* ignore */ }
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    const saved = Number(localStorage.getItem('teaming.stageH'));
    if (saved >= 140) stage.style.height = Math.min(saved, 900) + 'px';
    h.addEventListener('dblclick', () => { stage.style.height = ''; try { localStorage.removeItem('teaming.stageH'); } catch (e) { /* ignore */ } });
  }
}
initBuehne();

function createTile(userId, label) {
  const grid = $('video-grid');
  /* Kachel existiert schon (Avatar-Kachel aus der Teilnehmerliste)? Dann genau diese
   * weiterverwenden. Sonst hinge dieselbe Person zweimal im Bild (zwei Kacheln mit
   * gleicher ID: eine mit Initialen, eine mit Video). */
  const vorhanden = document.getElementById('tile-' + userId);
  if (vorhanden) {
    const video = vorhanden.querySelector('video');
    const lab = vorhanden.querySelector('.tile-label');
    if (lab && label) lab.textContent = label;
    return { tile: vorhanden, video, label: lab };
  }
  const hint = grid.querySelector('.empty-hint');
  if (hint) grid.innerHTML = '';
  const tile = document.createElement('div');
  tile.className = 'video-tile';
  tile.id = 'tile-' + userId;
  const video = document.createElement('video');
  video.autoplay = true; video.playsInline = true; video.muted = (userId === 'self');
  const lab = document.createElement('span');
  lab.className = 'tile-label'; lab.textContent = label;
  const lamp = document.createElement('span');
  lamp.className = 'tile-status s-offline';
  lamp.dataset.uid = String(userId === 'self' ? (state.me ? state.me.id : '') : userId);
  tile.appendChild(video); tile.appendChild(lab); tile.appendChild(lamp);
  /* Doppelklick maximiert die Kachel (erneut: zurück). */
  tile.title = 'Doppelklick: Kachel maximieren';
  tile.addEventListener('dblclick', (ev) => { ev.preventDefault(); kachelMaxUmschalten(tile); });
  ausgabeAufKachel(video);
  grid.appendChild(tile);
  updateStatusLamps();
  applyShareLayout();
  return { tile, video, label: lab };
}
/* Kacheln haben EIN einheitliches Format (4:3, siehe style.css). Quer- wie
 * Hochformat werden per object-fit: cover oben/unten beschnitten — sonst stünde
 * eine Handy-Kachel im Hochformat fast doppelt so hoch zwischen den anderen. */

function attachStream(userId, stream) {
  const el = $('tile-' + userId);
  if (el) { const v = el.querySelector('video'); if (v) v.srcObject = stream; }
}

/* Kachel-Ersatzbild: Initialen + Profilfarbe, wenn kein Kamerabild läuft. */
function showTileAvatar(tileId, uid, name, show) {
  const tile = $('tile-' + tileId);
  if (!tile || uid == null) return;
  let av = tile.querySelector('.tile-avatar');
  if (!av) {
    av = document.createElement('div');
    av.className = 'tile-avatar';
    tile.appendChild(av);
  }
  av.textContent = initials(name);
  const pair = AVATAR_COLORS[chatColorIndex('u' + uid)];
  av.style.background = pair[0];
  av.style.color = pair[1];
  av.classList.toggle('hidden', !show);
  tile.classList.toggle('cam-off', !!show);   /* Kamerabild ausblenden, Initialen zeigen */
}
function updateSelfTileVisual() {
  if (!state.me) return;
  /* Eigene Kachel zeigt IMMER den Kamerazustand — beim Teilen liegt der geteilte
   * Inhalt auf der Bühne, nicht in der eigenen Kachel. */
  showTileAvatar('self', state.me.id, state.me.name, !state.call.camOn || !!state.call.filterWartet);
}

function ensurePeer(userId, name) {
  let peer = state.call.peers.get(userId);
  if (peer) return peer;
  const pc = new RTCPeerConnection({ iceServers: ICE.servers });
  const tile = createTile(userId, name || ('Nutzer ' + userId));
  peer = { pc, tile: tile.tile, video: tile.video, label: tile.label };
  state.call.peers.set(userId, peer);

  const eigeneSpuren = state.call.localStream ? state.call.localStream.getTracks() : [];
  eigeneSpuren.forEach((t) => pc.addTrack(t, state.call.localStream));
  if (!eigeneSpuren.length) {
    /* Ohne eigene Kamera/Mikrofon: ausdrücklich NUR empfangen — sonst enthielte das
     * Angebot gar keine Video-/Audio-Zeile und es käme nichts an. */
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
  }
  if (state.call.screenStream) state.call.screenStream.getVideoTracks().forEach((t) => pc.addTrack(t, state.call.screenStream));

  pc.onicecandidate = (ev) => {
    if (ev.candidate) wsSend({ type: 'signal', room_id: state.currentRoom.id, target: userId, data: { kind: 'ice', candidate: ev.candidate } });
  };
  pc.ontrack = (ev) => {
    const kind = ev.track && ev.track.kind;
    const streamId = (ev.streams && ev.streams[0]) ? ev.streams[0].id : null;
    const sh = state.shareUser;
    /* Zweite Videospur = geteilter Bildschirm. Erkennung: entweder passt die
     * gemeldete Stream-Kennung, oder es ist eine weitere Videospur, obwohl die
     * Kamerakachel längst ein Bild hat (Kamera kommt immer zuerst). */
    const streamPasst = !!(sh && Number(sh.id) === Number(userId) && sh.streamId && streamId === sh.streamId);
    const istBuehne = kind === 'video' && (streamPasst || peer.tileHatVideo);
    if (istBuehne) {
      state.call.screenRemoteStream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);
      updateBuehne();
      return;
    }
    if (ev.streams && ev.streams[0]) { peer.video.srcObject = ev.streams[0]; }
    else {
      if (!peer.video.srcObject) peer.video.srcObject = new MediaStream();
      peer.video.srcObject.addTrack(ev.track);
    }
    peer.video.play().catch(() => {});
    if (kind === 'audio' && peer.video.srcObject) {
      watchAudio(userId, peer.video.srcObject, peer.tile);
    }
    /* Kamerabild des Gegenübers aus -> Initialen + Profilfarbe zeigen */
    if (kind === 'video') {
      peer.tileHatVideo = true;
      const vt = ev.track;
      const upd = () => showTileAvatar(userId, userId, peer.label ? peer.label.textContent : '', vt.muted);
      vt.addEventListener('mute', upd);
      vt.addEventListener('unmute', upd);
      upd();
    }
  };
  /* Neuer Peer während des Filter-Wartens: noch kein Kamerabild senden. */
  if (state.call.filterWartet) {
    const snd = videoSender(peer);
    if (snd) snd.replaceTrack(null).catch(() => {});
  }
  const pend = state.call.pendingIce.get(userId);
  if (pend) { pend.forEach((c) => pc.addIceCandidate(c).catch(() => {})); state.call.pendingIce.delete(userId); }
  return peer;
}

async function offerTo(userId, name) {
  const peer = ensurePeer(userId, name);
  try {
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    wsSend({ type: 'signal', room_id: state.currentRoom.id, target: userId, data: { kind: 'offer', sdp: peer.pc.localDescription } });
  } catch (err) { console.warn('offerTo failed', err); }
}

async function onSignal(from, data) {
  if (!state.call.active) return;
  const userId = from.id;
  if (from.name) state.call.remoteInfo.set(userId, from.name);
  const peer = ensurePeer(userId, from.name);
  try {
    if (data.kind === 'offer') {
      await peer.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      const answer = await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(answer);
      wsSend({ type: 'signal', room_id: state.currentRoom.id, target: userId, data: { kind: 'answer', sdp: peer.pc.localDescription } });
    } else if (data.kind === 'answer') {
      await peer.pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    } else if (data.kind === 'ice') {
      const cand = new RTCIceCandidate(data.candidate);
      if (peer.pc.remoteDescription && peer.pc.remoteDescription.type) await peer.pc.addIceCandidate(cand).catch(() => {});
      else {
        if (!state.call.pendingIce.has(userId)) state.call.pendingIce.set(userId, []);
        state.call.pendingIce.get(userId).push(cand);
      }
    }
  } catch (err) { console.warn('onSignal failed', err); }
}

function removePeer(userId) {
  const peer = state.call.peers.get(userId);
  unwatchAudio(userId);
  if (!peer) return;
  try { peer.pc.close(); } catch (e) { /* ignore */ }
  if (peer.tile && peer.tile.parentNode) peer.tile.parentNode.removeChild(peer.tile);
  state.call.peers.delete(userId);
  const grid = $('video-grid');
  if (!grid.querySelector('.video-tile')) grid.innerHTML = '<p class="empty-hint">Noch kein Anruf aktiv.</p>';
  applyShareLayout();
}

function toggleMic() {
  if (!state.call.active) return;
  /* Auch wenn der Anruf ohne Medien gestartet wurde (z. B. weil die Freigabe beim
   * Start verweigert war), holt der Knopf das Mikrofon jetzt nach. */
  const spur = state.call.localStream && state.call.localStream.getAudioTracks()[0];
  if (!spur || spur.readyState !== 'live' || spur.muted) {
    /* Kein brauchbarer Ton im Anruf: der Knopf holt das Mikrofon nach (im Klick —
     * nur so darf der Browser überhaupt nach dem Zugriff fragen). */
    mikNachholen('Mikrofon-Knopf: keine brauchbare Tonspur');
    return;
  }
  state.call.micOn = !state.call.micOn;
  if (state.call.micOn) {
    state.call.localStream.getAudioTracks().forEach((t) => { t.enabled = true; });
    mikroZustandMelden(true);
  } else {
    /* Aus = Gerät wirklich freigeben (Chrome hält das Mikrofon sonst weiter).
     * Einschalten fordert es neu an — dann fragt der Browser wieder nach. */
    state.call.localStream.getAudioTracks().forEach((t) => {
      try { state.call.localStream.removeTrack(t); } catch (e) { /* ignore */ }
      try { t.stop(); } catch (e) { /* ignore */ }
    });
    if (state.call.rawStream) {
      state.call.rawStream.getAudioTracks().forEach((t) => { try { state.call.rawStream.removeTrack(t); t.stop(); } catch (e) { /* ignore */ } });
    }
    pauseAudioSend(true);
    unwatchAudio('self');
    mikroZustandMelden(false);
  }
  setToggle($('mic-btn'), state.call.micOn);
  avStandAnpassen();
}
/* Ein Schalter für beides: sind Mikrofon UND Kamera an, schaltet er beide aus,
 * sonst beide ein. Der Knopf selbst trägt nur ein Symbol. */
function avStandAnpassen() {
  const b = $('av-btn');
  if (!b) return;
  const mik = !!state.call.micOn, kam = !!state.call.camOn;
  const beide = mik && kam;
  /* Rot (aus) NUR, wenn Mikrofon UND Kamera zusammen deaktiviert sind.
   * Ist genau eines aus, bleibt der Knopf neutral (Zwischenzustand). */
  b.classList.toggle('on', beide);
  b.classList.toggle('off', !mik && !kam);
  b.classList.toggle('teil', !beide && (mik || kam));
  b.title = beide ? 'Mikrofon und Kamera ausschalten' : 'Mikrofon und Kamera einschalten';
  b.setAttribute('aria-pressed', String(beide));
}
/* Kamera einzeln im Klick anfordern (nach verweigerter Freigabe beim Start). */
function camNeuAnfordern() {
  if (!state.call.active) return;
  let anfrage;
  try {
    anfrage = navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } });
  } catch (e) { return; }
  anfrage.then(async (s) => {
    const track = s.getVideoTracks()[0];
    if (!track) throw new Error('keine Kamera');
    if (!state.call.rawStream) state.call.rawStream = new MediaStream();
    state.call.rawStream.getVideoTracks().forEach((t) => { try { state.call.rawStream.removeTrack(t); t.stop(); } catch (e) { /* ignore */ } });
    state.call.rawStream.addTrack(track);
    state.call.ohneMedien = false;
    state.call.camOn = true;
    setToggle($('cam-btn'), true);
    $('cam-btn').classList.remove('fehler');
    if ($('cam-btn')) $('cam-btn').title = 'Kamera aus-/einschalten';
    avStandAnpassen();
    /* Gewählten Filter anwenden — bis er steht, sehen alle das Profil-Dummy. */
    await applySelectedBackground();
    refreshDevices();

  }).catch((err) => {
    const name = (err && err.name) || 'Fehler';
    if ($('cam-btn')) { $('cam-btn').classList.add('fehler'); $('cam-btn').title = 'Kamera nicht freigegeben — erneut versuchen'; }
    infoBar('Keine Kamera (' + name + ') — Berechtigung im Browser erteilen, dann den Kamera-Knopf erneut antippen.', 25000, 'warn');
    window.__letzterFehler = 'Kamera: ' + name + ' — ' + ((err && err.message) || '');
  });
}

function toggleAv() {
  if (!state.call.localStream) return;
  if (state.call.ohneMedien) {           /* ohne Medien gestartet: erst Ton anfordern */
    micNeuAnfordern('Sammelknopf ohne Medien');
    return;
  }
  const ziel = !(state.call.micOn && state.call.camOn);   /* beide ein- oder beide ausschalten */
  if (state.call.micOn !== ziel) toggleMic();
  if (state.call.camOn !== ziel) toggleCam();
  avStandAnpassen();
}

function toggleCam() {
  if (!state.call.active) return;
  const bild = state.call.localStream && state.call.localStream.getVideoTracks()[0];
  if (!bild || bild.readyState !== 'live') {
    /* Kein Bild im Anruf: im Klick einzeln anfordern (Chrome fragt dann danach). */
    camNeuAnfordern();
    return;
  }
  state.call.camOn = !state.call.camOn;
  setToggle($('cam-btn'), state.call.camOn);
  avStandAnpassen();
  if (!state.call.camOn) {
    state.call.localStream.getVideoTracks().forEach((t) => { t.enabled = false; });
    pauseVideoSend(true);      /* Spur pausieren */
    videoZustandMelden(false); /* die anderen zeigen den Initialen-Dummy */
    updateSelfTileVisual();
    return;
  }
  updateSelfTileVisual();
  /* Wieder aktiv: erst schwarz, Bild erst nach erfolgreichem Filter freigeben */
  const mode = ($('bg-mode') && $('bg-mode').value) || 'blur';
  if (mode === 'none') {
    stopBgPipeline();
    applyVideoTrack(cameraTrack());
    videoZustandMelden(true);
  } else {
    holdBlack();
    setBackground(mode, true);
  }
}

/* Bildschirm teilen: die Kamera bleibt als zweite Videospur unangetastet (die
 * Kamerakachel bleibt erhalten), der geteilte Inhalt erscheint auf der Bühne. */
async function toggleScreen() {
  if (!state.call.active) return;
  if (state.call.screenStream) { screenTeilenBeenden(); return; }
  try {
    const screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    state.call.screenStream = screen;
    setToggle($('screen-btn'), true);
    const screenTrack = screen.getVideoTracks()[0];
    screenTrack.onended = () => { if (state.call.screenStream) screenTeilenBeenden(); };
    wsSend({ type: 'sharing', room_id: state.currentRoom.id, sharing: true, stream_id: screen.id });
    /* Als ZWEITE Videospur anhängen und die Verbindung neu verhandeln — die
     * Kamera-Spur bleibt dabei bestehen. */
    const nach = [];
    state.call.peers.forEach((peer, id) => {
      try {
        let snd = peer.screenSender;
        if (!snd) { snd = peer.pc.addTrack(screenTrack, screen); peer.screenSender = snd; }
        else snd.replaceTrack(screenTrack).catch(() => {});
        nach.push(id);
      } catch (e) { /* ignore */ }
    });
    for (const id of nach) offerTo(id, state.call.remoteInfo.get(id) || ('Nutzer ' + id));
    showShareBanner(shareLabel(screen));
    updateBuehne();
  } catch (err) {
    if (err && err.name !== 'NotAllowedError') console.warn('getDisplayMedia:', err);
  }
}

/* Teilen beenden: zweite Videospur wieder abhängen (Kamera bleibt), Bühne schließen. */
function screenTeilenBeenden() {
  const nach = [];
  state.call.peers.forEach((peer, id) => {
    if (peer.screenSender) {
      try { peer.pc.removeTrack(peer.screenSender); } catch (e) { /* ignore */ }
      peer.screenSender = null;
      nach.push(id);
    }
  });
  if (state.call.screenStream) state.call.screenStream.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* ignore */ } });
  state.call.screenStream = null;
  setToggle($('screen-btn'), false);
  if (state.currentRoom) wsSend({ type: 'sharing', room_id: state.currentRoom.id, sharing: false });
  hideShareBanner();
  updateBuehne();
  for (const id of nach) offerTo(id, state.call.remoteInfo.get(id) || ('Nutzer ' + id));
  updateSelfTileVisual();
}

/* Bezeichnung der geteilten Quelle (Fenster / Monitor / Tab) + Name, wenn vorhanden */
function shareLabel(stream) {
  const t = stream.getVideoTracks()[0];
  let surface = '';
  try { surface = (t.getSettings && t.getSettings().displaySurface) || ''; } catch (e) { /* ignore */ }
  const kind = surface === 'window' ? 'Fenster' : surface === 'browser' ? 'Browser-Tab' : 'Monitor / Bildschirm';
  let name = t && t.label ? String(t.label) : '';
  if (/^(screen|window|tab|browser|desktop)\s*:/i.test(name)) name = '';   /* technische Kennung ausblenden */
  return 'Du teilst: ' + kind + (name ? ' — ' + name : '');
}

function showShareBanner(text) {
  $('share-banner-text').textContent = text;
  $('share-banner').classList.remove('hidden');
}
function hideShareBanner() { $('share-banner').classList.add('hidden'); }

async function leaveCall() {
  if (!state.call.active) return;
  /* Raum-ID aus dem Anruf selbst — state.currentRoom kann beim Verlassen schon
   * geleert sein (z. B. Klick auf das Logo), dann käme „call-leave" für Raum 0 an
   * und der Teilnehmer bliebe im Meeting stehen. */
  const rid = state.call.roomId || (state.currentRoom ? state.currentRoom.id : 0);
  wsSend({ type: 'call-leave', room_id: rid });
  state.call.roomId = null;
  state.call.peers.forEach((peer) => { try { peer.pc.close(); } catch (e) { /* ignore */ } });
  state.call.peers.clear();
  state.call.remoteInfo.clear();
  stopBgPipeline();
  BG.mode = 'none';
  stoppeMikroUeberwachung();
  stopAllVad();
  resetMicLevel();
  if (state.call.localStream) state.call.localStream.getTracks().forEach((t) => t.stop());
  if (state.call.rawStream) state.call.rawStream.getTracks().forEach((t) => t.stop());
  if (state.call.screenStream) state.call.screenStream.getTracks().forEach((t) => t.stop());
  state.call.localStream = null;
  state.call.rawStream = null;
  state.call.screenStream = null;
  state.call.screenRemoteStream = null;
  state.call.active = false;
  state.call.ohneMedien = false;
  $('in-call-controls').classList.add('hidden');
  hideShareBanner();
  $('bg-image').classList.add('hidden');
  $('bg-file-label').classList.add('hidden');
  $('bg-hint').classList.add('hidden');
  if ($('join-call-btn')) $('join-call-btn').classList.remove('hidden');
  avStandAnpassen();
  $('video-grid').innerHTML = '<p class="empty-hint">Noch kein Anruf aktiv.</p>';
  state.shareUser = null;
  applyShareLayout();
  updateParticipants();
}

function addParticipant(ul, name, uid) {
  const li = document.createElement('li');
  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.dataset.uid = String(uid == null ? '' : uid);
  const nm = document.createElement('span');
  nm.textContent = name;
  li.appendChild(dot); li.appendChild(nm);
  ul.appendChild(li);
}

function syncRoomView() { updateParticipants(); }

function updateParticipants() {
  /* Teilnehmerliste = alle, die im RAUM sind (mit Status-Ampel).
   * Zusätzlich: Kacheln für alle Anwesenden — mit Video, wenn sie im Anruf sind,
   * sonst als Initialen-Kachel. So ist auch ohne Kamera/Mikrofon etwas zu sehen. */
  const ul = $('participant-list');
  if (!ul) return;
  ul.innerHTML = '';   /* nur Leeren, kein Fremdinhalt */

  const leute = new Map();   /* id -> name */
  if (state.me) leute.set(Number(state.me.id), state.me.name + ' (ich)');
  for (const [uid, e] of state.presence) {
    const id = Number(uid);
    if (state.me && id === Number(state.me.id)) continue;
    leute.set(id, (e && e.name) || ('Nutzer ' + id));
  }
  for (const [uid, name] of state.call.remoteInfo) {          /* im Anruf, aber ohne Anmeldung */
    if (!leute.has(Number(uid))) leute.set(Number(uid), name);
  }

  /* Gleiche Namen = verschiedene Konten (z. B. mehrfach registriert) -> unterscheidbar machen */
  const namensZahl = new Map();
  leute.forEach((name) => namensZahl.set(name, (namensZahl.get(name) || 0) + 1));
  leute.forEach((name, id) => {
    const anzeige = namensZahl.get(name) > 1 ? name + ' (Konto ' + id + ')' : name;
    addParticipant(ul, anzeige, id);
  });
  $('call-count').textContent = String(leute.size);

  const tab = document.querySelector('#mobile-tabs .mtab[data-panel="meeting"] .mtab-badge');
  if (tab) { tab.textContent = String(leute.size); tab.classList.toggle('hidden', leute.size < 2); }

  /* Kacheln: eigener Avatar, wenn kein Anruf läuft */
  if (state.me && !state.call.active) {
    if (!$('tile-self')) createTile('self', state.me.name + ' (ich)');
    showTileAvatar('self', state.me.id, state.me.name, true);
  }
  if (state.me && state.call.active) showTileAvatar('self', state.me.id, state.me.name, !state.call.camOn && !state.call.screenStream);

  /* Kacheln für Anwesende */
  leute.forEach((name, id) => {
    if (state.me && id === Number(state.me.id)) return;
    const el = $('tile-' + id);
    if (state.call.peers.has(id)) return;                 /* Anruf-Kachel existiert schon */
    if (!el) createTile(String(id), name);
    showTileAvatar(String(id), id, name, true);
  });

  /* Kacheln entfernen, die niemandem mehr gehören (aus dem Raum gegangen) */
  document.querySelectorAll('.video-grid .video-tile').forEach((t) => {
    if (t.id === 'tile-self') {
      if (!state.call.active && !state.me) t.remove();
      return;
    }
    const uid = Number(t.id.replace('tile-', ''));
    if (!leute.has(uid) && !state.call.peers.has(uid)) t.remove();
  });

  updateStatusLamps();
  applyShareLayout();
}

/* ---------------- Anwesenheits-Ampel (Inaktivität) ----------------
 * Grün = aktiv, gelb = inaktiv (2 Min), grau = abwesend (10 Min),
 * hell = offline. Wird über den WebSocket an den Raum gemeldet. */
const IDLE_MS = 2 * 60 * 1000;
const AWAY_MS = 10 * 60 * 1000;
const STATUS_TEXT = { active: 'aktiv', idle: 'inaktiv', away: 'abwesend', offline: 'offline' };
let lastActivity = Date.now();
let myStatus = 'active';

['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'scroll'].forEach((ev) => {
  document.addEventListener(ev, () => {
    lastActivity = Date.now();
    if (myStatus !== 'active') presenceTick();   /* Aktivität setzt die Ampel sofort zurück */
  }, { passive: true });
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) lastActivity = Date.now();
  presenceTick();
});

/* ---------------- Systemweite Aktivität (Idle Detection API) ----------------
 * Chrome/Edge können systemweit melden, ob am Rechner gearbeitet wird — auch in
 * anderen Programmen. Wo das fehlt (Firefox, Safari, Handys), gilt weiterhin nur
 * die Aktivität im Browserfenster. */
const SYS = { det: null, userState: 'active', screen: 'unlocked', idleSince: 0 };
async function initSystemActivity() {
  if (SYS.det || !('IdleDetector' in window)) return false;
  try {
    if (window.IdleDetector.requestPermission) {
      const st = await window.IdleDetector.requestPermission();
      if (st !== 'granted') return false;
    }
    const det = new window.IdleDetector();
    det.addEventListener('change', () => {
      SYS.userState = det.userState;
      SYS.screen = det.screenState;
      if (det.userState === 'idle') { if (!SYS.idleSince) SYS.idleSince = Date.now(); }
      else { SYS.idleSince = 0; lastActivity = Date.now(); }
      presenceTick();
    });
    await det.start({ threshold: 60000 });
    SYS.det = det;
    return true;
  } catch (e) {
    return false;   /* z. B. Berechtigung abgelehnt -> Rückfall auf Seiten-Aktivität */
  }
}

function currentStatus() {
  /* Spricht der Nutzer oder bewegt sich vor der Kamera, gilt er als aktiv —
   * auch wenn Tastatur und Maus gerade ruhen (z. B. beim Vortrag). */
  if (istImAnrufAktiv()) return 'active';
  if (SYS.det) {
    if (SYS.screen === 'locked') return 'away';
    if (SYS.userState === 'active') return 'active';
    const idle = SYS.idleSince ? (Date.now() - SYS.idleSince) : 0;
    return idle > AWAY_MS ? 'away' : 'idle';
  }
  /* Rückfall: nur Eingaben im Browserfenster zählen */
  if (document.hidden) return 'away';
  const idle = Date.now() - lastActivity;
  if (idle > AWAY_MS) return 'away';
  if (idle > IDLE_MS) return 'idle';
  return 'active';
}
function sendPresence() {
  if (state.currentRoom) wsSend({ type: 'presence', room_id: state.currentRoom.id, status: myStatus });
}
function presenceTick() {
  const s = currentStatus();
  if (s !== myStatus) {
    myStatus = s;
    sendPresence();
    updateStatusLamps();
  }
}
setInterval(presenceTick, 15000);
/* Räume-Liste gelegentlich aktualisieren, damit die Benutzerzahlen stimmen */
setInterval(() => { if (!document.hidden) loadRooms().catch(() => {}); }, 45000);

function updateStatusLamps() {
  document.querySelectorAll('[data-uid]').forEach((el) => {
    const uid = Number(el.dataset.uid);
    if (!uid) return;
    let s;
    if (state.me && uid === state.me.id) s = myStatus;
    else { const e = state.presence.get(uid); s = (e && e.status) || 'active'; }
    el.classList.remove('s-active', 's-idle', 's-away', 's-offline');
    el.classList.add('s-' + s);
    el.title = 'Status: ' + (STATUS_TEXT[s] || s);
  });
}

/* ---------------- Aktiv trotz Inaktivität: Sprechen / Kamerabewegung ---------
 * Auch ohne Tastatur-/Mausaktivität gilt der Nutzer als aktiv, wenn er gerade
 * spricht (Mikrofon-Pegel) oder sich vor der Kamera bewegt. */
const MOTION = { canvas: null, ctx: null, prev: null, last: 0 };
function pruefeKameraBewegung() {
  if (!state.call.active || !state.call.camOn) return;
  const v = document.querySelector('#tile-self video');
  if (!v || v.readyState < 2) return;
  const w = 32, h = 24;
  if (!MOTION.canvas) {
    MOTION.canvas = document.createElement('canvas');
    MOTION.canvas.width = w; MOTION.canvas.height = h;
    MOTION.ctx = MOTION.canvas.getContext('2d', { willReadFrequently: true });
  }
  let d;
  try { MOTION.ctx.drawImage(v, 0, 0, w, h); d = MOTION.ctx.getImageData(0, 0, w, h).data; }
  catch (e) { return; }
  if (MOTION.prev) {
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) {
      sum += Math.abs(d[i] - MOTION.prev[i]) + Math.abs(d[i + 1] - MOTION.prev[i + 1]) + Math.abs(d[i + 2] - MOTION.prev[i + 2]);
    }
    if (sum / (w * h * 3) > 6) { MOTION.last = Date.now(); presenceTick(); }
  }
  MOTION.prev = new Uint8ClampedArray(d);
}
setInterval(pruefeKameraBewegung, 2000);

function istImAnrufAktiv() {
  if (!state.call.active) return false;
  const n = VAD.nodes.get('self');
  if (n && n.speaking) return true;                                       /* spricht gerade */
  if (state.call.camOn && (Date.now() - MOTION.last) < 8000) return true; /* Kamerabild bewegt sich */
  return false;
}

/* ---------------- Dialoge: Raumeinstellungen & Supervisor-Verwaltung ---------------- */
function openModal(title, node) {
  $('modal-title').textContent = title;
  const body = $('modal-body');
  body.innerHTML = '';   /* nur Leeren, kein Fremdinhalt */
  body.appendChild(node);
  $('modal').classList.remove('hidden');
}
function closeModal() { $('modal').classList.add('hidden'); }
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function labelled(text, node) {
  const w = el('div', 'modal-field');
  w.appendChild(el('div', 'modal-label', text));
  w.appendChild(node);
  return w;
}
function roleSelect(current, disabled) {
  const s = el('select', 'role-select');
  [['member', 'Mitglied'], ['moderator', 'Moderator'], ['admin', 'Administrator']].forEach(([v, t]) => {
    const o = el('option', null, t);
    o.value = v;
    if (v === current) o.selected = true;
    s.appendChild(o);
  });
  s.disabled = !!disabled;
  return s;
}

/* Raum-Einstellungen für EINEN Raum öffnen — ohne ihn betreten zu müssen.
 * Ohne Argument gilt der gerade geöffnete Raum. */
async function openRoomSettings(raum) {
  const raumId = (raum && typeof raum === 'object') ? Number(raum.id)
    : (raum != null && raum !== '' ? Number(raum)
      : (state.currentRoom ? Number(state.currentRoom.id) : 0));
  if (!raumId) return;
  let data;
  try { data = await api('GET', '/api/rooms/' + raumId + '/members'); }
  catch (err) { showToast(err.message); return; }
  const canManage = data.supervisor || data.my_role === 'admin' || data.my_role === 'moderator';
  const canAdmin = data.supervisor || data.my_role === 'admin';
  const wrap = el('div');

  const nameInput = el('input');
  nameInput.type = 'text';
  nameInput.value = data.room.name;
  const nameRow = el('div', 'modal-row');
  nameRow.appendChild(nameInput);
  if (canManage) {
    const save = el('button', 'btn primary', 'Speichern');
    save.type = 'button';
    save.onclick = async () => {
      try {
        await api('PATCH', '/api/rooms/' + data.room.id, { name: nameInput.value.trim() });
        await loadRooms();
        if (state.currentRoom && state.currentRoom.id === data.room.id) $('room-title').textContent = nameInput.value.trim();
        showToast('Raumname gespeichert.');
      } catch (err) { showToast(err.message); }
    };
    nameRow.appendChild(save);
  } else {
    nameInput.disabled = true;
  }
  wrap.appendChild(labelled('Raumname', nameRow));

  wrap.appendChild(el('div', 'modal-label', 'Mitglieder (' + data.members.length + ')'));
  data.members.forEach((m) => {
    const row = el('div', 'member-row');
    const info = el('div');
    info.appendChild(el('div', 'member-name', m.name + (m.id === data.room.owner_id ? ' · Ersteller' : '')));
    info.appendChild(el('div', 'member-mail', m.email));
    row.appendChild(info);
    const right = el('div', 'modal-row');
    const sel = roleSelect(m.role, !canAdmin || m.id === data.room.owner_id);
    sel.onchange = async () => {
      try { await api('PATCH', '/api/rooms/' + data.room.id + '/members/' + m.id, { role: sel.value }); showToast('Rolle geändert.'); openRoomSettings(); }
      catch (err) { showToast(err.message); }
    };
    right.appendChild(sel);
    if (canManage && m.id !== data.room.owner_id) {
      const rm = el('button', 'btn ghost icon', '✕');
      rm.type = 'button';
      rm.title = 'Mitglied entfernen';
      rm.onclick = async () => {
        try { await api('DELETE', '/api/rooms/' + data.room.id + '/members/' + m.id); showToast('Mitglied entfernt.'); openRoomSettings(); }
        catch (err) { showToast(err.message); }
      };
      right.appendChild(rm);
    }
    row.appendChild(right);
    wrap.appendChild(row);
  });

  if (canManage) {
    /* Nutzersuche über ALLE registrierten Konten — nicht nur die gerade online
     * befindlichen. Online-Kennzeichen und Mitgliedsstatus stehen dabei. */
    const such = el('input');
    such.type = 'search';
    such.placeholder = 'Name oder E-Mail suchen …';
    such.id = 'nutzer-suche';
    const ergebnis = el('div', 'online-list');
    ergebnis.appendChild(el('div', 'online-hinweis muted', 'Tippen, um registrierte Nutzer zu finden.'));
    let suchTimer = 0;
    const suche = async () => {
      const q = such.value.trim();
      try {
        const { users } = await api('GET', '/api/users/search?room=' + data.room.id + '&q=' + encodeURIComponent(q));
        ergebnis.innerHTML = '';   /* nur Leeren, kein Fremdinhalt */
        if (!users.length) {
          ergebnis.appendChild(el('div', 'online-hinweis muted', q ? 'Kein passendes Konto gefunden.' : 'Keine weiteren Konten vorhanden.'));
          return;
        }
        users.forEach((u) => {
          const row = el('div', 'online-row');
          const info = el('div');
          const nameZeile = el('div', 'member-name', u.name);
          if (u.online) nameZeile.appendChild(el('span', 'online-punkt', 'online'));
          info.appendChild(nameZeile);
          info.appendChild(el('div', 'member-mail', u.email));
          row.appendChild(info);
          const right = el('div', 'modal-row');
          if (u.member) {
            right.appendChild(el('span', 'online-hinweis muted', 'schon Mitglied'));
          } else {
            const sel = roleSelect('member', false);
            const add = el('button', 'btn', 'Hinzufügen');
            add.type = 'button';
            add.onclick = async () => {
              try {
                await api('POST', '/api/rooms/' + data.room.id + '/members', { email: u.email, role: sel.value });
                showToast(u.name + ' hinzugefügt.');
                openRoomSettings();
              } catch (err) { showToast(err.message); }
            };
            right.appendChild(sel); right.appendChild(add);
          }
          row.appendChild(right);
          ergebnis.appendChild(row);
        });
      } catch (err) {
        ergebnis.innerHTML = '';
        ergebnis.appendChild(el('div', 'online-hinweis muted', err.message));
      }
    };
    such.oninput = () => { clearTimeout(suchTimer); suchTimer = setTimeout(suche, 250); };
    wrap.appendChild(labelled('Mitglied hinzufügen — Nutzer suchen', such));
    wrap.appendChild(ergebnis);
    suche();
  }

  if (canAdmin) {
    const del = el('button', 'btn danger', 'Raum löschen');
    /* Standardraum (ohne Ersteller) bleibt bestehen. */
    if (data.room.owner_id == null) {
      del.disabled = true;
      del.title = 'Der Standardraum kann nicht entfernt werden.';
    }
    del.type = 'button';
    del.onclick = async () => {
      if (!window.confirm('Raum „' + data.room.name + '" wirklich entfernen? Alle Nachrichten gehen verloren.')) return;
      try {
        await api('DELETE', '/api/rooms/' + data.room.id);
        closeModal();
        if (state.call.active) leaveCall();
        state.currentRoom = null;
        await loadRooms();
        showToast('Raum entfernt.');
      } catch (err) { showToast(err.message); }
    };
    wrap.appendChild(labelled('Raum entfernen', del));
  }
  openModal('Raumeinstellungen — ' + data.room.name, wrap);
}

async function openSupervisor() {
  let data;
  try { data = await api('GET', '/api/supervisor/rooms'); }
  catch (err) { showToast(err.message); return; }
  const wrap = el('div');
  const ref = state.me && state.me.supervisor_ref;
  wrap.appendChild(el('div', 'modal-label', 'Alle Räume (' + data.rooms.length + ') — als Supervisor darfst du jeden entfernen.'));
  if (ref && ref.name) wrap.appendChild(el('div', 'modal-label', 'Supervisor: ' + ref.name + ' (' + ref.email + ')'));
  data.rooms.forEach((r) => {
    const row = el('div', 'member-row');
    const info = el('div');
    info.appendChild(el('div', 'member-name', r.name + (Number(r.member_count) ? '' : ' (offen)')));
    info.appendChild(el('div', 'member-mail', (r.owner_name ? 'Ersteller: ' + r.owner_name : 'offener Raum') + ' · ' + r.member_count + ' Mitglieder · ' + r.message_count + ' Nachrichten'));
    row.appendChild(info);
    const del = el('button', 'btn danger', 'Entfernen');
    del.type = 'button';
    if (r.owner_id == null) {
      del.disabled = true;
      del.title = 'Der Standardraum kann nicht entfernt werden.';
    }
    del.onclick = async () => {
      if (r.owner_id == null) { showToast('Der Standardraum kann nicht entfernt werden.'); return; }
      if (!window.confirm('Raum „' + r.name + '" wirklich entfernen?')) return;
      try {
        await api('DELETE', '/api/rooms/' + r.id);
        if (state.currentRoom && state.currentRoom.id === r.id) {
          if (state.call.active) leaveCall();
          state.currentRoom = null;
        }
        await loadRooms();
        openSupervisor();
      } catch (err) { showToast(err.message); }
    };
    row.appendChild(del);
    wrap.appendChild(row);
  });
  openModal('Verwaltung', wrap);
}

/* Vor dem Betreten fragen — und dabei zeigen, womit man gleich zu sehen und zu hören ist. */
function frageRaumBeitritt(raum) {
  const box = el('div');

  const head = el('div', 'beitritt-head');
  head.appendChild(el('div', 'beitritt-name', raum.name));
  head.appendChild(el('div', 'beitritt-hinweis', 'Du betrittst einen Raum mit anderen Personen. Kamera und Mikrofon werden erst nach deiner Freigabe übertragen.'));
  box.appendChild(head);

  const camRow = el('div', 'beitritt-zeile');
  const camSel = el('select', 'role-select');
  camSel.id = 'beitritt-cam';
  camSel.title = 'Kamera';
  const camAn = document.createElement('input');
  camAn.type = 'checkbox'; camAn.id = 'beitritt-cam-an'; camAn.checked = true;
  const camLabel = document.createElement('label');
  camLabel.className = 'beitritt-label';
  camLabel.appendChild(camAn);
  camLabel.appendChild(el('span', null, 'Kamera an'));
  camRow.appendChild(el('span', 'beitritt-titel', 'Kamera'));
  camRow.appendChild(camSel);
  camRow.appendChild(camLabel);
  box.appendChild(camRow);

  const micRow = el('div', 'beitritt-zeile');
  const micSel = el('select', 'role-select');
  micSel.id = 'beitritt-mic';
  micSel.title = 'Mikrofon';
  const micAn = document.createElement('input');
  micAn.type = 'checkbox'; micAn.id = 'beitritt-mic-an'; micAn.checked = true;
  const micLabel = el('label', 'beitritt-label');
  micLabel.appendChild(micAn);
  micLabel.appendChild(el('span', null, 'Mikrofon an'));
  micRow.appendChild(el('span', 'beitritt-titel', 'Mikrofon'));
  micRow.appendChild(micSel);
  micRow.appendChild(micLabel);
  box.appendChild(micRow);

  /* Hintergrund im Dialog umstellbar, damit man vor dem Beitritt wählen kann */
  const bgRow = el('div', 'beitritt-zeile');
  bgRow.appendChild(el('span', 'beitritt-titel', 'Hintergrund'));
  const bgSel = el('select', 'role-select');
  bgSel.id = 'beitritt-bg';
  bgSel.title = 'Hintergrundfilter';
  if ($('bg-mode')) {
    [...$('bg-mode').options].forEach((o) => {
      const n = document.createElement('option');
      n.value = o.value;
      n.textContent = o.textContent;
      bgSel.appendChild(n);
    });
    bgSel.value = $('bg-mode').value;
  }
  const bgHinweis = el('span', 'beitritt-hinweis');
  const zeigeHinweis = () => {
    bgHinweis.textContent = (bgSel.value === 'image' && !BG.imageEl) ? 'Hintergrundbild vorher in der Leiste wählen' : '';
  };
  bgSel.onchange = async () => {
    /* Übernimmt die Wahl in die Leiste (dort wird sie gemerkt und angewandt). */
    if ($('bg-mode')) $('bg-mode').value = bgSel.value;
    zeigeHinweis();
    await onBgModeChange();
  };
  bgRow.appendChild(bgSel);
  bgRow.appendChild(bgHinweis);
  box.appendChild(bgRow);
  zeigeHinweis();

  /* Ausgabegerät (Lautsprecher/Kopfhörer) ebenfalls schon im Dialog */
  const outRow = el('div', 'beitritt-zeile');
  outRow.appendChild(el('span', 'beitritt-titel', 'Ausgabe'));
  const outSel = el('select', 'role-select');
  outSel.id = 'beitritt-out';
  outSel.title = 'Ausgabe (Lautsprecher / Kopfhörer)';
  const kannAusgabe = typeof HTMLMediaElement !== 'undefined' && !!HTMLMediaElement.prototype.setSinkId;
  if (kannAusgabe) {
    /* onchange setzt gleich die Geräteliste (siehe fuellen()) */
    outRow.appendChild(outSel);
  } else {
    outRow.appendChild(el('span', 'beitritt-wert', 'nur Standard (Browser kann Ausgabe nicht umschalten)'));
  }
  box.appendChild(outRow);

  /* Übertragungsqualität (am Handy die einzige Stelle, wo sie erreichbar ist) */
  const qualRow = el('div', 'beitritt-zeile');
  qualRow.appendChild(el('span', 'beitritt-titel', 'Qualität'));
  const qualSel = el('select', 'role-select');
  qualSel.id = 'beitritt-quality';
  [['low', 'Niedrig (sparsam)'], ['mid', 'Mittel'], ['high', 'Hoch']].forEach(([v, t]) => {
    const o = document.createElement('option');
    o.value = v; o.textContent = t;
    qualSel.appendChild(o);
  });
  qualSel.value = qualStufe();
  qualSel.onchange = async () => {
    try { localStorage.setItem(QUAL_KEY, qualSel.value); } catch (e) { /* ignore */ }
    if ($('quality-select')) $('quality-select').value = qualSel.value;
    await qualitaetAnwenden();
  };
  qualRow.appendChild(qualSel);
  box.appendChild(qualRow);

  /* Reihenfolge im Dialog (Franks Vorgabe): Hintergrund, Qualität, Kamera,
   * Mikrofon, Ausgabe. Die Zeilen werden oben in dieser Reihenfolge einsortiert,
   * statt die Aufbau-Blöcke umzustellen. */
  box.insertBefore(bgRow, camRow);
  box.insertBefore(qualRow, camRow);

  const row = el('div', 'modal-row beitritt-knoepfe');
  const b1 = el('button', 'btn primary', 'Beitreten');
  b1.type = 'button';
  b1.onclick = async () => {
    const kamera = camAn.checked, mikro = micAn.checked;
    /* Medien SOFORT im Klick anfordern: ein await (openRoom lädt Nachrichten per
     * fetch) verbraucht sonst die Nutzeraktivierung — Chrome/Android verweigert dann
     * mit NotAllowedError, obwohl die Berechtigung erteilt ist. */
    const vorab = starteMedienVorab(kamera, mikro);
    closeModal();
    await openRoom(raum, { skipConfirm: true });
    await startCall({ withCam: kamera, withMic: mikro, vorab });
  };
  /* „Nur Chat": Raum betreten OHNE Kamera/Mikrofon — man ist trotzdem im Meeting
   * (sieht und hört die anderen), Mikrofon/Kamera/Sammelknopf stehen rot. */
  const b2 = el('button', 'btn', 'Nur Chat (ohne Kamera/Mikro)');
  b2.type = 'button';
  b2.onclick = async () => {
    closeModal();
    await openRoom(raum, { skipConfirm: true });
    await joinOhneMedien();
  };
  const b3 = el('button', 'btn ghost', 'Abbrechen');
  b3.type = 'button';
  b3.onclick = () => closeModal();
  row.appendChild(b1); row.appendChild(b2); row.appendChild(b3);
  box.appendChild(row);

  openModal('Meeting beitreten', box);

  /* Gerätelisten füllen (Auswahl wirkt sofort und wird gemerkt) */
  const fuellen = async () => {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      const liste = (sel, kind, icon, extra) => {
        if (!sel) return;
        const schluessel = kind === 'videoinput' ? 'video' : (kind === 'audiooutput' ? 'audiooutput' : 'audio');
        const grund = kind === 'videoinput' ? 'Kamera ' : (kind === 'audiooutput' ? 'Ausgabe ' : 'Mikrofon ');
        sel.innerHTML = '';   /* nur Leeren */
        const def = document.createElement('option');
        def.value = ''; def.textContent = icon + ' Standard';
        sel.appendChild(def);
        devs.filter((d) => d.kind === kind).forEach((d, i) => {
          const o = document.createElement('option');
          o.value = d.deviceId;
          o.textContent = icon + ' ' + (d.label || (grund + (i + 1)));
          sel.appendChild(o);
        });
        sel.value = storedDevice(schluessel) || '';
        sel.onchange = (extra && extra.onchange) ? () => extra.onchange(sel.value) : () => switchDevice(schluessel, sel.value);
      };
      liste(camSel, 'videoinput', '🎥');
      liste(micSel, 'audioinput', '🎤');
      liste($('beitritt-out'), 'audiooutput', '🔊', {
        onchange: (id) => { if ($('out-select')) $('out-select').value = id; wendeAusgabegeraetAn(id); },
      });
    } catch (e) { /* ohne Freigabe keine Namen — Auswahl bleibt bei „Standard" */ }
  };
  fuellen();

  /* Kacheln der Anwesenden im Hintergrund aktualisieren */
  syncRoomView();
}

function updateRoomRoleUi() {
  const r = state.currentRoom;
  const canManage = !!(r && (state.supervisor || r.my_role === 'admin' || r.my_role === 'moderator'));
  if ($('room-settings-btn')) $('room-settings-btn').classList.toggle('hidden', !canManage);
  if ($('supervisor-btn')) $('supervisor-btn').classList.toggle('hidden', !state.supervisor);
}

if ($('bg-unfiltered-btn')) $('bg-unfiltered-btn').onclick = releaseCamerUnfiltered;
if ($('brand-home')) $('brand-home').onclick = () => {
  if (state.call.active) {
    if (!window.confirm('Der Anruf läuft noch. Zum Dashboard wechseln und den Anruf beenden?')) return;
    leaveCall();
  }
  zeigeDashboard();
};
if ($('dash-neuer-raum')) $('dash-neuer-raum').onclick = () => {
  const i = $('new-room-name');
  if (i) { i.focus(); i.scrollIntoView({ block: 'nearest' }); }
};
if ($('dash-verwaltung')) $('dash-verwaltung').onclick = openSupervisor;
if ($('modal-close')) $('modal-close').onclick = closeModal;
if ($('modal')) $('modal').addEventListener('click', (ev) => { if (ev.target === $('modal')) closeModal(); });
if ($('room-settings-btn')) $('room-settings-btn').onclick = () => openRoomSettings();
if ($('supervisor-btn')) $('supervisor-btn').onclick = openSupervisor;

/* ---------------- Virtueller Hintergrund: Weichzeichnen / Bild ----------------
 * Segmentiert die eigene Kamera (MediaPipe Selfie Segmentation, im Browser) und
 * ersetzt den Hintergrund. Der verarbeitete Canvas-Frame wird als Video-Track in
 * die WebRTC-Verbindungen und die eigene Kachel eingespeist.
 * Modell wird erst beim ersten Aktivieren aus dem CDN geladen (Internet nötig). */
const BG = {
  mode: 'none', imageUrl: '', imageEl: null,
  color: (() => { try { return localStorage.getItem('teaming.bgcolor') || '#dbe4f0'; } catch (e) { return '#dbe4f0'; } })(),
  /* „Einfarbig" optional mit leichtem Verlauf hell → dunkel in derselben Farbe. */
  verlauf: (() => { try { return localStorage.getItem('teaming.bggrad') === '1'; } catch (e) { return false; } })(),
  seg: null, loading: null,
  inVideo: null, canvas: null, ctx: null,
  person: null, pctx: null, maskCanvas: null, maskCtx: null, maskData: null, prevAlpha: null,
  bgSmall: null, bgSmallCtx: null, bgStatic: null,
  maskReady: false, lastDraw: 0,
  outStream: null, raf: 0, running: false, busy: false, frames: 0, lastSeg: 0, bgCleanAt: 0,
  maskSeq: 0, lastFrameT: -1, maskOff: { x: 0, y: 0 },
  /* Segmentierung ausgelagert (Web Worker) — siehe ensureBgWorker() */
  worker: null, workerReady: false, workerBusy: false, workerTried: false, workerWartet: null,
};
/* Handys: Segmentierung ist dort der Flaschenhals. Kleinere Ausgabefläche, weniger
 * Bilder und seltenere Segmentierung bringen den größten Gewinn ohne Qualitätsverlust
 * im Videokachel-Format. Am Rechner bleibt alles beim Alten. */
const BG_LIGHT = !!(window.matchMedia && (window.matchMedia('(pointer: coarse)').matches || window.innerWidth < 900));
/* Übertragungsqualität: eine Einstellung für Kameraauflösung, Filter-Ausgabe,
 * Bildrate und die Bitrate der Videospur. */
const QUAL_KEY = 'teaming.quality';
const QUAL_PRESETS = {
  low:  { lang: 320, fps: 12, bitrate: 250000,  cam: { width: 320,  height: 240 } },
  mid:  { lang: 480, fps: 15, bitrate: 800000,  cam: { width: 640,  height: 480 } },
  /* „Hoch" holt bewusst nur 960x720 statt 1280x960: die Ausgabefläche ist ohnehin
   * auf 720 lange Kante begrenzt, mehr Kameraauflösung kostet nur Dekodier- und
   * Textur-Upload-Zeit pro Bild (der Flaschenhals beim Hintergrundfilter). */
  high: { lang: 720, fps: 24, bitrate: 2000000, cam: { width: 960,  height: 720 } },
};
function qualStufe() {
  let v = '';
  try { v = localStorage.getItem(QUAL_KEY) || ''; } catch (e) { /* ignore */ }
  if (!QUAL_PRESETS[v]) v = BG_LIGHT ? 'mid' : 'high';
  return v;
}
function qual() { return QUAL_PRESETS[qualStufe()]; }

const BG_W = BG_LIGHT ? 360 : 640;
const BG_H = BG_LIGHT ? 270 : 480;
const BG_FPS = BG_LIGHT ? 15 : 30;          /* Vorgabe; wird von der Qualitätsstufe übersteuert */
const BG_SEG_MS = BG_LIGHT ? 110 : 50;      /* Segmentierung: ~9x/s (Handy) bzw. ~20x/s */
/* GPU-Compositing (WebGL2), falls verfügbar. ?nogl=1 erzwingt den Canvas-Weg. */
const BGGL = (typeof window.BGCompositor === 'function') ? new window.BGCompositor() : null;

/* ---------------- Filter-Labor (temporär) ----------------------------------
 * Jede Optimierung einzeln und als Gruppe schaltbar, damit sich die Wirkung
 * vergleichen lässt. Einstellungen liegen in localStorage ('teaming.lab').
 * Sinnvoll nur zum Ausprobieren — Standardwerte sind die vernünftigen. */
const LAB_KEY = 'teaming.lab';
const LAB_STANDARD = { dupSkip: true, maskUpload: true, segRate: 0, interp: false, blurOnly: false, renderer: 'auto' };
const LAB = Object.assign({}, LAB_STANDARD, (() => {
  try { return JSON.parse(localStorage.getItem(LAB_KEY) || '{}') || {}; } catch (e) { return {}; }
})());
function labSpeichern() { try { localStorage.setItem(LAB_KEY, JSON.stringify(LAB)); } catch (e) { /* ignore */ } }
function labSegMs() { const v = Number(LAB.segRate) || 0; return v > 0 ? v : BG_SEG_MS; }
function glErlaubt() {
  if (LAB.renderer === 'aus' || !BGGL) return false;
  if (LAB.renderer === 'an') return true;
  return !/[?&]nogl/.test(location.search);
}
const BG_SEG_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const BG_SEG_WASM = BG_SEG_URL + '/wasm';
const BG_SEG_MODEL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite';

/* Auf Handys standardmäßig OHNE Filter starten: dort ist die Hintergrundberechnung oft
 * zu langsam, und bis sie bereit ist, zeigt die App bewusst ein schwarzes Bild. Am
 * Rechner bleibt Weichzeichnen der Standard. */
const KLEINES_GERAET = !!(window.matchMedia && (window.matchMedia('(pointer: coarse)').matches || window.innerWidth < 900));
/* Gemerkte Wahl gilt überall (auch am Handy) — der Gerätestandard greift nur beim
 * allerersten Mal: am Rechner Weichzeichnen, auf Handys ohne Filter (dort ist die
 * Berechnung oft zu langsam). */
const BG_MODE_KEY = 'teaming.bgmode';
if ($('bg-mode')) {
  let gespeichert = '';
  try { gespeichert = localStorage.getItem(BG_MODE_KEY) || ''; } catch (e) { /* ignore */ }
  const passt = gespeichert && $('bg-mode').querySelector('option[value="' + gespeichert + '"]');
  /* Standard ist IMMER ein Filter. Ungefiltertes Bild gibt es nur, wenn "Aus"
   * ausdrücklich gewählt (oder gemerkt) wurde. */
  $('bg-mode').value = passt ? gespeichert : 'blur';
  $('bg-mode').onchange = onBgModeChange;
}
if ($('bg-image')) $('bg-image').onchange = () => {
  try { localStorage.setItem('teaming.bgimageurl', $('bg-image').value.trim()); } catch (e) { /* ignore */ }
  if ($('bg-mode').value === 'image') setBackground('image');
};
if ($('bg-file')) $('bg-file').onchange = onBgFilePicked;

/* Gewähltes Hintergrundbild bleibt erhalten: lokale Datei in IndexedDB,
 * eingegebene URL im localStorage. */
const BG_IDB = { name: 'teaming-bg', store: 'files' };
function idbOpen() {
  return new Promise((res, rej) => {
    const req = indexedDB.open(BG_IDB.name, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(BG_IDB.store); };
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}
async function idbPut(key, val) {
  const db = await idbOpen();
  return new Promise((res, rej) => {
    const t = db.transaction(BG_IDB.store, 'readwrite');
    t.objectStore(BG_IDB.store).put(val, key);
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
  });
}
async function idbGet(key) {
  const db = await idbOpen();
  return new Promise((res, rej) => {
    const t = db.transaction(BG_IDB.store, 'readonly');
    const r = t.objectStore(BG_IDB.store).get(key);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function restoreBgImage() {
  if (BG.imageEl) return;
  try {
    const f = await idbGet('image');
    if (f) {
      BG.imageUrl = URL.createObjectURL(f);
      BG.imageEl = await loadImage(BG.imageUrl);
      return;
    }
  } catch (e) { /* IndexedDB nicht verfügbar */ }
  let url = '';
  try { url = localStorage.getItem('teaming.bgimageurl') || ''; } catch (e) { /* ignore */ }
  if ($('bg-image') && !$('bg-image').value) $('bg-image').value = url;
  if (url) {
    try { BG.imageEl = await loadImage(url); BG.imageUrl = url; } catch (e) { /* ignore */ }
  }
}

async function onBgModeChange() {
  const mode = $('bg-mode').value;
  try { localStorage.setItem(BG_MODE_KEY, mode); } catch (e) { /* ignore */ }   /* dauerhaft merken */
  const showImg = mode === 'image';
  $('bg-image').classList.toggle('hidden', !showImg);
  $('bg-file-label').classList.toggle('hidden', !showImg);
  if ($('bg-color')) $('bg-color').classList.toggle('hidden', mode !== 'color');
  /* Die Verlaufs-Option gehört zur einfarbigen Fläche. */
  if ($('bg-grad-label')) $('bg-grad-label').classList.toggle('hidden', mode !== 'color');
  await setBackground(mode);
}

/* Farbwahl für den einfarbigen Hintergrund (sofort sichtbar, wird gemerkt) */
if ($('bg-color')) {
  $('bg-color').value = BG.color;
  $('bg-color').oninput = () => {
    BG.color = $('bg-color').value;
    try { localStorage.setItem('teaming.bgcolor', BG.color); } catch (e) { /* ignore */ }
    if (BG.mode === 'color') renderStaticBg();
  };
}
/* Kleine Option: leichter Verlauf hell → dunkel in der gewählten Farbe */
if ($('bg-grad')) {
  $('bg-grad').checked = !!BG.verlauf;
  $('bg-grad').onchange = () => setzeVerlauf($('bg-grad').checked);
}

/* Lokale Bilddatei (rein clientseitig, keine Übertragung an den Server) */
async function onBgFilePicked() {
  const f = $('bg-file').files && $('bg-file').files[0];
  if (!f) return;
  if (!/^image\//.test(f.type)) { alert('Bitte eine Bilddatei wählen.'); return; }
  const url = URL.createObjectURL(f);
  try { BG.imageEl = await loadImage(url); }
  catch (e) { URL.revokeObjectURL(url); alert('Bild konnte nicht geladen werden.'); return; }
  if (BG.imageUrl && BG.imageUrl.startsWith('blob:')) URL.revokeObjectURL(BG.imageUrl);
  BG.imageUrl = url;
  try { await idbPut('image', f); } catch (e) { /* IndexedDB nicht verfügbar */ }   /* Bild dauerhaft merken */
  $('bg-image').value = '';
  $('bg-mode').value = 'image';
  await setBackground('image');
}

function bgHint(text) {
  const el = $('bg-hint');
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}

function cameraTrack() { return state.call.rawStream ? state.call.rawStream.getVideoTracks()[0] : null; }

/* Schwarzes Standbild (Canvas-Spur): sichtbar UND übertragen, solange der
 * Hintergrundfilter noch nicht sicher angewendet ist. Verhindert, dass das
 * ungefilterte Kamerabild kurz aufblitzt. */
const BLACK = { canvas: null, stream: null, track: null };
let blackTimer = 0;
function blackTrack() {
  if (!BLACK.track) {
    const c = document.createElement('canvas');
    c.width = 640; c.height = 480;
    const x = c.getContext('2d');
    x.fillStyle = '#000';
    x.fillRect(0, 0, c.width, c.height);
    BLACK.canvas = c;
    BLACK.stream = c.captureStream(6);
    BLACK.track = BLACK.stream.getVideoTracks()[0];
  }
  /* Eine Canvas-Spur liefert nur Frames, solange gezeichnet wird. Ohne das bekommen
   * die anderen GAR KEIN Bild (statt eines schwarzen). */
  if (!blackTimer) {
    blackTimer = setInterval(() => {
      if (!BLACK.canvas) return;
      const x = BLACK.canvas.getContext('2d');
      x.fillStyle = '#000';
      x.fillRect(0, 0, BLACK.canvas.width, BLACK.canvas.height);
    }, 160);
  }
  return BLACK.track;
}
function stopBlackFrames() {
  if (blackTimer) { clearInterval(blackTimer); blackTimer = 0; }
}
/* Video-Sender einer Gegenstelle — auch dann auffindbar, wenn gerade KEINE Spur
 * gesendet wird (replaceTrack(null)). */
function videoSender(peer) {
  const tc = peer.pc.getTransceivers().find((t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'video');
  if (tc && tc.sender) return tc.sender;
  return peer.pc.getSenders().find((s) => s.track && s.track.kind === 'video') || null;
}

/* Kamerabild für die anderen pausieren: dort erscheinen dann die Initialen auf der
 * Profilfarbe (der Empfänger sieht eine stumme Video-Spur und zeigt den Dummy). */
function pauseVideoSend(pause) {
  state.call.peers.forEach((peer) => {
    const sender = videoSender(peer);
    if (sender && pause) sender.replaceTrack(null).catch(() => {});
  });
}

/* Audio-Sender pausieren/fortsetzen (Mikrofon wirklich freigeben). */
function audioSender(peer) {
  const tc = peer.pc.getTransceivers().find((t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio');
  if (tc && tc.sender) return tc.sender;
  return peer.pc.getSenders().find((s) => s.track && s.track.kind === 'audio') || null;
}
function pauseAudioSend(pause) {
  state.call.peers.forEach((peer) => {
    const sender = audioSender(peer);
    if (sender && pause) sender.replaceTrack(null).catch(() => {});
  });
}

/* Kamera-Zustand an die anderen melden (die sehen dann den Initialen-Dummy).
 * Nötig, weil Chrome beim Pausieren der Spur den Empfänger nicht zuverlässig
 * stumm schaltet — ohne Meldung bliebe dort das letzte Bild stehen. */
function videoZustandMelden(an) {
  if (!state.currentRoom || !state.call.active) return;
  wsSend({ type: 'video-state', room_id: state.currentRoom.id, on: !!an });
}

/* Mikrofon-Zustand melden — bei „aus" zeichnen die anderen einen roten Rahmen
 * um die Kamerakachel. */
function mikroZustandMelden(an) {
  if (!state.currentRoom || !state.call.active) return;
  wsSend({ type: 'mic-state', room_id: state.currentRoom.id, on: !!an });
}

/* Wartezustand: solange ein gewählter Filter noch nicht aktiv ist, wird KEIN
 * Kamerabild übertragen — lokal und bei den anderen steht das Profil-Dummy. */
function zeigeWartezustand(an, hinweis) {
  const vorher = !!state.call.filterWartet;
  state.call.filterWartet = !!an;
  if (an) { pauseVideoSend(true); if (!vorher) videoZustandMelden(false); }
  if (!an && vorher) videoZustandMelden(true);   /* Bild ist wieder da */
  updateSelfTileVisual();
  if (hinweis != null) bgHint(hinweis);
}

function holdBlack() {
  BG.mode = 'none';
  stopBgPipeline();
  zeigeWartezustand(true);   /* kein Kamerabild, solange nichts fertig ist */
}

async function loadImage(url) {
  return new Promise((res, rej) => {
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => res(im);
    im.onerror = rej;
    im.src = url;
  });
}

async function loadSegmenter() {
  if (BG.seg) return BG.seg;
  /* Läuft die Segmentierung im Worker, wird das Modell hier NICHT zusätzlich geladen
   * (doppelter Download, doppelte Rechenlast). */
  if (BG.worker) return null;
  if (BG.loading) return BG.loading;
  BG.loading = (async () => {
    if (state.call.active) infoBar('Hintergrundfilter wird vorbereitet …', 20000);
    const mod = await import(BG_SEG_URL);
    const fileset = await mod.FilesetResolver.forVisionTasks(BG_SEG_WASM);
    const opts = (delegate) => ({
      baseOptions: { modelAssetPath: BG_SEG_MODEL, delegate },
      runningMode: 'VIDEO',
      outputCategoryMask: false,
      outputConfidenceMasks: true,
    });
    let seg;
    try { seg = await mod.ImageSegmenter.createFromOptions(fileset, opts('GPU')); }
    catch (e) { seg = await mod.ImageSegmenter.createFromOptions(fileset, opts('CPU')); }
    BG.seg = seg;
    return seg;
  })();
  try { return await BG.loading; } finally { BG.loading = null; }
}

/* Harte Rückfall-Sicherung: Kamera wirklich wieder sichtbar und übertragen machen.
 * Wird benutzt, wenn der Hintergrundfilter nicht zustande kommt — sonst bliebe das
 * schwarze Standbild stehen (lokal UND bei den anderen). */
/* Filter greift nicht: Bild bleibt SCHWARZ (sichtbar und übertragen) und der Nutzer
 * entscheidet ausdrücklich, ob ungefiltert gesendet werden soll. */
function showTileNotice(tileId, text, btnLabel, onClick) {
  const tile = $('tile-' + tileId);
  if (!tile) return;
  let n = tile.querySelector('.tile-notice');
  if (!n) { n = document.createElement('div'); n.className = 'tile-notice'; tile.appendChild(n); }
  n.innerHTML = '';   /* nur Leeren, kein Fremdinhalt */
  n.appendChild(el('div', 'tile-notice-text', text));
  if (btnLabel) {
    const b = el('button', 'btn primary', btnLabel);
    b.type = 'button';
    b.onclick = onClick;
    n.appendChild(b);
  }
  n.classList.remove('hidden');
}
function hideTileNotice(tileId) {
  const t = $('tile-' + tileId);
  const n = t && t.querySelector('.tile-notice');
  if (n) n.remove();
}
function releaseCamerUnfiltered() {
  hideTileNotice('self');
  if ($('bg-unfiltered-btn')) $('bg-unfiltered-btn').classList.add('hidden');
  if ($('bg-mode')) $('bg-mode').value = 'none';
  try { localStorage.setItem(BG_MODE_KEY, 'none'); } catch (e) { /* ignore */ }
  setBackground('none');
}

function holdFilterBlack(hintText) {
  BG.mode = 'none';
  stopBgPipeline();
  zeigeWartezustand(true, hintText || '');
  if ($('bg-unfiltered-btn')) $('bg-unfiltered-btn').classList.remove('hidden');
  showTileNotice('self', 'Hintergrundfilter nicht verfügbar — es wird kein Kamerabild gesendet.', 'Ohne Filter weitermachen', releaseCamerUnfiltered);
}

/* Nur wenn ausdrücklich gewünscht (Auswahl „Aus" oder Button) wird die Kamera gezeigt. */
function forceCameraFallback(hintText) {
  hideTileNotice('self');
  if ($('bg-unfiltered-btn')) $('bg-unfiltered-btn').classList.add('hidden');
  BG.mode = 'none';
  stopBgPipeline();
  if ($('bg-mode')) $('bg-mode').value = 'none';   /* ausdrückliche Wahl vor dem Anhängen */
  const cam = cameraTrack();
  if (cam) applyVideoTrack(cam);
  /* Zusätzlich direkt den Kamera-Stream an die eigene Kachel hängen — doppelt hält besser. */
  const tv = document.querySelector('#tile-self video');
  if (tv && state.call.rawStream) {
    try { tv.srcObject = state.call.rawStream; tv.play().catch(() => {}); } catch (e) { /* ignore */ }
  }
  if ($('bg-mode')) $('bg-mode').value = 'none';
  bgHint(hintText || '');
}

async function setBackground(mode, quiet = false) {
  if (!state.call.active || !state.call.rawStream) return;
  if (mode === 'none') {
    forceCameraFallback('');
    return;
  }
  /* Ab hier gilt: kein Kamerabild senden, bis der Filter wirklich läuft. */
  zeigeWartezustand(true);
  /* Segmentierung bevorzugt im Worker (Hauptthread bleibt flüssig). */
  ensureBgWorker();
  if (BG.worker) {
    /* Laden darf etwas dauern; kommt der Worker später, greift er automatisch.
     * Nur wenn er ganz ausfällt, wird das Modell im Hauptthread geladen. */
    await warteAufWorker(BG_LIGHT ? 12000 : 15000);
    if (!BG.worker && !BG.workerReady) {
      try {
        await loadSegmenter();
      } catch (err) {
        console.warn('Segmentierung nicht verfügbar:', err);
        holdFilterBlack('Hintergrundfilter nicht verfügbar — Bild bleibt schwarz.');
        if (!quiet) alert('Virtueller Hintergrund nicht verfügbar (Modell konnte nicht geladen werden — Internet/CDN prüfen).');
        return;
      }
    }
  } else {
    try {
      await loadSegmenter();
    } catch (err) {
      console.warn('Segmentierung nicht verfügbar:', err);
      holdFilterBlack('Hintergrundfilter nicht verfügbar — Bild bleibt schwarz.');
      if (!quiet) alert('Virtueller Hintergrund nicht verfügbar (Modell konnte nicht geladen werden — Internet/CDN prüfen).');
      return;
    }
  }
  if (mode === 'image') {
    const url = $('bg-image').value.trim();
    if (url && url !== BG.imageUrl) {
      try { BG.imageEl = await loadImage(url); BG.imageUrl = url; }
      catch (e) { alert('Hintergrundbild konnte nicht geladen werden.'); holdFilterBlack('Bild nicht ladbar — Bild bleibt schwarz.'); return; }
    }
    if (!BG.imageEl) { holdFilterBlack('Kein Hintergrundbild gewählt — Bild bleibt schwarz.'); return; }
  }
  /* Bis der Filter wirklich steht: schwarzes Bild (sichtbar + übertragen) */
  holdBlack();
  BG.mode = mode;
  renderStaticBg();
  await startBgPipeline();
  /* Im Worker braucht der erste Durchlauf (Modell-Warmup) etwas länger. */
  const ok = await waitForFirstFrame(BG.worker ? (BG_LIGHT ? 12000 : 15000) : (KLEINES_GERAET ? 2500 : 4000));
  if (!ok) {
    holdFilterBlack('Hintergrund nicht berechenbar — Bild bleibt schwarz.');
    if (!quiet) alert('Virtueller Hintergrund konnte nicht berechnet werden — die Kamera bleibt unverändert.');
    return;
  }
  applyVideoTrack(BG.outStream.getVideoTracks()[0]);
  hideTileNotice('self');
  bgHint('');
}

function waitForFirstFrame(timeoutMs) {
  return new Promise((res) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (BG.frames > 0 || !BG.running || Date.now() - t0 > timeoutMs) {
        clearInterval(iv);
        res(BG.frames > 0);
      }
    }, 100);
  });
}

function applyVideoTrack(track) {
  if (!track) return;
  /* Sicherheitsnetz: unbearbeitetes Kamerabild wird NUR angehängt, wenn der Nutzer
   * ausdrücklich "Aus" gewählt hat. Sonst bleibt es beim (schwarzen) Dummy bzw.
   * beim gefilterten Bild — ein Fehler im Ablauf darf kein rohes Bild durchlassen. */
  const roh = cameraTrack();
  const wahl = ($('bg-mode') && $('bg-mode').value) || 'blur';
  if (roh && track === roh && wahl !== 'none') {
    console.warn('Ungefiltertes Kamerabild blockiert — es ist ein Filter gewählt.');
    zeigeWartezustand(true, 'Filter wird vorbereitet …');
    return;
  }
  if (track !== BLACK.track) stopBlackFrames();   /* Schwarzbild nicht mehr nötig */
  const ls = state.call.localStream;
  if (ls) {
    ls.getVideoTracks().forEach((t) => { if (t !== track) ls.removeTrack(t); });
    if (!ls.getVideoTracks().includes(track)) ls.addTrack(track);
    track.enabled = state.call.camOn;
  }
  if (!state.call.filterWartet) {
    state.call.peers.forEach((peer) => {
      const sender = videoSender(peer);
      if (sender) sender.replaceTrack(track).catch(() => {});
    });
  }
  const sv = document.querySelector('#tile-self video');
  if (sv && ls) { sv.srcObject = ls; sv.play().catch(() => {}); }
  /* Filter/Bild steht -> Wartezustand beenden (Video wieder zeigen) */
  if (state.call.filterWartet) zeigeWartezustand(false);
}

/* Ausgabegröße des Filterbildes: folgt dem Seitenverhältnis der Kamera, damit
 * Hochformat (Handy aufrecht) nicht in ein Querformat-Bild gestaucht wird.
 * Die lange Kante wird begrenzt (Handy 480, Rechner 640) — das spart Rechenzeit. */
function bgAusgabeGroesse() {
  const v = BG.inVideo;
  const vw = (v && v.videoWidth) || BG_W;
  const vh = (v && v.videoHeight) || BG_H;
  const max = qual().lang;
  const f = max / Math.max(vw, vh);
  const gerade = (n) => Math.max(2, Math.round(n * f / 2) * 2);
  return { W: gerade(vw), H: gerade(vh) };
}

/* Alle Arbeitsebenen in der passenden Größe anlegen (auch nach Drehen des Geräts). */
function baueBgEbenen(W, H) {
  BG.canvas = document.createElement('canvas'); BG.canvas.width = W; BG.canvas.height = H;
  BG.ctx = BG.canvas.getContext('2d');
  BG.person = document.createElement('canvas'); BG.person.width = W; BG.person.height = H;
  BG.pctx = BG.person.getContext('2d');
  BG.maskCanvas = document.createElement('canvas');
  BG.maskData = null;
  BG.prevAlpha = null;
  /* Blur läuft verkleinert: am Rechner auf einem Viertel, am Handy auf einem Achtel
   * (weniger Pixel zu füllen, hochskaliert mit Unschärfe fällt es nicht auf). */
  const teiler = BG_LIGHT ? 8 : 4;
  const bw = Math.max(2, Math.round(W / teiler)), bh = Math.max(2, Math.round(H / teiler));
  const mk = (w2, h2) => { const c = document.createElement('canvas'); c.width = w2; c.height = h2; return c; };
  BG.bgSmall = mk(bw, bh); BG.bgSmallCtx = BG.bgSmall.getContext('2d');
  /* Ebenen für Normalized Convolution (Hintergrund ohne Vordergrund-Ausbluten) */
  BG.bgOnly = mk(bw, bh); BG.bgOnlyCtx = BG.bgOnly.getContext('2d');
  BG.bgMask = mk(bw, bh); BG.bgMaskCtx = BG.bgMask.getContext('2d');
  BG.bgOnlyBlur = mk(bw, bh); BG.bgOnlyBlurCtx = BG.bgOnlyBlur.getContext('2d');
  BG.bgMaskBlur = mk(bw, bh); BG.bgMaskBlurCtx = BG.bgMaskBlur.getContext('2d');
  BG.bgClean = mk(bw, bh); BG.bgCleanCtx = BG.bgClean.getContext('2d');
  BG.bgCleanData = null;
  BG.bgCleanBig = mk(W, H); BG.bgCleanBigCtx = BG.bgCleanBig.getContext('2d');
  BG.bgStatic = mk(W, H); BG.bgStaticCtx = BG.bgStatic.getContext('2d');
}

/* Kamera-Metadaten abwarten (Hochformat steht erst dann fest). */
function warteAufVideo(v, timeoutMs) {
  if (v && v.videoWidth > 0) return Promise.resolve(true);
  return new Promise((res) => {
    const t = setTimeout(() => { v.removeEventListener('loadedmetadata', ok); v.removeEventListener('resize', ok); res(false); }, timeoutMs);
    function ok() { clearTimeout(t); v.removeEventListener('loadedmetadata', ok); v.removeEventListener('resize', ok); res(v.videoWidth > 0); }
    v.addEventListener('loadedmetadata', ok);
    v.addEventListener('resize', ok);
  });
}

/* Dreht sich das Handy im laufenden Filter, wird die Ausgabe neu aufgebaut. */
function bgGroesseAnpassen() {
  if (!BG.running || !BG.canvas) return;
  const { W, H } = bgAusgabeGroesse();
  if (Math.abs(BG.canvas.width - W) < 4 && Math.abs(BG.canvas.height - H) < 4) return;
  if (BG.glAktiv) {
    const spurAktiv = !!(state.call.active && BG.outStream);
    if (BG.outStream) { BG.outStream.getTracks().forEach((t) => t.stop()); BG.outStream = null; }
    BGGL.resize(W, H);
    renderStaticBg();
    BG.outStream = BG.canvas.captureStream(BG_FPS);
    if (spurAktiv) applyVideoTrack(BG.outStream.getVideoTracks()[0]);
    return;
  }
  const spurAktiv = !!(state.call.active && BG.outStream);
  if (BG.outStream) { BG.outStream.getTracks().forEach((t) => t.stop()); BG.outStream = null; }
  baueBgEbenen(W, H);
  renderStaticBg();
  BG.maskReady = false;
  BG.bgCleanAt = 0;
  BG.outStream = BG.canvas.captureStream(BG_FPS);
  if (spurAktiv) applyVideoTrack(BG.outStream.getVideoTracks()[0]);
}

async function startBgPipeline() {
  if (BG.running) return;
  const cam = cameraTrack();
  if (!cam) return;
  if (!BG.inVideo) {
    const v = document.createElement('video');
    v.autoplay = true; v.muted = true; v.playsInline = true;
    /* offscreen statt display:none — display:none kann das Decoding drosseln */
    v.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;';
    document.body.appendChild(v);
    v.addEventListener('resize', bgGroesseAnpassen);   /* Hoch-/Querformat-Wechsel */
    BG.inVideo = v;
  }
  BG.inVideo.srcObject = state.call.rawStream;
  BG.inVideo.play().catch(() => {});

  /* Erst die Bildgröße kennen (Hochformat vs. Querformat), dann die Ebenen bauen. */
  await warteAufVideo(BG.inVideo, 1500);
  const { W, H } = bgAusgabeGroesse();

  /* Bevorzugt GPU-Compositing (WebGL2) — sonst bleibt der 2D-Canvas-Weg. */
  if (!BG.glAktiv && glErlaubt() && BGGL.init()) {
    BG.glAktiv = true;
    BG.canvas = BGGL.canvas;
    BG.ctx = null;
  }
  if (BG.glAktiv) {
    if (BG.outStream) { BG.outStream.getTracks().forEach((t) => t.stop()); BG.outStream = null; }
    BGGL.resize(W, H);
    BGGL.setModus(BG.mode);
  } else if (!BG.canvas || BG.canvas.width !== W || BG.canvas.height !== H) {
    if (BG.outStream) { BG.outStream.getTracks().forEach((t) => t.stop()); BG.outStream = null; }
    baueBgEbenen(W, H);
  }
  renderStaticBg();
  BG.maskReady = false;
  BG.lastDraw = 0;
  BG.outStream = BG.canvas.captureStream(qual().fps);
  BG.running = true;
  BG.busy = false;
  BG.frames = 0;
  requestAnimationFrame(bgLoop);
  if (document.hidden) startBgHiddenTimer();   /* Tab liegt im Hintergrund */
}

function bgLoop(ts) {
  if (!BG.running) return;
  BG.raf = requestAnimationFrame(bgLoop);
  const v = BG.inVideo;
  if (!v || v.readyState < 2 || (!BG.seg && !BG.workerReady)) return;
  if (ts && ts - BG.lastDraw < (1000 / qual().fps)) return;   /* Ausgaberate laut Qualitätsstufe */
  BG.lastDraw = ts || 0;
  /* Dasselbe Kamerabild nicht doppelt verarbeiten (60-Hz-Bildschirm, 30-Hz-Kamera):
   * spart die Hälfte aller Textur-Uploads und Zeichenvorgänge. */
  if (LAB.dupSkip && v.currentTime === BG.lastFrameT && BG.maskReady) return;
  BG.lastFrameT = v.currentTime;
  drawBgFrame(v);                            /* jeden Frame mit der letzten Maske zeichnen */
  if (BG.workerReady && BG.worker) {
    /* Segmentierung läuft im Worker: Hauptthread bleibt frei. */
    if (ts - BG.lastSeg >= labSegMs()) { BG.lastSeg = ts || 0; sendeFrameAnWorker(v); }
    return;
  }
  if (BG.busy) return;
  if (ts - BG.lastSeg < labSegMs()) return;   /* Segmentierung seltener als die Ausgabe — spart deutlich Last */
  BG.lastSeg = ts || 0;
  BG.busy = true;
  try {
    BG.seg.segmentForVideo(v, performance.now(), (result) => {
      try { updateMask(result); }
      catch (err) { console.warn('Maske fehlgeschlagen:', err); }
      finally { BG.busy = false; if (result && result.close) result.close(); }
    });
  } catch (e) { BG.busy = false; console.warn('Segmentierung fehlgeschlagen:', e); }
}

/* ---- Segmentierung im Web Worker ------------------------------------------
 * Das Modell (MediaPipe) läuft im Worker; der Hauptthread schickt nur verkleinerte
 * Bildchen und bekommt die Maske zurück. Ohne Worker-Unterstützung (z. B. Safari)
 * bleibt der bisherige Weg im Hauptthread aktiv. */
const BG_MASK_W = 256, BG_MASK_H = 256;   /* Eingabegröße des Selfie-Segmenters */

function ensureBgWorker() {
  if (BG.workerTried) return BG.worker;
  BG.workerTried = true;
  if (!window.Worker || typeof OffscreenCanvas === 'undefined' || !window.createImageBitmap) return null;
  try {
    const w = new Worker('/bgworker.js', { type: 'module' });
    w.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.type === 'ready') {
        BG.workerReady = true;
        if (BG.workerWartet) { BG.workerWartet(true); BG.workerWartet = null; }
      } else if (m.type === 'mask') {
        BG.workerBusy = false;
        try { updateMaskAusWorker(m); } catch (err) { console.warn('Maske (Worker) fehlgeschlagen:', err); }
      } else if (m.type === 'error') {
        console.warn('BG-Worker meldet Fehler:', m.message);
        BG.workerBusy = false;
        /* Nur ein fehlgeschlagenes Laden ist fatal — ein einzelnes Bild nicht. */
        if (m.fatal) bgWorkerAus();
      }
    };
    w.onerror = (e) => { console.warn('BG-Worker-Fehler:', (e && e.message) || e); bgWorkerAus(); };
    w.postMessage({ type: 'init', url: BG_SEG_URL, model: BG_SEG_MODEL });
    BG.worker = w;
    return w;
  } catch (e) {
    console.warn('BG-Worker nicht verfügbar:', e);
    BG.worker = null;
    return null;
  }
}

function bgWorkerAus() {
  BG.workerReady = false;
  BG.workerBusy = false;
  BG.worker = null;
  if (BG.workerWartet) { BG.workerWartet(false); BG.workerWartet = null; }
}

/* Warten, bis der Worker das Modell geladen hat (oder aufgeben). */
function warteAufWorker(timeoutMs) {
  if (BG.workerReady) return Promise.resolve(true);
  if (!BG.worker) return Promise.resolve(false);
  return new Promise((res) => {
    BG.workerWartet = res;
    setTimeout(() => { if (BG.workerWartet === res) { BG.workerWartet = null; res(BG.workerReady); } }, timeoutMs);
  });
}

function sendeFrameAnWorker(v) {
  if (!BG.worker || !BG.workerReady || BG.workerBusy) return;
  if (!v || v.readyState < 2) return;
  BG.workerBusy = true;
  createImageBitmap(v, { resizeWidth: BG_MASK_W, resizeHeight: BG_MASK_H, resizeQuality: 'low' })
    .then((bmp) => {
      if (!BG.worker) { BG.workerBusy = false; bmp.close(); return; }
      BG.worker.postMessage({ type: 'frame', bitmap: bmp, ts: performance.now() }, [bmp]);
      /* Notbremse: kommt keine Maske zurück, weiter mit dem Hauptthread-Weg. */
      setTimeout(() => { if (BG.workerBusy) BG.workerBusy = false; }, 1500);
    })
    .catch(() => { BG.workerBusy = false; });
}

/* Statischen Hintergrund (Farbverlauf/Bild) einmalig vorrendern */
/* Leichter Verlauf der einfarbigen Fläche: oben links heller, unten rechts dunkler. */
function mischeFarbe(hex, richtung, anteil) {
  const h = String(hex || '#dbe4f0').replace('#', '');
  const n = h.length === 3 ? h.split('').map((ch) => ch + ch).join('') : h;
  const r = parseInt(n.slice(0, 2), 16) || 0, g = parseInt(n.slice(2, 4), 16) || 0, b = parseInt(n.slice(4, 6), 16) || 0;
  const ziel = richtung === 'weiss' ? 255 : 0;
  const mix = (a) => Math.max(0, Math.min(255, Math.round(a + (ziel - a) * anteil)));
  return '#' + [mix(r), mix(g), mix(b)].map((v) => v.toString(16).padStart(2, '0')).join('');
}
function bgVerlaufsFarben() {
  const basis = BG.color || '#dbe4f0';
  return { hell: mischeFarbe(basis, 'weiss', 0.35), dunkel: mischeFarbe(basis, 'schwarz', 0.32) };
}
function setzeVerlauf(an) {
  BG.verlauf = !!an;
  try { localStorage.setItem('teaming.bggrad', BG.verlauf ? '1' : '0'); } catch (e) { /* ignore */ }
  if ($('bg-grad')) $('bg-grad').checked = BG.verlauf;
  if (BG.mode === 'color') renderStaticBg();
}

function renderStaticBg() {
  if (BG.glAktiv) {
    if (BG.mode === 'color') {
      if (BG.verlauf) { const f = bgVerlaufsFarben(); BGGL.setFarbe(null, f.hell, f.dunkel); }
      else BGGL.setFarbe(BG.color, null, null);
    } else if (BG.mode === 'image' && BG.imageEl) BGGL.setBild(BG.imageEl);
    return;
  }
  if (!BG.bgStatic) return;
  const c = BG.bgStatic.getContext('2d'), w = BG.bgStatic.width, h = BG.bgStatic.height;
  c.clearRect(0, 0, w, h);
  if (BG.mode === 'color') {
    const basis = BG.color || '#dbe4f0';
    if (BG.verlauf) {
      const f = bgVerlaufsFarben();
      const g = c.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, f.hell);
      g.addColorStop(1, f.dunkel);
      c.fillStyle = g;
    } else {
      c.fillStyle = basis;
    }
    c.fillRect(0, 0, w, h);
  } else if (BG.mode === 'image' && BG.imageEl) {
    drawCover(c, BG.imageEl, w, h);
  }
}

/* Weiche (Smoothstep) + zeitlich geglättete Maske → weichere Kanten, weniger Flackern */
function updateMask(result) {
  const masks = result && result.confidenceMasks;
  if (!masks || !masks[0]) return;
  const m = masks[0];
  let f, max;
  if (typeof m.getAsFloat32Array === 'function') { f = m.getAsFloat32Array(); max = 1; }
  else if (typeof m.getAsUint8Array === 'function') { f = m.getAsUint8Array(); max = 255; }
  else return;
  maskeAnwenden(f, m.width, m.height, max);
}

/* Maske aus dem Worker-Puffer (f32 oder u8) übernehmen. */
function updateMaskAusWorker(m) {
  const f = m.kind === 'f32' ? new Float32Array(m.buf) : new Uint8Array(m.buf);
  maskeAnwenden(f, m.w, m.h, m.kind === 'f32' ? 1 : 255);
}

/* Gemeinsamer Kern: Maske weichzeichnen (Smoothstep) + zeitlich glätten (EMA). */
function maskeAnwenden(f, mw, mh, max) {
  if (!BG.maskCanvas) { BG.maskCanvas = document.createElement('canvas'); BG.maskData = null; }
  if (BG.maskCanvas.width !== mw || BG.maskCanvas.height !== mh || !BG.maskData) {
    BG.maskCanvas.width = mw; BG.maskCanvas.height = mh;
    BG.maskCtx = BG.maskCanvas.getContext('2d');
    BG.maskData = BG.maskCtx.createImageData(mw, mh);
    const d = BG.maskData.data;
    for (let k = 0; k < d.length; k += 4) { d[k] = 255; d[k + 1] = 255; d[k + 2] = 255; }
    BG.prevAlpha = new Float32Array(mw * mh);
  }
  const d = BG.maskData.data, prev = BG.prevAlpha;
  const n = Math.min(f.length, mw * mh);
  const kanten = maskKanten();
  for (let i = 0, j = 3; i < n; i++, j += 4) {
    let a = f[i] / max;
    /* Kante leicht zur Person ziehen: unter EDGE_LOW ganz transparent, über EDGE_HIGH
     * voll deckend, dazwischen weicher Übergang. Im GPU-Betrieb übernimmt das der
     * Shader — dann bleibt hier nur die reine Confidence (0..1). */
    if (!BG.glAktiv) {
      if (a <= kanten.low) a = 0;
      else if (a >= kanten.high) a = 1;
      else {
        const t = (a - kanten.low) / (kanten.high - kanten.low);
        a = t * t * (3 - 2 * t);
      }
    }
    a = prev[i] * (1 - MASK_EMA) + a * MASK_EMA;           /* EMA über die Zeit (Anti-Flicker) */
    prev[i] = a;
    d[j] = (a * 255) | 0;
  }
  BG.maskCtx.putImageData(BG.maskData, 0, 0);
  BG.maskReady = true;
  BG.maskSeq++;
}

/* EMA-Gewicht für die zeitliche Maskenglättung (Anti-Flicker): 0.8 neu / 0.2 alt. */
const MASK_EMA = 0.84;
/* Schwellen der Maskenkante (Confidence 0..1) — justierbar:
 * kleiner = mehr Person (feine Haare bleiben), größer = härterer Schnitt. */
const MASK_EDGE_LOW = 0.58, MASK_EDGE_HIGH = 0.85;
/* Bei „Farbe"/„Bild" liegt der ausgeschnittene Rand direkt am Kamerabild und
 * fällt dadurch härter auf als beim Weichzeichnen. Dort breiter überblenden —
 * kostet nichts, sind nur andere Schwellen im selben Shader. */
const MASK_EDGE_SOFT_LOW = 0.42, MASK_EDGE_SOFT_HIGH = 0.94;
function maskKanten() {
  return BG.mode === 'blur'
    ? { low: MASK_EDGE_LOW, high: MASK_EDGE_HIGH }
    : { low: MASK_EDGE_SOFT_LOW, high: MASK_EDGE_SOFT_HIGH };
}

/* Erosion der Maske (Person leicht schrumpfen, ~3-4 px): entfernt halbtransparente
 * Haar-/Schulterränder aus dem Hintergrund, bevor verwischt wird. */
function erodeMask() {
  const m = BG.maskCanvas;
  if (!m || !m.width) return m;
  if (!BG.maskErode) { BG.maskErode = document.createElement('canvas'); }
  const c = BG.maskErode;
  if (!BG.maskErodeCtx || c.width !== m.width || c.height !== m.height) {
    c.width = m.width; c.height = m.height;
    BG.maskErodeCtx = c.getContext('2d');
  }
  const x = BG.maskErodeCtx;
  const pad = Math.max(1, Math.round(m.width * 0.015));
  x.clearRect(0, 0, c.width, c.height);
  x.drawImage(m, 0, 0, m.width, m.height, pad, pad, c.width - 2 * pad, c.height - 2 * pad);
  return c;
}

/* Normalized Convolution: bg_only = frame * (1-Maske) und die invertierte Maske
 * werden identisch verwischt und dann durcheinander geteilt
 * (clean = blurred_bg / max(blurred_mask, eps)). Das verhindert, dass
 * Vordergrundfarben in den Hintergrund ausbluten (Halo / Color Bleeding). */
function renderCleanBlurBg(video) {
  const bw = BG.bgSmall.width, bh = BG.bgSmall.height;   /* 160x120: Blur auf 25 % Auflösung */
  if (!BG.bgOnly) return;
  const mask = erodeMask();
  const inv = 1;   /* invertierte Maske = Alpha des Hintergrunds */

  /* bg_only = Video, beschnitten auf (1 - Maske) */
  const o = BG.bgOnlyCtx;
  o.globalCompositeOperation = 'source-over';
  o.clearRect(0, 0, bw, bh);
  o.drawImage(video, 0, 0, bw, bh);
  o.globalCompositeOperation = 'destination-out';
  if (mask) o.drawImage(mask, 0, 0, bw, bh);
  o.globalCompositeOperation = 'source-over';

  /* inverse Maske als schwarzes Bild mit Alpha = (1 - Maske) */
  const mk = BG.bgMaskCtx;
  mk.globalCompositeOperation = 'source-over';
  mk.clearRect(0, 0, bw, bh);
  mk.fillStyle = '#000';
  mk.fillRect(0, 0, bw, bh);
  mk.globalCompositeOperation = 'destination-out';
  if (mask) mk.drawImage(mask, 0, 0, bw, bh);
  mk.globalCompositeOperation = 'source-over';

  /* identischer Blur auf beiden Ebenen */
  const bo = BG.bgOnlyBlurCtx, bm = BG.bgMaskBlurCtx;
  bo.clearRect(0, 0, bw, bh);
  bo.save(); bo.filter = 'blur(5px)'; bo.drawImage(BG.bgOnly, 0, 0); bo.restore();
  bm.clearRect(0, 0, bw, bh);
  bm.save(); bm.filter = 'blur(5px)'; bm.drawImage(BG.bgMask, 0, 0); bm.restore();

  /* Division: Farbe / max(Maskenalpha, eps) */
  const aData = bo.getImageData(0, 0, bw, bh);
  const mData = bm.getImageData(0, 0, bw, bh);
  if (!BG.bgCleanData) BG.bgCleanData = BG.bgCleanCtx.createImageData(bw, bh);
  const out = BG.bgCleanData.data;
  const A = aData.data, M = mData.data;
  for (let i = 0; i < out.length; i += 4) {
    const a = Math.max(M[i + 3] / 255, 0.06) * inv;
    out[i]     = Math.min(255, A[i] / a);
    out[i + 1] = Math.min(255, A[i + 1] / a);
    out[i + 2] = Math.min(255, A[i + 2] / a);
    out[i + 3] = 255;
  }
  BG.bgCleanCtx.putImageData(BG.bgCleanData, 0, 0);
}

/* Handy-Variante des Weichzeichnens: kleine Kopie des Bildes, dann hochskaliert mit
 * Unschärfe. Alles reine Zeichenbefehle auf der GPU — kein getImageData/putImageData
 * (die Readbacks sind auf dem Handy der Flaschenhals). */
function einfacherBlur(video) {
  if (!BG.bgSmall || !BG.bgCleanBig) return;
  const bw = BG.bgSmall.width, bh = BG.bgSmall.height;
  const bc = BG.bgSmallCtx;
  bc.clearRect(0, 0, bw, bh);
  bc.drawImage(video, 0, 0, bw, bh);
  const big = BG.bgCleanBigCtx;
  big.save();
  big.filter = 'blur(7px)';
  big.drawImage(BG.bgSmall, 0, 0, BG.bgCleanBig.width, BG.bgCleanBig.height);
  big.restore();
}

function drawBgFrame(video) {
  /* Labor: Maske zwischen zwei Segmentierungen mitführen (experimentell). */
  if (LAB.interp) maskeMitfuehren(video);
  /* GPU-Weg: Kamerabild + Maske + Hintergrund als Texturen, Shader schneidet aus. */
  if (BG.glAktiv) {
    const t0 = performance.now();
    BGGL.setModus(BG.mode);
    /* Labor: Maske nur bei Änderung hochladen — aus heißt: jedes Bild neu. */
    const seq = LAB.maskUpload ? BG.maskSeq : (BG.frames + 1000000);
    const mo = (LAB.interp && BG.maskOff && BG.maskCanvas) ? BG.maskOff : { x: 0, y: 0 };
    const mw = (BG.maskCanvas && BG.maskCanvas.width) || 1;
    const mh = (BG.maskCanvas && BG.maskCanvas.height) || 1;
    const kanten = maskKanten();
    BGGL.frame(video, BG.maskCanvas, kanten.low, kanten.high, seq, !!LAB.blurOnly, -mo.x / mw, -mo.y / mh);
    const dt = performance.now() - t0;
    BG.glMs = BG.glMs ? (BG.glMs * 0.9 + dt * 0.1) : dt;   /* gleitender Mittelwert */
    BG.frames++;
    return;
  }
  const ctx = BG.ctx, w = BG.canvas.width, h = BG.canvas.height;
  if (BG.mode === 'blur') {
    if (BG.maskReady) {
      /* Der verwischte Hintergrund ändert sich langsam: nur ~15x/s neu rechnen. */
      if (!BG.bgCleanAt || BG.lastDraw - BG.bgCleanAt > (BG_LIGHT ? 55 : 33)) {
        if (BG_LIGHT) {
          einfacherBlur(video);       /* GPU schonend, ohne Canvas-Auslesen */
        } else {
          renderCleanBlurBg(video);
          if (BG.bgCleanBigCtx) BG.bgCleanBigCtx.drawImage(BG.bgClean, 0, 0, BG.bgCleanBig.width, BG.bgCleanBig.height);
        }
        BG.bgCleanAt = BG.lastDraw;
      }
      ctx.drawImage(BG.bgCleanBig || BG.bgClean, 0, 0, w, h);
    } else {
      /* Maske noch nicht berechnet: einfacher Weichzeichner als Übergang */
      const bc = BG.bgSmallCtx, bw = BG.bgSmall.width, bh = BG.bgSmall.height;
      bc.save(); bc.filter = 'blur(6px)';
      bc.drawImage(video, -6, -6, bw + 12, bh + 12);
      bc.restore();
      ctx.drawImage(BG.bgSmall, 0, 0, w, h);
    }
  } else {
    ctx.drawImage(BG.bgStatic, 0, 0, w, h);
  }
  /* Labor: „nur weichzeichnen" — Person nicht ausschneiden. */
  if (LAB.blurOnly) { BG.frames++; return; }
  if (!BG.maskReady) { ctx.drawImage(video, 0, 0, w, h); BG.frames++; return; }
  BG.pctx.clearRect(0, 0, w, h);
  BG.pctx.drawImage(video, 0, 0, w, h);
  BG.pctx.globalCompositeOperation = 'destination-in';
  /* Nur die Maske weichzeichnen (1.5 px) — nicht das Kamerabild. Ergibt eine feine,
   * weiche Schnittkante (Feathering) ohne Rechenlast auf der CPU. */
  BG.pctx.save();
  if (LAB.interp && BG.maskOff && BG.maskCanvas) {
    /* Mitführung: Verschiebung von Maskenpixeln auf die Ausgabefläche umrechnen. */
    BG.pctx.translate(BG.maskOff.x * (w / BG.maskCanvas.width), BG.maskOff.y * (h / BG.maskCanvas.height));
  }
  BG.pctx.filter = 'blur(' + (BG.mode === 'blur' ? 1.5 : 2.8) + 'px)';
  BG.pctx.drawImage(BG.maskCanvas, 0, 0, w, h);
  BG.pctx.restore();
  BG.pctx.globalCompositeOperation = 'source-over';
  ctx.drawImage(BG.person, 0, 0);
  BG.frames++;
}

/* ---------------- Labor: Maske mitführen ------------------------------------
 * Zwischen zwei Segmentierungen bewegt sich die Person weiter. Aus der Bewegung
 * zweier stark verkleinerter Bilder (32×24) wird die Verschiebung geschätzt und
 * die alte Maske mitgezogen. Bewusst einfach/experimentell — per Schalter aus. */
const MOT = { canvas: null, ctx: null, prev: null, prevC: null, lastSeq: -1 };
function maskeMitfuehren(v) {
  if (!BG.maskReady || !BG.maskCanvas || !v || v.readyState < 2) return;
  const w = 32, h = 24;
  if (!MOT.canvas) {
    MOT.canvas = document.createElement('canvas');
    MOT.canvas.width = w; MOT.canvas.height = h;
    MOT.ctx = MOT.canvas.getContext('2d', { willReadFrequently: true });
  }
  let d;
  try { MOT.ctx.drawImage(v, 0, 0, w, h); d = MOT.ctx.getImageData(0, 0, w, h).data; }
  catch (e) { return; }
  if (MOT.lastSeq !== BG.maskSeq) {          /* neue Maske -> Verschiebung zurücksetzen */
    MOT.lastSeq = BG.maskSeq;
    MOT.prev = null; MOT.prevC = null;
    BG.maskOff = { x: 0, y: 0 };
  }
  if (!MOT.prev) { MOT.prev = Uint8ClampedArray.from(d); return; }
  let sx = 0, sy = 0, n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const diff = Math.abs(d[i] - MOT.prev[i]) + Math.abs(d[i + 1] - MOT.prev[i + 1]) + Math.abs(d[i + 2] - MOT.prev[i + 2]);
      if (diff > 30) { sx += x; sy += y; n++; }
    }
  }
  MOT.prev = Uint8ClampedArray.from(d);
  if (!n) return;
  const cx = sx / n, cy = sy / n;
  if (MOT.prevC) {
    const dx = (cx - MOT.prevC.x) * (BG.maskCanvas.width / w);
    const dy = (cy - MOT.prevC.y) * (BG.maskCanvas.height / h);
    /* Sprünge (Szenenwechsel/Fehltreffer) nicht mitziehen. */
    if (Math.abs(dx) <= 8 && Math.abs(dy) <= 8) {
      const max = BG.maskCanvas.width * 0.15;
      BG.maskOff.x = Math.max(-max, Math.min(max, BG.maskOff.x + dx));
      BG.maskOff.y = Math.max(-max, Math.min(max, BG.maskOff.y + dy));
    }
  }
  MOT.prevC = { x: cx, y: cy };
}

/* Pipeline mit den aktuellen Labor-Einstellungen neu starten (Renderer-Wechsel). */
function labPipelineNeu() {
  if (!BG.running) return;
  stopBgPipeline();
  BG.glAktiv = false;
  BG.canvas = null;
  BG.ctx = null;
  BG.lastFrameT = -1;
  BG.maskOff = { x: 0, y: 0 };
  MOT.lastSeq = -1; MOT.prev = null; MOT.prevC = null;
  Promise.resolve(startBgPipeline()).then(() => {
    if (state.call.active && BG.outStream) applyVideoTrack(BG.outStream.getVideoTracks()[0]);
  }).catch(() => { /* ignore */ });
}

function drawCover(ctx, img, w, h) {
  const ir = img.width / img.height, cr = w / h;
  let dw, dh, dx, dy;
  if (ir > cr) { dh = h; dw = h * ir; dx = (w - dw) / 2; dy = 0; }
  else { dw = w; dh = w / ir; dx = 0; dy = (h - dh) / 2; }
  ctx.drawImage(img, dx, dy, dw, dh);
}

/* Browser drosseln Hintergrund-Tabs: requestAnimationFrame stoppt dort. Damit das
 * gefilterte Bild trotzdem weiterläuft (statt einzufrieren), zeichnen wir im
 * Hintergrund über einen Timer mit ~2 Bildern/s weiter. */
let bgHiddenTimer = 0;
function startBgHiddenTimer() {
  if (bgHiddenTimer) return;
  bgHiddenTimer = setInterval(() => {
    if (!BG.running) return;
    const v = BG.inVideo;
    if (!v || v.readyState < 2 || !BG.seg) return;
    drawBgFrame(v);
    if (!BG.busy) {
      BG.busy = true;
      try {
        BG.seg.segmentForVideo(v, performance.now(), (r) => {
          try { updateMask(r); } catch (e) { /* ignore */ }
          finally { BG.busy = false; if (r && r.close) r.close(); }
        });
      } catch (e) { BG.busy = false; }
    }
  }, 500);
}
function stopBgHiddenTimer() {
  if (bgHiddenTimer) { clearInterval(bgHiddenTimer); bgHiddenTimer = 0; }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) startBgHiddenTimer();
  else stopBgHiddenTimer();
});

function stopBgPipeline() {
  stopBgHiddenTimer();
  BG.running = false;
  if (BG.raf) { cancelAnimationFrame(BG.raf); BG.raf = 0; }
  if (BG.inVideo) BG.inVideo.srcObject = null;
  if (BG.outStream) { BG.outStream.getTracks().forEach((t) => t.stop()); BG.outStream = null; }
  BG.busy = false;
  BG.workerBusy = false;
}

/* ---------------- Sprech-Erkennung (Mikrofonaktivität) ---------------------
 * Analysiert die Audio-Spur jeder Kachel (WebAudio-Analyser, kein Ausgabe-Audio)
 * und markiert die sprechende Kachel mit einem sichtbaren Rahmen (.speaking).
 * Hysterese verhindert Flackern. */
const VAD = { ctx: null, nodes: new Map(), raf: 0, last: 0 };
const VAD_ON = 0.022;
const VAD_OFF = 0.012;

function vadCtx() {
  if (!VAD.ctx) {
    const C = window.AudioContext || window.webkitAudioContext;
    if (!C) return null;
    VAD.ctx = new C();
  }
  if (VAD.ctx.state === 'suspended') VAD.ctx.resume().catch(() => {});
  return VAD.ctx;
}

function watchAudio(key, stream, tileEl) {
  if (!stream || !tileEl) return;
  if (!stream.getAudioTracks || !stream.getAudioTracks().length) return;
  if (VAD.nodes.has(key)) return;
  const ctx = vadCtx();
  if (!ctx) return;
  try {
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    an.smoothingTimeConstant = 0.4;
    src.connect(an);
    VAD.nodes.set(key, { an, buf: new Uint8Array(an.fftSize), el: tileEl, speaking: false });
  } catch (e) { return; }
  startVadLoop();
}

function unwatchAudio(key) {
  const n = VAD.nodes.get(key);
  if (n && n.el) n.el.classList.remove('speaking');
  VAD.nodes.delete(key);
}

function stopAllVad() {
  for (const key of [...VAD.nodes.keys()]) unwatchAudio(key);
  VAD.nodes.clear();
  if (VAD.raf) { cancelAnimationFrame(VAD.raf); VAD.raf = 0; }
}

function startVadLoop() {
  if (VAD.raf || !VAD.nodes.size) return;
  VAD.raf = requestAnimationFrame(vadLoop);
}

function vadLoop(ts) {
  VAD.raf = 0;
  if (!VAD.nodes.size) return;
  VAD.raf = requestAnimationFrame(vadLoop);
  if (ts && ts - VAD.last < 100) return;      /* ~10 Messungen/s genügen */
  VAD.last = ts || 0;
  for (const [key, n] of VAD.nodes) {
    if (!n.el || !n.el.isConnected) continue;
    n.an.getByteTimeDomainData(n.buf);
    let sum = 0;
    for (let i = 0; i < n.buf.length; i++) { const v = (n.buf[i] - 128) / 128; sum += v * v; }
    const rms = Math.sqrt(sum / n.buf.length);
    const on = n.speaking ? rms > VAD_OFF : rms > VAD_ON;
    if (on !== n.speaking) {
      n.speaking = on;
      n.el.classList.toggle('speaking', on);
    }
    if (key === 'self') { updateMicLevel(rms); presenceTick(); }
  }
}

/* Mikrofon-Button füllt sich von unten nach oben (--mic-level: 0..1).
 * Der Pegel fällt leicht ab, damit die Anzeige ruhig wirkt. */
let micLevelNow = 0;
function updateMicLevel(rms) {
  const btn = $('mic-btn');
  if (!btn) return;
  /* Sprachgerechte Kennlinie: leiser Rauschboden wird abgezogen, dann leicht
   * progressive Kurve — so füllt sich der Balken bei normalem Sprechen sichtbar,
   * ohne bei Hintergrundgeräuschen auszuschlagen. */
  const x = Math.max(0, Math.min(1, (rms - 0.005) / 0.115));
  const target = (state.call.active && state.call.micOn) ? Math.pow(x, 0.6) : 0;
  micLevelNow = target >= micLevelNow ? target : Math.max(target, micLevelNow - 0.09);
  btn.style.setProperty('--mic-level', micLevelNow.toFixed(3));
  btn.classList.toggle('off', !state.call.micOn);
}
function resetMicLevel() {
  micLevelNow = 0;
  const btn = $('mic-btn');
  if (btn) { btn.style.setProperty('--mic-level', '0'); btn.classList.remove('off'); }
}

/* ---------------- Diagnose-Anzeige (?debug=1) ----------------
 * Zeigt live, was auf dem Gerät passiert — gedacht für Handy-Tests. */
function startDiagnose() {
  if (!/[?&]debug/.test(location.search) || $('diag')) return;
  const box = document.createElement('div');
  box.id = 'diag';
  box.className = 'diag';
  document.body.appendChild(box);
  window.__letzterFehler = window.__letzterFehler || '';
  window.addEventListener('error', (e) => { window.__letzterFehler = String(e.message).slice(0, 120); });
  window.addEventListener('unhandledrejection', (e) => { window.__letzterFehler = String((e.reason && e.reason.message) || e.reason).slice(0, 120); });
  const tick = () => {
    if (!$('diag')) return;
    /* Durchsatz des Hintergrundfilters: Bilder/s, Masken/s, Zeichenzeit (GL). */
    const jetztPerf = performance.now();
    const dT = box._tPrev ? Math.max(0.001, (jetztPerf - box._tPrev) / 1000) : 1;
    const dfps = Math.round((BG.frames - (box._fPrev || 0)) / dT);
    const dmask = Math.round(((BG.maskSeq || 0) - (box._mPrev || 0)) / dT);
    box._tPrev = jetztPerf; box._fPrev = BG.frames; box._mPrev = BG.maskSeq || 0;
    const ls = state.call.localStream;
    const spuren = ls ? [...ls.getTracks()].map((t) => t.kind + '/' + t.readyState + (t.enabled ? '' : '(aus)')).join(', ') : 'keine';
    const peers = [...state.call.peers.entries()].map(([id, p]) => '#' + id + '[ice:' + p.pc.iceConnectionState + ' verb:' + p.pc.connectionState + ' sendet:' + p.pc.getSenders().map((x) => (x.track ? x.track.kind : '-')).join('+') + ']');
    const v = document.querySelector('#tile-self video');
    const z = [
      'Adresse: ' + location.origin,
      'sicherer Kontext: ' + window.isSecureContext,
      'Dokument erlaubt Kamera/Mikro: ' + (document.featurePolicy ? (document.featurePolicy.allowsFeature('camera') + '/' + document.featurePolicy.allowsFeature('microphone')) : 'unbekannt'),
      'Freigabe: ' + (window.__permStand || 'unbekannt'),
      'ICE-Server: ' + ICE.servers.length + (ICE.geladen ? '' : ' (laedt)'),
      'Anruf aktiv: ' + state.call.active,
      'Kacheln: ' + document.querySelectorAll('.video-grid .video-tile').length + ' [' + [...document.querySelectorAll('.video-grid .video-tile')].map((t) => t.id).join(', ') + ']',
      'eigenes Bild: ' + (v ? (v.videoWidth + 'x' + v.videoHeight + ' paused:' + v.paused + ' bereit:' + v.readyState) : 'keine Kachel'),
      'eigene Spuren: ' + spuren,
      'eigener Ton: ' + (ls ? (ls.getAudioTracks().map((t) => t.label + '|' + t.readyState + '|stumm:' + t.muted + '|an:' + t.enabled).join(', ') || 'KEINE TONSPUR') : '-'),
      'Mikrofonpegel: ' + micLevelNow.toFixed(3) + ' (mic an: ' + state.call.micOn + ')',
      'Ausgabe: ' + (storedDevice('audiooutput') || 'Standard') + (HTMLMediaElement.prototype.setSinkId ? '' : ' (nicht unterstuetzt)'),
      'Gegenstellen: ' + (peers.length ? peers.join(' ') : 'keine'),
      'Hintergrund: ' + ($('bg-mode') ? $('bg-mode').value : '-'),
      'Filter laeuft: ' + BG.running + ' Maske:' + BG.maskReady,
      'Filter-Leistung: ' + dfps + ' B/s · Maske ' + dmask + '/s · ' + (BG.glAktiv ? 'WebGL' : 'Canvas2D') + (BG.glMs ? ' (' + BG.glMs.toFixed(1) + ' ms/Bild)' : '') + (BG.workerReady ? ' · Worker' : ''),
      'Bereich: ' + (document.body.dataset.panel || '-'),
      'Hinweis: ' + (document.getElementById('bg-hint') ? document.getElementById('bg-hint').textContent : ''),
      'Fehler: ' + (window.__letzterFehler || '-'),
    ];
    box.innerHTML = '';
    z.forEach((t) => { const d = document.createElement('div'); d.textContent = t; box.appendChild(d); });
  };
  setInterval(tick, 1000);
  tick();
}

/* ---------------- Filter-Labor: Bedienung ---------------------------------- */
function initLab() {
  const box = $('lab');
  if (!box) return;
  const zeige = (an) => box.classList.toggle('hidden', !an);
  if (/[?&]lab/.test(location.search)) zeige(true);
  if ($('lab-close')) $('lab-close').onclick = () => zeige(false);
  const feld = (name) => box.querySelector('[data-lab="' + name + '"]');
  const sync = () => {
    ['dupSkip', 'maskUpload', 'interp', 'blurOnly'].forEach((k) => { const f = feld(k); if (f) f.checked = !!LAB[k]; });
    const s = feld('segRate'); if (s) s.value = String(Number(LAB.segRate) || 0);
    const r = feld('renderer'); if (r) r.value = LAB.renderer;
  };
  const aendern = (name, wert) => {
    if (name === 'segRate') LAB.segRate = Number(wert) || 0;
    else if (name === 'renderer') LAB.renderer = wert;
    else LAB[name] = !!wert;
    labSpeichern();
    if (name === 'interp' && !LAB.interp) { BG.maskOff = { x: 0, y: 0 }; MOT.lastSeq = -1; }
    /* Renderer-Wechsel wirkt erst nach einem Neustart der Pipeline. */
    if (name === 'renderer') labPipelineNeu();
  };
  box.querySelectorAll('[data-lab]').forEach((f) => {
    f.onchange = () => aendern(f.dataset.lab, f.type === 'checkbox' ? f.checked : f.value);
  });
  if ($('lab-all-on')) $('lab-all-on').onclick = () => {
    Object.assign(LAB, { dupSkip: true, maskUpload: true, segRate: 0, interp: true, blurOnly: false, renderer: 'auto' });
    labSpeichern(); sync(); labPipelineNeu();
  };
  if ($('lab-all-off')) $('lab-all-off').onclick = () => {
    Object.assign(LAB, { dupSkip: false, maskUpload: false, segRate: 0, interp: false, blurOnly: false, renderer: 'auto' });
    labSpeichern(); sync(); labPipelineNeu();
  };
  if ($('lab-restart')) $('lab-restart').onclick = () => labPipelineNeu();
  sync();
  let prevF = 0, prevM = 0, prevT = performance.now();
  setInterval(() => {
    if (box.classList.contains('hidden')) return;
    const t = performance.now();
    const dt = Math.max(0.001, (t - prevT) / 1000);
    const fps = Math.round((BG.frames - prevF) / dt);
    const ms = Math.round(((BG.maskSeq || 0) - prevM) / dt);
    prevF = BG.frames; prevM = BG.maskSeq || 0; prevT = t;
    const z = $('lab-metrics');
    if (!z) return;
    z.textContent = BG.running
      ? fps + ' B/s · Maske ' + ms + '/s · ' + (BG.glAktiv ? 'WebGL' : 'Canvas2D') + (BG.glMs ? ' · ' + BG.glMs.toFixed(1) + ' ms/Bild' : '')
      : 'Filter läuft nicht (erst einem Raum mit Kamera beitreten)';
  }, 1000);
}

boot();
ladeIceServer();
startDiagnose();
initQualitaetSelect();
restoreBgImage();
initLab();
