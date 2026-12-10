# Architecture

Teaming is a self-hosted, WebRTC-based team communication app: text chat, video calls,
screen sharing, rooms/roles and a client-side virtual background. It runs as a single
Node.js process plus a local SQLite file - no cloud services.

## Components

- **Server** (`server.js`): Express + `ws`. Serves the static client from `public/`,
  exposes the JSON API (`/api/...`) and the WebSocket endpoint for signalling, chat and presence.
- **Persistence** (`db.js`): local SQLite via Node's built-in `node:sqlite` (`teaming.db`).
  Tables: `users`, `rooms`, `room_members`, `messages`, `media`, `reactions`.
- **Media**: files are stored as files under `media/` (not as BLOBs); the DB holds only references.
- **Client** (`public/app.js` + helpers): vanilla JS/HTML/CSS. Camera capture via `getUserMedia`,
  one peer connection per participant (WebRTC **mesh** - no media server), chat/presence over WebSocket.
- **Virtual background** (`public/bgworker.js`, `public/bgwebgl.js`): MediaPipe selfie segmentation
  runs in a Web Worker; compositing in WebGL2 (Canvas2D fallback).
- **Ops scripts** (`scripts/`): certificate generation, supervisor setup, secret rotation, deploy sync, release gate.

## Data flow

1. Client authenticates (`/api/login`) and receives a JWT.
2. Room membership and roles are checked server-side on every API call.
3. Real-time chat, edits and presence are relayed over WebSocket to room members only.
4. Audio/video/screen are peer-to-peer (mesh); the server relays only SDP/ICE.
5. The background filter is applied locally before the track is published.

## Trust boundaries

- The server is the trust anchor for auth, roles and message history.
- Media streams are peer-to-peer between browsers; the server does not see them.
- The background filter runs client-side; the server never receives the unfiltered camera feed.
