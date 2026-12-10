# Threat model

A lightweight, honest threat model for the current (MVP) state. "Mitigated" means a
control exists in the code; "Open" means it is a known gap.

## Assets

- User credentials and sessions (JWT signing key in `.teaming-secret`).
- Room content: chat messages, presence, uploaded media.
- Availability of the server and the real-time channels.

## Threats and status

| Threat | Example | Status |
|---|---|---|
| Credential theft | password spraying, weak passwords | Password hashing (bcrypt) + login rate-limiting (429 with `Retry-After`). |
| Session forgery | forged/stolen token | Signed JWT; rotating the key (`.teaming-secret`) invalidates all sessions. |
| Cross-site WebSocket hijacking | foreign page opens a WS to the server | Origin check on the WS handshake. |
| XSS via chat | HTML/script in a message or filename | Output escaping; unsafe upload types are never served inline. |
| Path traversal | crafted media filename | Uploaded names are sanitized; media served by id, not by path. |
| Unauthorized access | reading another room's messages/media | Membership/role checks on every API call and on media delivery. |
| Denial of service | flooding API/WS | Rate limiting (baseline). |
| Eavesdropping on media | on-path observer | WebRTC DTLS-SRTP (transport encryption); **no E2EE**, see below. |

## Open / accepted risks

- **No end-to-end encryption for chat**: the server can read message history. By design for a self-hosted MVP.
- **Mesh does not scale**: beyond small groups the call degrades; a media server (SFU) is out of scope here.
- **Media at rest**: files under `media/` are unencrypted on the server disk.
- **Supervisor file**: `supervisor.json` and `.teaming-secret` must stay out of the repo (they are gitignored) and out of backups that leave the host.
