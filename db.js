'use strict';
// Persistence layer for Teaming.
//
// NOTE (honest deviation from spec): the spec names `better-sqlite3`, but on this
// Windows host the prebuilt native addon is blocked from loading by an application
// control policy (ERR_DLOPEN_FAILED, "Eine Anwendungssteuerungsrichtlinie hat diese
// Datei blockiert"). We therefore use Node's built-in `node:sqlite` (DatabaseSync) —
// same SQLite file (`teaming.db`), same SQL, synchronous API. No cloud, local file only.

const { DatabaseSync } = require('node:sqlite');

function createDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      email      TEXT NOT NULL UNIQUE,
      pw_hash    TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS rooms (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      owner_id   INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (owner_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id    INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      body       TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (room_id) REFERENCES rooms(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);

    /* Medien im Chat: Dateien liegen als Dateien im Ordner media/ (nicht als BLOB
     * in der DB). Hier steht nur der Verweis + die Anzeige-Metadaten. */
    CREATE TABLE IF NOT EXISTS media (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id    INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      name       TEXT NOT NULL,
      mime       TEXT NOT NULL,
      size       INTEGER NOT NULL,
      file       TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (room_id) REFERENCES rooms(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    /* Emoji-Reaktionen auf Nachrichten (Kenntnisnahme) */
    CREATE TABLE IF NOT EXISTS reactions (
      message_id INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      emoji      TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (message_id, user_id, emoji),
      FOREIGN KEY (message_id) REFERENCES messages(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    /* Rollen je Raum: admin (Ersteller), moderator, member */
    CREATE TABLE IF NOT EXISTS room_members (
      room_id    INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      role       TEXT NOT NULL DEFAULT 'member',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (room_id, user_id),
      FOREIGN KEY (room_id) REFERENCES rooms(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);

  // Migrationen für bestehende Datenbanken
  const msgCols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  if (!msgCols.includes('reply_to')) db.exec('ALTER TABLE messages ADD COLUMN reply_to INTEGER');
  if (!msgCols.includes('media_id')) db.exec('ALTER TABLE messages ADD COLUMN media_id INTEGER');
  if (!msgCols.includes('edited_at')) db.exec('ALTER TABLE messages ADD COLUMN edited_at TEXT');
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('is_supervisor')) db.exec('ALTER TABLE users ADD COLUMN is_supervisor INTEGER NOT NULL DEFAULT 0');
  /* Bestandsräume: Ersteller als Administrator nachtragen, sonst säßen sie aus. */
  db.exec(`INSERT OR IGNORE INTO room_members (room_id, user_id, role)
           SELECT id, owner_id, 'admin' FROM rooms WHERE owner_id IS NOT NULL`);

  // Seed the default room "Allgemein" once.
  const rooms = db.prepare('SELECT COUNT(*) AS c FROM rooms').get();
  if (!rooms || Number(rooms.c) === 0) {
    db.prepare('INSERT INTO rooms (name, owner_id) VALUES (?, ?)').run('Allgemein', null);
  }

  return db;
}

module.exports = { createDb };
