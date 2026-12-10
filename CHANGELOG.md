# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-10
Initial public snapshot (sanitized). First public release; the repository does not
contain the original private commit history - see "Development & provenance" in the README.

### Added
- Text chat with rooms, message editing/deletion and emoji reactions.
- WebRTC video call (peer-to-peer mesh) with join dialog (background, quality, camera, mic, output).
- Screen sharing with an own stage and picture-in-picture.
- Rooms, roles (admin/moderator/member) and a supervisor role for room management.
- In-chat media (images inline, other files as download), delivered to room members only.
- Client-side virtual background (MediaPipe selfie segmentation in a Web Worker, WebGL2 with Canvas2D fallback); the camera image never leaves the device.
- Hardening: bcrypt password hashing, JWT auth, WebSocket origin checks, rate limiting, security headers, input validation.
- Test suite (`npm test`, `node:test`) covering API/WebSocket server behaviour and DOM/UI flows.
