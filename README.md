🌐 [English](README.md) · [Deutsch](README.de.md)

# Teaming

[![CI](https://github.com/scopesfrank/teaming/actions/workflows/ci.yml/badge.svg)](https://github.com/scopesfrank/teaming/actions/workflows/ci.yml)

A bright, friendly tool for **course participants** - independent of MS Teams.
A focus MVP with the three most important features:

1. **Chat** - group chat per room, real-time (WebSocket).
2. **Video call** - camera/microphone in the room (WebRTC, mesh).
3. **Screen sharing** - share your own screen/window in the call (`getDisplayMedia`).

## Start

```bash
cd ./teaming
npm install
npm start
```
→ App at **http://localhost:8010** (port 8010).

Design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · Threat model: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) ·
Tests: [docs/TESTING.md](docs/TESTING.md) · Security: [SECURITY.md](SECURITY.md) · [CHANGELOG.md](CHANGELOG.md).

## Usage

1. Register (name, email, password) or log in.
2. Choose/create a room (e.g. "Allgemein" - the default room already exists).
3. Write in the chat on the left; the **meeting view is in the center by default**
   (video grid), the chat on the right. Between the columns sit **drag handles**: dragging
   with the mouse changes the width, a **double-click** resets it. The widths are **remembered**
   in the browser. The middle column always stays the largest (each side max. 33 %).
4. The **call controls are at the top in the top bar**: dropdowns **🎤 Microphone** and
   **🎥 Camera** (device switchable live), then "📹 Start / Join call", 🎤 Mic,
   🎥 Camera, 🪞 Mirror, 🖥️ **Share screen**, 📴 Leave.
5. **Video grid** (in the meeting window): several participants are automatically distributed
   into tiles (multiple columns/rows, scrollable). A single participant is limited to max.
   520 px and centered. The **participant list** below shows all names
   **side by side** (wrapping).
6. **Virtual background** (top bar, always visible; automatically active during a call):
   The default is **blur** - when the call starts the background is immediately blurred.
   - *Blur* - background blurred, person sharp, without color bleeding at the
     edges (**default**).
   - *Solid color* - freely selectable background color (color picker).
   - *Custom image* - enter an **image URL** **or** choose "📁 Local image"
     (file from your computer; stays local in the browser - image and URL are
     remembered for next time).
   - *Off* - normal camera image (last entry in the list).

## Phones without certificate installation (recommended)

A self-signed certificate is **not** a viable permanent solution: mobile browsers refuse
camera and microphone on such pages. MS Teams & co. work because they run on a real
domain with a **publicly trusted** certificate (Let's Encrypt).

Two ways there:

**A) Test immediately - Cloudflare tunnel (no account, no certificate on the phone):**

```bash
TEAMING_HTTP=1 node server.js                      # App locally at http://localhost:8010
cloudflared tunnel --url http://localhost:8010     # cloudflared must be on your PATH
# -> outputs an https://<random>.trycloudflare.com address (valid certificate)
```

> `cloudflared` (Cloudflare, Apache-2.0) is **not** bundled - download it from Cloudflare
> and put it on your `PATH`. The `start*.cmd` scripts pick it up from the `PATH` or from
> `./tools/cloudflared.exe` / `../tools/cloudflared.exe` if present.

Open this address on the phone: no warning, no installation, camera works.
Externally the address is **publicly reachable** (login required) and the name changes
on every restart - for continuous operation use a Cloudflare account/your own domain.

**B) Continuous operation - real domain + Let's Encrypt:**

On the server (e.g. at the friend's place) point the domain at the machine, then e.g.
Caddy takes over the certificate automatically:

```
teaming.example.de {
    reverse_proxy localhost:8010
}
```

No certificate, no warning, no TUNNEL - that is the way for real course participants.

**C) Only on your own WLAN - your own CA** (`node scripts/make-cert.cjs`, install the CA on
the phone). Works, but is the least elegant way (see below).

## HTTPS (important for phones)

Browsers only grant **camera and microphone in a secure context** - `https://` or
`localhost`. Over `http://<IP>:8010` a phone **does not even ask** for permission; the app
now states this explicitly too.

```bash
node scripts/make-cert.cjs        # creates certs/cert.pem + certs/key.pem (localhost + LAN IPs)
# Restart the server -> it uses the certificate automatically and speaks https
```

- Access on the phone: `https://<IP-of-the-computer>:8010`
- The browser warns the first time (self-signed) → confirm.
- Back to http (e.g. for tests): `TEAMING_HTTP=1 node server.js`.

**Honest note:** Some mobile browsers refuse camera/microphone despite a confirmed
warning with a self-signed certificate. Then only a **trusted** certificate helps -
e.g. a tunnel with a real certificate (Cloudflare/ngrok) or installing the certificate
on the phone and confirming it as trusted.

## Rooms, roles & supervisor

- **Creating:** every logged-in user may create rooms. The **creator is administrator**
  of their room.
- **Roles:** `Administrator` (rename, manage members and roles, delete room) ·
  `Moderator` (rename, manage members) · `Member` (take part).
- **Closed rooms:** rooms are visible in the list for everyone (with user count),
  **only members have access** - non-members see a lock and can neither
  read nor write nor call.
- **Settings:** gear icon in the room header (only admin/moderator/supervisor) - change name,
  add members by email, change role, remove, delete room.
- **Supervisor:** a separate access with full access to **all** rooms (management button in the
  header and in the dashboard). **Who is supervisor is defined in `supervisor.json`** -
  name + email, **no password** (the address is unique and decides):

```json
{ "name": "First and last name", "email": "[EMAIL]" }
```

  - Create the file: copy `supervisor.example.json` to `supervisor.json` and fill it in.
    It is in `.gitignore`, lies outside `public/` (is never served) and
    should additionally be protected via file permissions: `node scripts/protect-supervisor.cjs`.
  - Create account + password (the password only ends up as a hash in the database; without
    specification a random one is generated and shown once):

```bash
node scripts/setup-supervisor.cjs [password]
node scripts/make-supervisor.js [email] [password]
```

  - The named address is **blocked** for self-registration - otherwise anyone who
    knows the address could make themselves supervisor. Without `supervisor.json` the old
    DB flag (`is_supervisor`) still applies.

## Security (hardening)

- **Signing key:** lies in `.teaming-secret` (randomly generated on first start,
  not served, in `.gitignore`) or in `JWT_SECRET`. No default secret in the
  source code anymore.
- **Headers:** CSP, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`,
  `Cross-Origin-Opener-Policy`, `Permissions-Policy` (camera/microphone only own page).
- **Throttling:** login max. 10 attempts / 15 min (per address + email), registration max. 10/h,
  API max. 600/min per client IP, WebSocket max. 200 messages / 10 s per connection.
- **WebSocket:** only pages of the same origin (protection against foreign pages with login cookie).
- **Errors:** internal errors are answered as JSON without stack trace; unknown
  API paths return JSON-404; request bodies are limited (JSON: 256 kB; media uploads: 25 MB by default).
- **Serving:** only `public/`; dotfiles blocked; `supervisor.json`, `.teaming-secret`
  and `certs/` lie outside.
- **Network:** if access runs exclusively via tunnel/proxy, set `TEAMING_TRUST_PROXY=1`
  so that the real client IP (X-Forwarded-For) is included in the throttling.

## Data protection

Teaming runs **entirely locally** - no cloud, no external services, no tracking,
no analytics. The outbound connections are the ones the browser needs: STUN
`stun.l.google.com` for video, the PDF.js and optional MediaPipe bundles plus the
segmentation model (jsDelivr / Google storage), and any image URL a user pastes. Personal data (name, email, password hash, chat messages) stays in the
local SQLite file `teaming.db`, which is **never** part of the repository or the
deploy folder.

- **Data minimization:** for an account only name, email and a bcrypt password hash are stored
  (plus the technical fields `id`, `created_at` and `is_supervisor`; in addition, chat messages,
  media metadata and reactions lie in the local DB - see below).
  No 2FA, no phone number, no address.
- **Messages:** stored per room in the local database; the DB file is in `.gitignore`
  and is not served (`supervisor.json`, `.teaming-secret`, `certs/` lie outside `public/`).
- **Deletion / export:** remove `teaming.db` (move it to `backups/`, never delete live
  data) to erase all accounts and rooms; there is no built-in export in the MVP.
- **Operators** running the tool for third parties are themselves responsible under
  Art. 13 GDPR (information duties) - see the `.env`-free, account-less design as a
  starting point, and add a privacy notice for real courses.

## Mobile view

On narrow screens (below 900 px) **only one area** is shown at a time -
switchable via the tabs **Chat / Meeting / Rooms** at the bottom of the header. No more overlap.

## Camera image security

If a background filter is selected and **it cannot be applied**, the image stays
**black - visible and transmitted**. There is no automatic fallback to the
unfiltered image. It can only be released explicitly via "Show camera unfiltered"
or the selection "Off".

## When devices are in different networks (TURN)

The video image runs directly between the devices. If they are in the **same** network, this works via
STUN. For **restrictive networks or strict NAT** (e.g. a computer in the LAN, a phone in the WLAN/guest
network or on mobile data) a **TURN server** is additionally needed - otherwise no image can arrive for
some participants (the participant list is still shown, because it runs via the server).

Setup:

1. Operate a TURN server (e.g. coturn on the server with a public IP):

```bash
# adapt scripts/coturn.conf (user/password), then:
turnserver -c scripts/coturn.conf
# open ports: 3478 (UDP/TCP) and 49152-65535 (UDP)
```

2. Make the credentials known to the client - create the file `public/ice.json`
   (template: `public/ice.example.json`):

```json
{ "iceServers": [
  { "urls": "stun:stun.l.google.com:19302" },
  { "urls": "turn:YOUR-SERVER:3478", "username": "teaming", "credential": "..." },
  { "urls": "turn:YOUR-SERVER:3478?transport=tcp", "username": "teaming", "credential": "..." }
] }
```

The client loads this file automatically on start. Afterwards calls also work
between different networks.

## Share view

As soon as someone shares their screen, the meeting window switches to the **stage view**:
the shared content is shown large, all participants slide into a **horizontally
scrollable bar** below (tiles of ~168 px). When sharing ends, the normal grid
returns. Who is sharing is reported to everyone via the server - the tile additionally carries the
note "🖥️ <Name> is sharing the screen".

## Activity: system-wide instead of only in the browser window

In **Chrome/Edge** the status light uses the **Idle Detection API**: it reports system-wide
whether work is being done on the computer - also in other programs - and whether the screen is locked.
On the first call the browser asks for permission once.

In all other browsers (Firefox, Safari, phones) this interface does not exist; there only the input
**in the browser window** counts.

## Speaking, mirroring & screen sharing

- **Speaking indicator:** whoever is speaking gets a **green border** on their tile
  (microphone activity is evaluated locally, with hysteresis against flickering).
- **Mirror camera:** button 🪞 **Mirror** (default: on) - mirrors your own
  camera image in your own tile; the setting is remembered. Screen sharing
  is not mirrored.
- **No unfiltered flash:** when the call starts (and when the camera is switched on again)
  the image is **black** until the background filter is really in place - visible
  **and** transmitted. Only then is the image released. The model is
  preloaded at login, usual black duration under 1 second.
- **Share screen:** while sharing **the sharer** clearly sees what is being sent -
  their own tile switches to the **shared source** and gets a
  **highlighted border**; above it the bar
  "You are sharing: Monitor / Screen" or "Window - <Title>" appears plus **Stop sharing**.
  In addition **Chrome itself** natively outlines the shared window/monitor.

## Chat

- **Send:** write message, Enter/Send. The **emoji picker closes**
  automatically on sending.
- **Participant colors:** every avatar circle gets its own, muted pastel color
  (assigned in order per room, so they don't repeat). The **text stays
  neutral** - so participants are distinguishable without making reading restless.
- **Reply:** hover over message → click **↩**. Above the input field the quote appears;
  the reply shows it at the top of the message.
- **Reactions (acknowledgement):** hover over message → click **😊** and choose an emoji.
  The emojis hang **below the message**, overlap slightly and show via
  **tooltip who** reacted (e.g. "👍 from Anna, Ben"). Clicking your own emoji again
  removes the reaction.

## Test

```bash
cd ./teaming
npm test
```
Checks: all 11 files in `tests/` (`node --test`, currently 80 tests): server-level
(`api.test.js`, `security.test.js`, `medien.test.js`, `ratelimit.test.js`,
`cleanup.test.js` - `GET /` = 200, registration/login, room+message (REST), reply with
quote (reply_to), emoji reactions, real-time chat broadcast, WebRTC signaling relay,
security headers, rate limiting, media delivery, room cleanup) and DOM/UI
(`a11y.test.js`, `beitritt-dialog.test.js`, `chat-layout.test.js`, `links.test.js`,
`ui-neu.test.js`, `ui-supervisor.test.js`) via headless Chrome. CI runs the full suite;
the UI tests need Chrome (`/usr/bin/google-chrome` on the runner, otherwise
`CHROME_PATH`) and skip automatically when no Chrome is available.

## Tech

- Node.js + Express + `ws` + `node:sqlite` (`teaming.db`), port 8010.
- Auth: local accounts, `bcryptjs` hash, JWT in httpOnly cookie. No 2FA.
- Frontend: static HTML/CSS/JS (`public/`), no build step.

## Virtual background - prerequisite

Segmentation loads MediaPipe (Selfie Segmentation) from the internet
(jsDelivr CDN) on first activation. Without internet access it stays "Off". The model
runs locally in the browser; the camera image does not leave the computer additionally. During a
**screen share** the background effect applies only to the camera image, not to the screen.

## Note on video calls (NAT/TURN)

WebRTC uses mesh with STUN `stun:stun.l.google.com:19302`. Within a
network this works directly. With **restrictive corporate networks or strict NAT**
a **TURN server** is additionally needed (`iceServers` in `public/ice.json`, the app loads `/ice.json`) - without TURN
no image can arrive for some participants. For course operation in the same
network/via common connections STUN is sufficient.

Deliberately not included: threads, cloud connection (OneDrive/SharePoint),
calendar, 1:1 DMs, recording, breakout rooms.

## Deployment (deploy folder)

The operation folder `teaming-deploy` is generated from the source `teaming`. After **every** change, run:

```bash
cd ./teaming
node scripts/sync-deploy.cjs
```

Copies only the files needed to operate (incl. `server.js`, `db.js`, `public/`, `scripts/`, `package.json`) into `teaming-deploy` - without `tests/`, `node_modules/`, database, certificates and logs. Unchanged files are left untouched; only what the sync itself created earlier (`.deploy-manifest.json`) is removed. Optional target folder as argument: `node scripts/sync-deploy.cjs [target folder]` (default: `.\teaming-deploy`).

## Status

Focus MVP (version 0.1.0) - functional and covered by tests. Implemented: chat, video call, screen sharing, rooms/roles/supervisor, virtual background, hardening. Verified via `npm test` (see "Test"). Deliberately not included: threads, cloud connection, calendar, 1:1 DMs, recording, breakout rooms.

##

## Development & provenance

This project was initially developed in an isolated local environment for security reasons. The public repository starts with a sanitized snapshot; it does not contain the original private commit history. Future development is done incrementally in this repository with public CI and release tags at milestones. All secrets and environment-specific data were removed before publication.
