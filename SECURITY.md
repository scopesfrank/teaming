# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities **privately** - do not open a public issue.

- Preferred: GitHub's [private vulnerability reporting](https://github.com/scopesfrank/teaming/security/advisories/new)
  (repository **Security** tab -> "Report a vulnerability").
- Alternatively, reach out via [LinkedIn](https://linkedin.com/in/scotti-frank).

I aim to acknowledge a report within a few days and to keep you updated on the fix.

## Scope

In scope: the Node.js server (`server.js`, `db.js`, `ratelimit.js`, `supervisor.js`),
the WebSocket signalling/relay and the static client in `public/`.

## Security model (what the server is designed to do)

- Passwords are stored as bcrypt hashes; sessions use signed JWTs.
- Every API call re-checks room membership and roles server-side.
- Chat, edits and presence are relayed only to members of the room.
- WebSocket connections from foreign origins are rejected.
- Security headers are set; uploaded media is served to room members only, never inline for unsafe types.
- The virtual background filter runs entirely client-side; the server never receives the raw camera feed.

## Known limitations

- Chat is **not** end-to-end encrypted - the server stores message history and can read it by design.
- The video call is a WebRTC **mesh**: it scales to small groups, not large meetings.
- Media files are stored unencrypted on the server's disk under `media/`.
- **JWTs are not individually revocable:** logout (`POST /api/logout`) only clears the cookie; a copied token stays valid until it expires.
- **Rate limits are in-memory, per process** (`ratelimit.js`): a server restart resets the counters, and several server instances do not share them.

## Supported versions

The project is at an early stage; security fixes target the latest `master`.
