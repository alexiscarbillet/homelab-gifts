import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function defaultDatabasePath() {
  return process.env.DB_PATH || join(process.cwd(), "data", "gifts.sqlite");
}

// The two people of the household. PEOPLE in the environment links their certificates to them.
export const PEOPLE = ["user1", "user2"];

export function createDatabase(dbPath = defaultDatabasePath()) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    -- The names shown for user1 and user2, chosen in the app (no real names in the code). Both
    -- names are shown to both: a list says who an idea is for.
    CREATE TABLE IF NOT EXISTS people (
      id TEXT PRIMARY KEY CHECK (id IN ('user1', 'user2')),
      name TEXT NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO people (id, name) VALUES ('user1', 'User 1'), ('user2', 'User 2');

    -- One gift idea. owner: the person who wrote it, the only one who ever reads it (app.js).
    -- recipient: '' for the other of the two people, otherwise the name of someone else.
    -- status: an idea, then bought, then given (given_on: the day). Given gifts stay, so the
    -- same one is not given twice.
    CREATE TABLE IF NOT EXISTS ideas (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL CHECK (owner IN ('user1', 'user2')),
      recipient TEXT NOT NULL DEFAULT '' CHECK (length(recipient) <= 60),
      title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
      link TEXT NOT NULL DEFAULT '' CHECK (length(link) <= 500),
      price_cents INTEGER CHECK (price_cents IS NULL OR price_cents BETWEEN 0 AND 100000000),
      occasion TEXT NOT NULL DEFAULT '' CHECK (length(occasion) <= 40),
      notes TEXT NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
      status TEXT NOT NULL DEFAULT 'idea' CHECK (status IN ('idea', 'bought', 'given')),
      given_on TEXT CHECK (given_on IS NULL OR status = 'given'),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS ideas_owner_idx ON ideas(owner, status, created_at);
  `);
  return database;
}

export function listPeople(database) {
  return database.prepare("SELECT id, name FROM people ORDER BY id").all();
}

export function renamePerson(database, id, name) {
  database.prepare("UPDATE people SET name = ? WHERE id = ?").run(name, id);
}
