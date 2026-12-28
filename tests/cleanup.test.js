'use strict';
/**
 * Teaming - Aufraeumskript: Testraeume entfernen, Medien mitnehmen (node --test).
 *
 * Prueft scripts/cleanup-rooms.cjs gegen eine temporaere DB und einen eigenen
 * Medienordner (TEAMING_DB / TEAMING_MEDIA_DIR):
 *  - Trockenlauf loescht nichts (Raum, Medien-Zeile und Datei bleiben).
 *  - --apply entfernt Raum, Medien-Zeile und die Datei im Medienordner und
 *    laesst andere Raeume und fremde Dateien in media/ unberuehrt.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createDb } = require('../db');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'cleanup-rooms.cjs');

function vorbereiten() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teaming-cleanup-'));
  const dbPath = path.join(tmp, 'teaming.db');
  const mediaDir = path.join(tmp, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });

  const db = createDb(dbPath);
  const raumId = Number(db.prepare("INSERT INTO rooms (name, owner_id) VALUES (?, NULL)").run('Neu Cleanup-Test').lastInsertRowid);
  const projektId = Number(db.prepare("INSERT INTO rooms (name, owner_id) VALUES (?, NULL)").run('Projekt Management').lastInsertRowid);
  const email = 'cleanup' + String.fromCharCode(64) + 'example.test';
  const userId = Number(db.prepare("INSERT INTO users (name, email, pw_hash) VALUES (?, ?, ?)").run('Test', email, 'x').lastInsertRowid);

  const datei = 'cleanup-test-datei.txt';
  const fremd = 'fremde-datei.txt';
  fs.writeFileSync(path.join(mediaDir, datei), 'inhalt');
  fs.writeFileSync(path.join(mediaDir, fremd), 'bleibt');

  db.prepare('INSERT INTO media (room_id, user_id, name, mime, size, file) VALUES (?, ?, ?, ?, ?, ?)')
    .run(raumId, userId, 'test.txt', 'text/plain', 6, datei);
  db.prepare('INSERT INTO messages (room_id, user_id, body) VALUES (?, ?, ?)').run(raumId, userId, 'hallo');
  db.close();

  return { tmp, dbPath, mediaDir, raumId, projektId, datei, fremd };
}

function lauf(ctx, ...args) {
  return execFileSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, TEAMING_DB: ctx.dbPath, TEAMING_MEDIA_DIR: ctx.mediaDir },
    encoding: 'utf8',
  });
}

test('cleanup-rooms: Trockenlauf loescht weder Raum noch Medien', () => {
  const ctx = vorbereiten();
  try {
    const out = lauf(ctx);
    assert.match(out, /Entfernen \(1\):/);
    assert.match(out, /Trockenlauf/);

    const db = createDb(ctx.dbPath);
    assert.ok(db.prepare('SELECT id FROM rooms WHERE id = ?').get(ctx.raumId), 'Raum muss bleiben');
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM media WHERE room_id = ?').get(ctx.raumId).c, 1);
    db.close();
    assert.ok(fs.existsSync(path.join(ctx.mediaDir, ctx.datei)), 'Mediendatei muss bleiben');
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});

test('cleanup-rooms --apply entfernt Raum, media-Zeilen und Mediendateien', () => {
  const ctx = vorbereiten();
  try {
    lauf(ctx, '--apply');

    const db = createDb(ctx.dbPath);
    assert.strictEqual(db.prepare('SELECT id FROM rooms WHERE id = ?').get(ctx.raumId), undefined, 'Testraum muss weg sein');
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM media WHERE room_id = ?').get(ctx.raumId).c, 0, 'media-Zeilen muessen weg sein');
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM messages WHERE room_id = ?').get(ctx.raumId).c, 0);
    assert.ok(db.prepare('SELECT id FROM rooms WHERE id = ?').get(ctx.projektId), 'anderer Raum muss bleiben');
    db.close();

    assert.ok(!fs.existsSync(path.join(ctx.mediaDir, ctx.datei)), 'Mediendatei muss geloescht sein');
    assert.ok(fs.existsSync(path.join(ctx.mediaDir, ctx.fremd)), 'fremde Datei muss bleiben');
  } finally {
    fs.rmSync(ctx.tmp, { recursive: true, force: true });
  }
});
