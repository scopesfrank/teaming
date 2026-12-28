🌐 [English](README.md) · [Deutsch](README.de.md)

# Teaming

[![CI](https://github.com/scopesfrank/teaming/actions/workflows/ci.yml/badge.svg)](https://github.com/scopesfrank/teaming/actions/workflows/ci.yml)

Helles, freundliches Tool für **Kurs-Teilnehmer** - unabhängig von MS Teams.
Fokus-MVP mit den drei wichtigsten Funktionen:

1. **Chat** - Gruppenchat pro Raum, Echtzeit (WebSocket).
2. **Videocall** - Kamera/Mikrofon im Raum (WebRTC, Mesh).
3. **Bildschirmfreigabe** - eigenen Bildschirm/Fenster im Call teilen (`getDisplayMedia`).

## Start

```bash
cd ./teaming
npm install
npm start
```
→ App unter **http://localhost:8010** (Port 8010).

Architektur: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · Threat Model: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) ·
Tests: [docs/TESTING.md](docs/TESTING.md) · Sicherheit: [SECURITY.md](SECURITY.md) · [CHANGELOG.md](CHANGELOG.md).

## Bedienung

1. Registrieren (Name, E-Mail, Passwort) oder einloggen.
2. Raum wählen/anlegen (z. B. „Allgemein" - der Standardraum existiert bereits).
3. Links Chat schreiben; die **Meeting-Ansicht ist standardmäßig in der Mitte** (Video-Grid),
   der Chat rechts. Zwischen den Spalten sitzen **Zieh-Anker**: mit der Maus ziehen ändert
   die Breite, **Doppelklick** setzt zurück. Die Breiten werden im Browser **gemerkt**.
   Die mittlere Spalte bleibt dabei immer die größte (jede Seite max. 33 %).
4. Die **Anruf-Steuerung liegt oben in der Topbar**: Auswahlfelder **🎤 Mikrofon** und
   **🎥 Kamera** (Gerät live wechselbar), dann „📹 Anruf starten / Beitreten", 🎤 Mic,
   🎥 Kamera, 🪞 Spiegeln, 🖥️ **Bildschirm teilen**, 📴 Verlassen.
5. **Video-Grid** (im Meeting-Fenster): mehrere Teilnehmer verteilen sich automatisch in
   Kacheln (mehrere Spalten/Zeilen, scrollbar). Ein einzelner Teilnehmer wird auf max.
   520 px begrenzt und zentriert. Die **Teilnehmerliste** darunter zeigt alle Namen
   **nebeneinander** (umbrechend).
6. **Virtueller Hintergrund** (Topbar, immer sichtbar; im Anruf automatisch aktiv):
   Standard ist **Weichzeichnen** - beim Anrufstart wird der Hintergrund sofort unscharf.
   - *Weichzeichnen* - Hintergrund unscharf, Person scharf, ohne Farbausbluten an den
     Kanten (**Standard**).
   - *Einfarbig* - frei wählbare Hintergrundfarbe (Farbfeld).
   - *Eigenes Bild* - **Bild-URL** eintragen **oder** „📁 Lokales Bild" wählen
     (Datei vom Rechner; bleibt lokal im Browser - Bild und URL werden für das nächste Mal
     gemerkt).
   - *Aus* - normales Kamerabild (letzter Eintrag in der Liste).




## Handys ohne Zertifikat-Installation (empfohlen)

Ein selbstsigniertes Zertifikat ist **kein** gangbarer Dauerweg: Mobil-Browser verweigern auf
solchen Seiten Kamera und Mikrofon. MS Teams & Co. funktionieren, weil sie auf einer echten
Domain mit **öffentlich vertrauenswürdigem** Zertifikat laufen (Let's Encrypt).

Zwei Wege dorthin:

**A) Sofort testen - Cloudflare-Tunnel (kein Konto, kein Zertifikat am Handy):**

```bash
TEAMING_HTTP=1 node server.js                      # App lokal auf http://localhost:8010
cloudflared tunnel --url http://localhost:8010     # cloudflared muss im PATH liegen
# -> gibt eine https://<zufall>.trycloudflare.com Adresse aus (gültiges Zertifikat)
```

> `cloudflared` (Cloudflare, Apache-2.0) ist **nicht** mitgeliefert - bei Cloudflare
> herunterladen und in den `PATH` legen. Die `start*.cmd`-Skripte finden es im `PATH`
> oder unter `./tools/cloudflared.exe` / `../tools/cloudflared.exe`, falls vorhanden.

Diese Adresse am Handy öffnen: keine Warnung, keine Installation, Kamera funktioniert.
Nach außen ist die Adresse **öffentlich erreichbar** (Anmeldung nötig) und der Name ändert
sich bei jedem Neustart - für den Dauerbetrieb ein Cloudflare-Konto/eigene Domain nutzen.

**B) Dauerbetrieb - echte Domain + Let's Encrypt:**

Auf dem Server (z. B. beim Bekannten) Domain auf die Maschine zeigen lassen, dann übernimmt
z. B. Caddy das Zertifikat automatisch:

```
teaming.example.de {
    reverse_proxy localhost:8010
}
```

Kein Zertifikat, keine Warnung, kein TUNNEL - das ist der Weg für echte Kursteilnehmer.

**C) Nur im eigenen WLAN - eigene CA** (`node scripts/make-cert.cjs`, CA am Handy
installieren). Funktioniert, ist aber der unschönste Weg (siehe unten).

## HTTPS (wichtig für Handys)

Browser geben **Kamera und Mikrofon nur in einem sicheren Kontext** frei - `https://` oder
`localhost`. Über `http://<IP>:8010` fragt ein Handy **gar nicht** nach der Freigabe; die App
meldet das jetzt auch ausdrücklich.

```bash
node scripts/make-cert.cjs        # erzeugt certs/cert.pem + certs/key.pem (localhost + LAN-IPs)
# Server neu starten -> er nutzt das Zertifikat automatisch und spricht https
```

- Aufruf am Handy: `https://<IP-des-Rechners>:8010`
- Der Browser warnt beim ersten Mal (selbstsigniert) → bestätigen.
- Zurück auf http (z. B. für Tests): `TEAMING_HTTP=1 node server.js`.

**Ehrlicher Hinweis:** Manche Mobil-Browser verweigern Kamera/Mikrofon trotz bestätigter
Warnung bei einem selbstsignierten Zertifikat. Dann hilft nur ein **vertrauenswürdiges**
Zertifikat - z. B. ein Tunnel mit echtem Zertifikat (Cloudflare/ngrok) oder das Zertifikat
am Handy installieren und als vertrauenswürdig bestätigen.

## Räume, Rollen & Supervisor

- **Anlegen:** jeder angemeldete Nutzer darf Räume anlegen. Der **Ersteller ist Administrator**
  seines Raums.
- **Rollen:** `Administrator` (umbenennen, Mitglieder und Rollen verwalten, Raum löschen) ·
  `Moderator` (umbenennen, Mitglieder verwalten) · `Mitglied` (mitmachen).
- **Geschlossene Räume:** Räume stehen in der Liste für alle sichtbar (mit Benutzerzahl),
  **Zugriff haben nur Mitglieder** - Nicht-Mitglieder sehen ein Schloss und können weder
  lesen noch schreiben noch telefonieren.
- **Einstellungen:** Zahnrad im Raumkopf (nur Admin/Moderator/Supervisor) - Name ändern,
  Mitglieder per E-Mail hinzufügen, Rolle ändern, entfernen, Raum löschen.
- **Supervisor:** eigener Zugang mit Vollzugriff auf **alle** Räume (Verwaltungsknopf in der
  Kopfzeile und im Dashboard). **Wer Supervisor ist, steht in `supervisor.json`** -
  Name + E-Mail, **kein Passwort** (die Adresse ist eindeutig und entscheidet):

```json
{ "name": "Vor- und Nachname", "email": "vorname.nachname@example.org" }
```

  - Datei anlegen: `supervisor.example.json` nach `supervisor.json` kopieren und ausfüllen.
    Sie ist in `.gitignore`, liegt außerhalb von `public/` (wird nie ausgeliefert) und
    sollte zusätzlich per Dateirechten geschützt werden: `node scripts/protect-supervisor.cjs`.
  - Konto + Kennwort anlegen (Kennwort landet nur als Hash in der Datenbank; ohne Angabe
    wird ein zufälliges erzeugt und einmalig angezeigt):

```bash
node scripts/setup-supervisor.cjs [passwort]
node scripts/make-supervisor.js [email] [passwort]
```

  - Die genannte Adresse ist für Selbstregistrierung **gesperrt** - sonst könnte sich jeder,
    der die Adresse kennt, selbst zum Supervisor machen. Ohne `supervisor.json` gilt weiter
    das alte DB-Kennzeichen (`is_supervisor`).

## Sicherheit (Härtung)

- **Signaturschlüssel:** liegt in `.teaming-secret` (beim ersten Start zufällig erzeugt,
  nicht ausgeliefert, in `.gitignore`) oder in `JWT_SECRET`. Kein Standardgeheimnis mehr
  im Quelltext.
- **Header:** CSP, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`,
  `Cross-Origin-Opener-Policy`, `Permissions-Policy` (Kamera/Mikrofon nur eigene Seite).
- **Bremse:** Login max. 10 Versuche / 15 min (je Adresse + E-Mail), Registrierung max. 10/h,
  API max. 600/min je Client-IP, WebSocket max. 200 Nachrichten / 10 s je Verbindung.
- **WebSocket:** nur Seiten derselben Herkunft (Schutz vor fremden Seiten mit Anmelde-Cookie).
- **Fehler:** interne Fehler werden ohne Stacktrace als JSON beantwortet; unbekannte
  API-Pfade liefern JSON-404; Anfragetexte sind begrenzt (JSON: 256 kB; Medien-Uploads: 25 MB Standard).
- **Auslieferung:** nur `public/`; Punktdateien gesperrt; `supervisor.json`, `.teaming-secret`
  und `certs/` liegen außerhalb.
- **Netz:** läuft der Zugriff ausschließlich über Tunnel/Proxy, `TEAMING_TRUST_PROXY=1`
  setzen, damit die echte Client-IP (X-Forwarded-For) in die Bremsen eingeht.

## Datenschutz

Teaming läuft **vollständig lokal** - keine Cloud, keine Fremddienste, kein Tracking,
keine Analyse. Ausgehende Verbindungen entstehen nur dort, wo der Browser sie braucht:
STUN `stun.l.google.com` für Video, die PDF.js- und optionalen MediaPipe-Bundles samt
Segmentierungs-Modell (jsDelivr / Google Storage) und eine vom Nutzer eingefügte Bild-URL. Personenbezogene Daten (Name, E-Mail, Passwort-Hash, Chat-Nachrichten)
liegen in der lokalen SQLite-Datei `teaming.db`, die **nie** Teil des Repos oder des
Deploy-Ordners ist.

- **Datenminimierung:** pro Konto werden nur Name, E-Mail und ein bcrypt-Passwort-Hash gespeichert
  (dazu die technischen Felder `id`, `created_at` und `is_supervisor`; außerdem Chat-Nachrichten,
  Medien-Metadaten und Reaktionen in der lokalen DB - siehe unten).
  Kein 2FA, keine Telefonnummer, keine Adresse.
- **Nachrichten:** pro Raum in der lokalen Datenbank; die Datei steht in `.gitignore`
  und wird nicht ausgeliefert (`supervisor.json`, `.teaming-secret`, `certs/` liegen
  außerhalb von `public/`).
- **Löschen / Export:** `teaming.db` entfernen (nach `backups/` verschieben, nie
  Laufzeitdaten löschen) löscht alle Konten und Räume; im MVP gibt es keinen Export.
- **Betreiber**, die das Tool für Dritte laufen lassen, sind selbst nach Art. 13 DSGVO
  informationspflichtig - das `.env`- und kontenarme Design ist ein Ausgangspunkt;
  für echte Kurse einen Datenschutzhinweis ergänzen.

## Mobilansicht

Auf schmalen Bildschirmen (unter 900 px) wird **immer nur ein Bereich** angezeigt -
umschaltbar über die Reiter **Chat / Meeting / Räume** unten am Kopf. Keine Überlappung mehr.

## Sicherheit beim Kamerabild

Wird ein Hintergrundfilter gewählt und **kann er nicht angewendet werden**, bleibt das Bild
**schwarz - sichtbar und übertragen**. Es gibt keinen automatischen Rückfall auf das
ungefilterte Bild. Freigeben lässt es sich nur ausdrücklich über „Kamera ungefiltert zeigen"
oder die Auswahl „Aus".



## Wenn Geräte in verschiedenen Netzen sind (TURN)

Videobild läuft direkt zwischen den Geräten. Im **gleichen** Netz klappt das über
STUN. Bei **restriktiven Netzen oder striktem NAT** (Rechner im LAN, Handy im WLAN/Gastnetz oder im
Mobilfunk) braucht es zusätzlich einen **TURN-Server** - sonst kommt bei manchen Teilnehmern kein Bild
an (die Teilnehmerliste wird trotzdem angezeigt, denn die läuft über den Server).

Einrichtung:

1. TURN-Server betreiben (z. B. coturn auf dem Server mit öffentlicher IP):

```bash
# scripts/coturn.conf anpassen (Benutzer/Passwort), dann:
turnserver -c scripts/coturn.conf
# Ports freigeben: 3478 (UDP/TCP) und 49152-65535 (UDP)
```

2. Die Zugangsdaten dem Client bekannt machen - Datei `public/ice.json` anlegen
   (Vorlage: `public/ice.example.json`):

```json
{ "iceServers": [
  { "urls": "stun:stun.l.google.com:19302" },
  { "urls": "turn:DEIN-SERVER:3478", "username": "teaming", "credential": "..." },
  { "urls": "turn:DEIN-SERVER:3478?transport=tcp", "username": "teaming", "credential": "..." }
] }
```

Der Client lädt diese Datei automatisch beim Start. Danach funktionieren Anrufe auch
zwischen unterschiedlichen Netzen.

## Teilen-Ansicht

Sobald jemand seinen Bildschirm teilt, wechselt das Meeting-Fenster in die **Bühnen-Ansicht**:
der geteilte Inhalt wird groß dargestellt, alle Teilnehmer rutschen in eine **horizontal
scrollbare Leiste** darunter (Kacheln à ~168 px). Endet das Teilen, kommt das normale Raster
zurück. Wer teilt, wird über den Server an alle gemeldet - die Kachel trägt zusätzlich den
Hinweis „🖥️ <Name> teilt den Bildschirm".

## Aktivität: systemweit statt nur im Browserfenster

In **Chrome/Edge** nutzt die Status-Ampel die **Idle Detection API**: sie meldet systemweit,
ob am Rechner gearbeitet wird - auch in anderen Programmen - und ob der Bildschirm gesperrt
ist. Beim ersten Anruf fragt der Browser dafür einmal um Erlaubnis.

In allen anderen Browsern (Firefox, Safari, Handys) gibt es diese Schnittstelle nicht; dort
zählt weiterhin nur die Eingabe **im Browserfenster**.

## Sprechen, Spiegeln & Bildschirm teilen

- **Sprech-Anzeige:** Wer spricht, dessen Kachel bekommt einen **grünen Rahmen**
  (Mikrofonaktivität wird lokal ausgewertet, mit Hysterese gegen Flackern).
- **Kamera spiegeln:** Button 🪞 **Spiegeln** (Standard: an) - spiegelt das eigene
  Kamerabild in der eigenen Kachel; die Einstellung wird gemerkt. Beim Bildschirm-Teilen
  wird nicht gespiegelt.
- **Kein ungefiltertes Aufblitzen:** Beim Anrufstart (und beim Wieder-Einschalten der
  Kamera) ist das Bild **schwarz**, bis der Hintergrundfilter wirklich steht - sichtbar
  **und** übertragen. Erst dann wird das Bild freigegeben. Das Modell wird beim Anmelden
  vorgeladen, übliche Schwarzdauer unter 1 Sekunde.
- **Bildschirm teilen:** Beim Teilen sieht **der Teilende** klar, was gesendet wird -
  seine eigene Kachel wechselt auf die **geteilte Quelle** und bekommt einen
  **hervorgehobenen Rahmen**; darüber erscheint die Leiste
  „Du teilst: Monitor / Bildschirm" bzw. „Fenster - <Titel>" plus **Teilen beenden**.
  Zusätzlich umrandet **Chrome selbst** das geteilte Fenster/den Monitor nativ.

## Chat

- **Senden:** Nachricht schreiben, Enter/Senden. Die **Smiley-Auswahl schließt sich
  beim Senden** automatisch.
- **Teilnehmer-Farben:** Jeder Avatar-Kreis bekommt eine eigene, gedeckte Pastellfarbe
  (pro Raum der Reihe nach vergeben, damit sie sich nicht wiederholen). Der **Text bleibt
  neutral** - so sind die Teilnehmer unterscheidbar, ohne dass das Lesen unruhig wird.
- **Antworten:** Nachricht überfahren → **↩** anklicken. Über dem Eingabefeld erscheint
  das Zitat; die Antwort zeigt es oben in der Nachricht.
- **Reaktionen (Kenntnisnahme):** Nachricht überfahren → **😊** anklicken und ein Emoji
  wählen. Die Emojis hängen **unter der Nachricht**, überlappen leicht und zeigen per
  **Tooltip, wer** reagiert hat (z. B. „👍 von Anna, Ben"). Erneutes Klicken auf ein
  eigenes Emoji entfernt die Reaktion.

## Test

```bash
cd ./teaming
npm test
```
Prüft: alle 11 Dateien in `tests/` (`node --test`, derzeit 80 Tests): Server-Ebene
(`api.test.js`, `security.test.js`, `medien.test.js`, `ratelimit.test.js`,
`cleanup.test.js` - `GET /` = 200, Registrierung/Login, Raum+Nachricht (REST), Antwort mit
Zitat (reply_to), Emoji-Reaktionen, Echtzeit-Chat-Broadcast, WebRTC-Signaling-Relay,
Security-Header, Rate-Limits, Medien-Auslieferung, Raum-Aufräumskript) und DOM/UI
(`a11y.test.js`, `beitritt-dialog.test.js`, `chat-layout.test.js`, `links.test.js`,
`ui-neu.test.js`, `ui-supervisor.test.js`) über headless Chrome. Die CI führt die
komplette Suite aus; die UI-Tests brauchen Chrome (`/usr/bin/google-chrome` auf dem
Runner, sonst `CHROME_PATH`) und werden ohne Chrome automatisch übersprungen.

## Technik

- Node.js + Express + `ws` + `node:sqlite` (`teaming.db`), Port 8010.
- Auth: lokale Accounts, `bcryptjs`-Hash, JWT im httpOnly-Cookie. Kein 2FA.
- Frontend: statisches HTML/CSS/JS (`public/`), kein Build-Schritt.

## Virtueller Hintergrund - Voraussetzung

Die Segmentierung lädt MediaPipe (Selfie Segmentation) beim ersten Aktivieren aus dem
Internet (jsDelivr-CDN). Ohne Internetzugang bleibt „Aus". Das Modell läuft lokal im
Browser; das Kamerabild verlässt den Rechner nicht zusätzlich. Während einer
**Bildschirmfreigabe** gilt der Hintergrund-Effekt nur fürs Kamerabild, nicht für den Screen.

## Hinweis zu Videocalls (NAT/TURN)

WebRTC nutzt Mesh mit STUN `stun:stun.l.google.com:19302`. Innerhalb eines
Netzwerks funktioniert das direkt. Bei **restriktiven Firmennetzen oder striktem NAT**
ist zusätzlich ein **TURN-Server** nötig (`iceServers` in `public/ice.json`, die App lädt `/ice.json`) - ohne TURN
kann bei manchen Teilnehmern kein Bild ankommen. Für den Kursbetrieb im selben
Netz/über gängige Anschlüsse reicht STUN.

Bewusst nicht enthalten: Threads, Cloud-Anbindung (OneDrive/SharePoint),
Kalender, 1:1-DMs, Aufzeichnung, Breakout Rooms.

## Deployment (Deploy-Ordner)

Der Betriebsordner `teaming-deploy` wird aus der Quelle `teaming` erzeugt. Nach **jeder** Änderung ausführen:

```bash
cd ./teaming
node scripts/sync-deploy.cjs
```

Kopiert nur die zum Betreiben nötigen Dateien (u. a. `server.js`, `db.js`, `public/`, `scripts/`, `package.json`) nach `teaming-deploy` - ohne `tests/`, `node_modules/`, Datenbank, Zertifikate und Logs. Unveränderte Dateien werden nicht angefasst; es wird nur gelöscht, was der Sync selbst früher angelegt hat (`.deploy-manifest.json`). Zielordner optional als Argument: `node scripts/sync-deploy.cjs [zielordner]` (Standard: `.\teaming-deploy`).

## Status

Fokus-MVP (Version 0.1.0) - funktionsfähig und durch Tests abgedeckt. Umgesetzt: Chat, Videocall, Bildschirmfreigabe, Räume/Rollen/Supervisor, virtueller Hintergrund, Härtung. Geprüft über `npm test` (siehe „Test"). Bewusst nicht enthalten: Threads, Cloud-Anbindung, Kalender, 1:1-DMs, Aufzeichnung, Breakout Rooms.

##

## Entwicklung & Provenienz

Dieses Projekt wurde aus Sicherheitsgründen zunächst in einer isolierten lokalen Umgebung entwickelt. Das öffentliche Repository startet mit einem bereinigten Snapshot; es enthält nicht die ursprüngliche private Commit-Historie. Die Weiterentwicklung erfolgt inkrementell in diesem Repository - mit öffentlicher CI und Release-Tags zu Meilensteinen. Alle Secrets und umgebungsspezifischen Daten wurden vor der Veröffentlichung entfernt.
