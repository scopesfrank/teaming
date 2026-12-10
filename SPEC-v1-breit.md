# Teaming — SPEC (Phase 1 MVP)

Projekt-Root: `C:\Users\User\Hermes\teaming\`
Stand: 13.11.2026 — Frank Scotti.

## Ziel
Kollaborations-App (Teams-Klon) mit **heller, freundlicher Oberfläche**.
Diese Phase = MVP. Video/Cloud-Kalender/Cloud-Dateiablage NICHT in dieser Phase.

## Stack (verbindlich, wie Projekt `callcenter`)
- Node.js + Express + `ws` (WebSocket) + `better-sqlite3` (SQLite-Datei `teaming.db`)
- Auth: lokale Accounts (Name/E-Mail/Passwort), `bcrypt`-Hash, JWT im httpOnly-Cookie. Kein 2FA.
- Frontend: statisches HTML/CSS/JS (vanilla, kein Build-Schritt), helles freundliches Theme.
- Port: **8010** (nicht 8001 — das ist callcenter).
- Start: `npm start` → Server läuft, `GET /` liefert Login/App.

## Funktionsumfang Phase 1
1. **Auth & Profil**: Registrieren, Login, Logout. Profilseite (Anzeigename, E-Mail, Avatar-Initialen, Status-Text).
2. **Teams & Kanäle**: Team erstellen; Team hat Kanäle (Standard „Allgemein"); Kanal erstellen. Sidebar zeigt Teams → Kanäle.
3. **Beiträge & Antworten (Threads)**: In einem Kanal Beitrag schreiben; auf Beitrag antworten (Thread, `parent_id`). Threads aufklappbar.
4. **1:1- und Gruppenchat**: Direktnachrichten zwischen Nutzern; Gruppenchat mit mehreren Nutzern. Echtzeit über WebSocket.
5. **Chat-Features**: Text, einfache Formatierung (**fett**, *kursiv*, `code`), Emojis, Lesebestätigung (gelesen-Häkchen), @-Erwähnungen (Hervorhebung + Benachrichtigungs-Markierung).
6. **Datei-Upload**: Upload in Kanal-Reiter „Dateien"; Datei wird lokal unter `teaming/uploads/` gespeichert, Metadaten in DB, Download-Link. (Lokale Ablage, KEINE Cloud.)

## Nicht in Phase 1
- WebRTC Audio/Video, Screen Sharing, Meeting-Tools, Breakout Rooms
- OneDrive/SharePoint, Google-Kalender-Sync
- GIFs externer Anbieter (GIF-URL-Einfügen reicht)

## Datenmodell (Kern)
- `users(id, name, email, pw_hash, status_text, created_at)`
- `teams(id, name, owner_id, created_at)`
- `team_members(team_id, user_id, role)` — role: owner|member
- `channels(id, team_id, name, created_at)`
- `messages(id, channel_id, dm_id, user_id, parent_id, body, created_at)` — channel ODER dm
- `dms(id, name, is_group, created_at)` + `dm_members(dm_id, user_id)`
- `reads(message_id, user_id, read_at)`
- `files(id, channel_id, uploader_id, filename, stored_name, size, mime, created_at)`

## Akzeptanzkriterien (muss real verifiziert werden)
- `npm start` startet ohne Fehler, `GET /` → HTTP 200.
- Registrierung + Login funktionieren (belegt per curl: User anlegen, Login-Token erhalten).
- Zwei Browser-Sessions können in einem Kanal in Echtzeit Nachrichten austauschen (WS-Broadcast).
- Thread-Antwort erscheint unter dem Beitrag.
- Datei-Upload liefert gespeicherte Datei + Download-Link.
- UI ist hell/freundlich (weiße/near-white Flächen, Akzentfarbe, abgerundete Karten).
- `npm test` bzw. ein Testscript prüft Kern-API (Auth, Message-Create, Thread, Upload).

## Auslieferung
- `README.md` im Projekt-Root: Start-Anleitung, Port, Testbefehl.
- `.gitignore` (node_modules, teaming.db, uploads/).
