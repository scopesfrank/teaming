# Teaming - SPEC (fokussierter MVP)

Projekt-Root: Repo-Wurzel (dieser Ordner)
Stand: 13.11.2026 - Frank Scotti. **Fokus-Version. Diese Datei gilt.** (Alte breite Fassung: SPEC-v1-breit.md - ignorieren.)

## Ziel
Kleines, helles, freundliches Tool für **Kurs-Teilnehmer**, um unabhängig von
MS Teams in Kontakt zu bleiben. Bewusst minimal - komplexe Funktionen bleiben weg.

## Die 3 Kern-Funktionen (Priorität)
1. **Chat** - Gruppenchat pro Kurs-Raum, Echtzeit über WebSocket.
2. **Videocall** - Kamera/Mikrofon im Raum (WebRTC, Mesh).
3. **Bildschirmfreigabe** - eigenen Bildschirm (oder Fenster) im Call teilen.

## Stack
- Node.js + Express + `ws` + `node:sqlite`, Port **8010**.
- Auth: einfache lokale Accounts (Name/E-Mail/Passwort), bcrypt + JWT-Cookie. Kein 2FA.
- Frontend: statisches HTML/CSS/JS, helles Theme, kein Build-Schritt.
- Video: **WebRTC Mesh** (kleine Gruppen), Signaling über vorhandenen WebSocket-Server,
  STUN `stun:stun.l.google.com:19302`. (TURN optional über public/ice.json; ohne TURN kann es in restriktiven Netzen/über NAT Probleme geben - siehe README.)

## Funktionsumfang (NUR das)
- Login/Registrieren, Anzeigename.
- **Räume** (= Kurse): Raum anlegen, Raum-Liste, Raum betreten. Standardraum „Allgemein".
- **Chat im Raum**: Text senden, Echtzeit-Broadcast, Emojis, einfache Formatierung
  (**fett**, *kursiv*, `code`).
- **Call im Raum**: „Anruf starten"/„Beitreten" → Video-Grid aller Teilnehmer,
  Mic-/Kamera-Toggle, „Bildschirm teilen" (getDisplayMedia), Verlassen.
- Teilnehmerliste im Raum.

## Bewusst WEGGELASSEN (nicht bauen)
OneDrive/SharePoint, Google-Kalender, GIFs extern, 1:1-DMs, Lesebestätigungen,
Breakout Rooms, Aufzeichnung, Live-Untertitel.
(Antworten/Threads mit `reply_to`, Datei-Upload/Medien, Team-Rollenverwaltung und
Hintergrundunschärfe sind inzwischen umgesetzt - siehe „Entschieden nach dem MVP".)

## Datenmodell (Stand der DB, `db.js`)
- `users(id, name, email, pw_hash, created_at, is_supervisor)`
- `rooms(id, name, owner_id, created_at)`
- `messages(id, room_id, user_id, body, created_at, reply_to, media_id, edited_at)`
- `media(id, room_id, user_id, name, mime, size, file, created_at)` - Dateien liegen in `media/`, nicht als BLOB in der DB
- `reactions(message_id, user_id, emoji, created_at)`
- `room_members(room_id, user_id, role, created_at)`

## Akzeptanzkriterien (real verifizieren)
- `npm start` → `GET /` = 200.
- Registrierung + Login funktionieren (per curl belegt).
- Zwei Clients tauschen im selben Raum Echtzeit-Nachrichten aus (WS-Broadcast belegt).
- WebRTC-Signaling vorhanden: Server vermittelt offer/answer/ICE zwischen Teilnehmern
  eines Raums (Signaling-Pfad im Test mindestens durch Nachricht-Relay belegt).
- Video-UI: Grid + Mic/Kamera/Bildschirm-Buttons sichtbar, helles freundliches Design.
- README.md mit Start, Port, Test, TURN-Hinweis.

## Auslieferung
- README.md, .gitignore (node_modules, teaming.db).

## Entschieden nach dem MVP (Stand 21.11.2026)
Diese Punkte sind über den ursprünglichen Fokus hinaus beschlossen und gebaut.
Sie gelten zusätzlich - der MVP-Abschnitt oben bleibt die Basis.

**Räume & Rollen**
- Ersteller eines Raums = **Administrator** dieses Raums. Dazu Rollen **Moderator** und **Mitglied**.
- Jeder darf Räume anlegen. Nur der Raum-Admin darf seinen Raum entfernen.
- **Supervisor** (Frank) hat einen eigenen Login, um Räume zu verwalten und zu entfernen.
- Raumliste zeigt die Anzahl der Teilnehmer je Raum. Beim Betreten erscheint ein
  Bestätigungsdialog („Raum betreten?") mit den aktiven Kamera-/Mikro-Einstellungen.

**Layout & Video**
- Mitte = größtes Fenster (Videocall), Chat ist sekundär. Breiten via Zieh-Anker, persistent.
- Hintergrund weichzeichnen ist **Standardeinstellung**; Hintergrundbild oder -farbe
  wählbar, auch lokale Bilder. „Aus" ist der letzte Eintrag in der Liste.
- Sprechender Teilnehmer bekommt einen sichtbaren Rahmen. Kamera spiegeln.
- Beim Bildschirmteilen sieht der Teilende, was er teilt (Rahmen um Fenster/Monitor).
- Smartphone: horizontal scrollbare Teilnehmerleiste, geteiltes Bild groß.

**Reaktionen & Status**
- Maximal **2 Emoji-Reaktionen pro Benutzer** je Nachricht; Tooltip zeigt, wer reagiert hat.
- Inaktivitäts-Ampel, systemweit (nicht nur im Browser-Tab); Reset bei Maus/Tastatur.

**Kamera & Berechtigungen**
- Niemals ein ungefiltertes Kamerabild übertragen. Schlägt der Filter fehl, wird das Bild
  schwarz statt roh gesendet.
- Berechtigungen am Smartphone **vor** dem Beitritt abfragen.
- HTTPS über **Cloudflare-Tunnel** (`cloudflared`), kein selbstsigniertes Zertifikat, das
  man am Telefon installieren muss. Intern läuft der Server auf http Port 8010.

**Mobile UI**
- Einfarbige Icons statt mehrfarbiger; Button-Label „Anrufen / Beitreten".
- Keine Info-Texte, die das Layout zerstören (z. B. „Hintergrund wird weichgezeichnet" entfernt).
