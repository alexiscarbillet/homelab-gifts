import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createDatabase, defaultDatabasePath, listPeople, PEOPLE, renamePerson } from "./database.js";
import { authzMetrics, identityFromRequest, recordDenied, userList } from "./identity.js";

const MAX_BODY_BYTES = 16384;
const MAX_NAME_LENGTH = 40;
const MAX_IDEAS = 1000;
const STATUSES = ["idea", "bought", "given"];
const NOT_LINKED = "Your certificate is not linked to one of the two people, so it has no list here.";
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
  ["/icon-192.png", ["icon-192.png", "image/png"]],
  ["/icon-512.png", ["icon-512.png", "image/png"]],
  ["/icon-maskable.png", ["icon-maskable.png", "image/png"]],
  ["/apple-touch-icon.png", ["apple-touch-icon.png", "image/png"]],
  ["/manifest.webmanifest", ["manifest.webmanifest", "application/manifest+json; charset=utf-8"]]
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Never the request body: logs must not hold anyone's ideas.
function logError(event, error, request) {
  console.error(JSON.stringify({
    level: "error",
    event,
    method: request.method,
    path: new URL(request.url, "http://localhost").pathname,
    message: error.message
  }));
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(value));
}

// Static files are small and fixed per image: kept in memory with a gzip copy and a content ETag,
// so browsers revalidate with a 304. Outside production they are re-read on each request.
const staticCache = new Map();

function loadStatic(filename) {
  let entry = staticCache.get(filename);
  if (!entry || process.env.NODE_ENV !== "production") {
    const body = readFileSync(join(PUBLIC_DIR, filename));
    entry = {
      body,
      gzip: gzipSync(body),
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`
    };
    staticCache.set(filename, entry);
  }
  return entry;
}

function sendStatic(response, pathname, request) {
  const file = STATIC_FILES.get(pathname);
  if (!file) {
    return false;
  }
  const [filename, contentType] = file;
  const { body, gzip, etag } = loadStatic(filename);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "ETag": etag,
    "Vary": "Accept-Encoding"
  };
  if (request.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const useGzip = /\bgzip\b/.test(request.headers["accept-encoding"] ?? "");
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = (useGzip ? gzip : body).length;
  response.writeHead(200, headers);
  response.end(useGzip ? gzip : body);
  return true;
}

function readJson(request) {
  return new Promise((resolveBody, rejectBody) => {
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      request.resume();
      rejectBody(new HttpError(415, "Content-Type must be application/json."));
      return;
    }
    const chunks = [];
    let length = 0;
    let oversized = false;
    request.on("data", (chunk) => {
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        if (!oversized) {
          oversized = true;
          rejectBody(new HttpError(413, "Request body is too large."));
        }
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (oversized) {
        return;
      }
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("not an object");
        }
        resolveBody(value);
      } catch {
        rejectBody(new HttpError(400, "Request body must be a JSON object."));
      }
    });
    request.on("error", rejectBody);
  });
}

function routeId(pathname, pattern) {
  const match = pathname.match(pattern);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new HttpError(400, "Resource ID is not valid URL encoding.");
  }
}

function withTransaction(database, callback) {
  database.exec("BEGIN");
  try {
    const value = callback();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

// ---------------------------------------------------------------- input checks

// Text without control characters. singleLine: spaces and line breaks become one space.
function text(value, { field, max, required = false, singleLine = true }) {
  if (value === undefined || value === null) {
    value = "";
  }
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} must be text.`);
  }
  let cleaned = value.normalize("NFC").replace(/\r\n?/g, "\n");
  cleaned = singleLine ? cleaned.replace(/\s+/g, " ") : cleaned.replace(/[^\S\n]+/g, " ");
  cleaned = cleaned.replace(/[\p{Cc}\p{Cf}]/gu, (character) => character === "\n" ? "\n" : "").trim();
  if ((required && cleaned.length === 0) || cleaned.length > max) {
    throw new HttpError(400, required
      ? `${field} must be between 1 and ${max} characters.`
      : `${field} can be at most ${max} characters.`);
  }
  return cleaned;
}

function nameInput(value) {
  const name = typeof value === "string" ? value.normalize("NFC").replace(/\s+/g, " ").trim() : "";
  if (name.length < 1 || name.length > MAX_NAME_LENGTH || /[\p{Cc}\p{Cf}<>]/u.test(name)) {
    throw new HttpError(400, `Choose a name of 1 to ${MAX_NAME_LENGTH} characters, without < or >.`);
  }
  return name;
}

// A web address (http or https only: the page makes it a link), or "".
function linkInput(value) {
  const link = text(value, { field: "The link", max: 500 });
  if (!link) {
    return "";
  }
  let url = null;
  try {
    url = new URL(link);
  } catch {
    // reported below
  }
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.href.length > 500) {
    throw new HttpError(400, "The link must be a web address starting with https:// (500 characters at most).");
  }
  return url.href;
}

// A price, in cents: null (none) or 0 to 1,000,000 with at most two decimals kept.
function priceInput(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1000000) {
    throw new HttpError(400, "The price must be a number from 0 to 1,000,000.");
  }
  return Math.round(value * 100);
}

function statusInput(value) {
  if (!STATUSES.includes(value)) {
    throw new HttpError(400, "The status must be idea, bought or given.");
  }
  return value;
}

function dayInput(value) {
  const match = typeof value === "string" ? value.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  const date = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  if (!date || date.toISOString().slice(0, 10) !== value || date.getUTCFullYear() < 1900) {
    throw new HttpError(400, "The day must be a valid date (YYYY-MM-DD).");
  }
  return value;
}

// The fields of an idea from a request; `row` (an update): a field left out keeps its value.
function ideaInput(payload, row, today) {
  const keep = (field, column, check) => payload[field] === undefined ? row[column] : check(payload[field]);
  const values = {
    recipient: keep("recipient", "recipient", (value) => text(value, { field: "The name", max: 60 })),
    title: keep("title", "title", (value) => text(value, { field: "The idea", max: 120, required: true })),
    link: keep("link", "link", linkInput),
    priceCents: keep("price", "price_cents", priceInput),
    occasion: keep("occasion", "occasion", (value) => text(value, { field: "The occasion", max: 40 })),
    notes: keep("notes", "notes", (value) => text(value, { field: "The notes", max: 1000, singleLine: false })),
    status: keep("status", "status", statusInput)
  };
  // Given: on the day sent, the day kept, or today. Any other status has no day.
  values.givenOn = values.status !== "given" ? null
    : payload.givenOn !== undefined ? dayInput(payload.givenOn)
      : row.given_on ?? today;
  return values;
}

function ideaView(row) {
  return {
    id: row.id,
    recipient: row.recipient,
    title: row.title,
    link: row.link,
    price: row.price_cents === null ? null : row.price_cents / 100,
    occasion: row.occasion,
    notes: row.notes,
    status: row.status,
    givenOn: row.given_on,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

// ---------------------------------------------------------------- metrics

function fileSizeOrZero(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

// The database's health only: no counts of ideas, which would tell one person about the other's
// list on a dashboard.
function metricsText(database, dbPath) {
  const queryStart = performance.now();
  database.prepare("SELECT 1").get();
  const queryDuration = (performance.now() - queryStart) / 1000;
  const dbSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(dbPath));
  const walSize = dbPath === ":memory:" ? 0 : fileSizeOrZero(resolve(`${dbPath}-wal`));
  return [
    "# HELP homelab_gifts_db_up Whether the SQLite database can answer a query.",
    "# TYPE homelab_gifts_db_up gauge",
    "homelab_gifts_db_up 1",
    "# HELP homelab_gifts_db_size_bytes Size of the SQLite database file.",
    "# TYPE homelab_gifts_db_size_bytes gauge",
    `homelab_gifts_db_size_bytes ${dbSize}`,
    "# HELP homelab_gifts_db_wal_size_bytes Size of the SQLite write-ahead log.",
    "# TYPE homelab_gifts_db_wal_size_bytes gauge",
    `homelab_gifts_db_wal_size_bytes ${walSize}`,
    "# HELP homelab_gifts_db_query_duration_seconds Duration of a simple SQLite health query.",
    "# TYPE homelab_gifts_db_query_duration_seconds gauge",
    `homelab_gifts_db_query_duration_seconds ${queryDuration}`,
    ""
  ].join("\n") + authzMetrics();
}

function sendMetrics(response, database, dbPath) {
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(metricsText(database, dbPath));
}

// Only Prometheus metrics, on their own port (METRICS_PORT) so the app port can stay reachable
// from Traefik only.
export function createMetricsServer(app) {
  return createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    try {
      if (request.method === "GET" && pathname === "/metrics") {
        return sendMetrics(response, app.database, app.dbPath);
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      logError("metrics_failed", error, request);
      return sendJson(response, 500, { error: "Internal server error." });
    }
  });
}

// ---------------------------------------------------------------- the app

export function createApp({
  dbPath = defaultDatabasePath(),
  env = process.env,
  clock = () => new Date()
} = {}) {
  const database = createDatabase(dbPath);
  const separateMetrics = Boolean(env.METRICS_PORT);
  // PEOPLE: the certificate names of user1 and user2, in that order ("alice,bob").
  const usernames = [...userList(env.PEOPLE)].slice(0, PEOPLE.length);
  const personOf = (identity) => PEOPLE[usernames.indexOf(identity.user)] ?? null;
  const today = () => clock().toISOString().slice(0, 10);

  // The person is the name on their lab certificate (identity.js, homelab-docs app-identity.md).
  // Each person reads and writes only their own ideas: every query below is limited to the
  // signed-in person's rows, whatever the role (the admin role sees no more). A certificate not
  // in PEOPLE has no list.
  function signedIn(request) {
    const identity = identityFromRequest(request, env);
    if (!identity) {
      recordDenied({
        reason: "unauthenticated",
        action: "gifts.api",
        path: new URL(request.url, "http://localhost").pathname
      });
      throw new HttpError(401, "Open this page with your personal lab certificate.");
    }
    return { identity, person: personOf(identity) };
  }

  function forbid(identity, action, pathname, message) {
    recordDenied({ reason: "forbidden", action, identity, path: pathname });
    throw new HttpError(403, message);
  }

  function linked(me, action, pathname) {
    if (!me.person) {
      forbid(me.identity, action, pathname, NOT_LINKED);
    }
  }

  // An idea of the signed-in person. The other person's answer exactly like a missing one, so a
  // request cannot even tell that it exists; the attempt is still counted for the alert.
  function ownIdea(me, id, action, pathname) {
    linked(me, action, pathname);
    const row = database.prepare("SELECT * FROM ideas WHERE id = ?").get(id);
    if (row && row.owner !== me.person) {
      recordDenied({ reason: "forbidden", action, identity: me.identity, path: pathname });
    }
    if (!row || row.owner !== me.person) {
      throw new HttpError(404, "Idea not found.");
    }
    return row;
  }

  function ownIdeas(person) {
    return database.prepare(`
      SELECT * FROM ideas WHERE owner = ?
      ORDER BY CASE status WHEN 'idea' THEN 0 WHEN 'bought' THEN 1 ELSE 2 END, given_on DESC, created_at DESC
    `).all(person).map(ideaView);
  }

  async function handleApi(request, response, url) {
    const { pathname } = url;
    const me = signedIn(request);

    if (request.method === "GET" && pathname === "/api/me") {
      return sendJson(response, 200, {
        user: { username: me.identity.user, role: me.identity.role, person: me.person },
        people: listPeople(database)
      });
    }

    const renamed = pathname.match(/^\/api\/people\/(user[12])$/);
    if (renamed && request.method === "PUT") {
      if (renamed[1] !== me.person) {
        forbid(me.identity, "person.rename", pathname, "You can only change your own name.");
      }
      renamePerson(database, renamed[1], nameInput((await readJson(request)).name));
      return sendJson(response, 200, { people: listPeople(database) });
    }

    if (request.method === "GET" && pathname === "/api/ideas") {
      linked(me, "ideas.read", pathname);
      return sendJson(response, 200, { ideas: ownIdeas(me.person) });
    }

    if (request.method === "POST" && pathname === "/api/ideas") {
      linked(me, "idea.write", pathname);
      const values = ideaInput(await readJson(request), {
        recipient: "", link: "", price_cents: null, occasion: "", notes: "", status: "idea", given_on: null
      }, today());
      const id = randomUUID();
      const at = clock().toISOString();
      withTransaction(database, () => {
        const { count } = database.prepare("SELECT COUNT(*) AS count FROM ideas WHERE owner = ?").get(me.person);
        if (count >= MAX_IDEAS) {
          throw new HttpError(400, `A list keeps at most ${MAX_IDEAS} ideas: delete some first.`);
        }
        database.prepare(`
          INSERT INTO ideas (id, owner, recipient, title, link, price_cents, occasion, notes, status, given_on, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, me.person, values.recipient, values.title, values.link, values.priceCents, values.occasion,
          values.notes, values.status, values.givenOn, at, at);
      });
      return sendJson(response, 201, { idea: ideaView(database.prepare("SELECT * FROM ideas WHERE id = ?").get(id)) });
    }

    const ideaId = routeId(pathname, /^\/api\/ideas\/([^/]+)$/);
    if (ideaId && request.method === "PUT") {
      const row = ownIdea(me, ideaId, "idea.write", pathname);
      const values = ideaInput(await readJson(request), row, today());
      database.prepare(`
        UPDATE ideas SET recipient = ?, title = ?, link = ?, price_cents = ?, occasion = ?, notes = ?, status = ?,
          given_on = ?, updated_at = ? WHERE id = ? AND owner = ?
      `).run(values.recipient, values.title, values.link, values.priceCents, values.occasion, values.notes,
        values.status, values.givenOn, clock().toISOString(), ideaId, me.person);
      return sendJson(response, 200, { idea: ideaView(database.prepare("SELECT * FROM ideas WHERE id = ?").get(ideaId)) });
    }

    if (ideaId && request.method === "DELETE") {
      ownIdea(me, ideaId, "idea.write", pathname);
      database.prepare("DELETE FROM ideas WHERE id = ? AND owner = ?").run(ideaId, me.person);
      return sendJson(response, 200, { deleted: true });
    }

    return sendJson(response, 404, { error: "Not found." });
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;
      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics" && !separateMetrics) {
        return sendMetrics(response, database, dbPath);
      }
      if (request.method === "GET" && sendStatic(response, pathname, request)) {
        return;
      }
      // Unknown paths answer 404 without asking for a certificate.
      if (!pathname.startsWith("/api/")) {
        return sendJson(response, 404, { error: "Not found." });
      }
      return await handleApi(request, response, url);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) {
        logError("request_failed", error, request);
      }
      return sendJson(response, status, { error: status === 500 ? "Internal server error." : error.message });
    }
  });

  server.database = database;
  server.dbPath = dbPath;
  server.on("close", () => database.close());
  return server;
}
