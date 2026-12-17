import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp, createMetricsServer } from "../src/app.js";
import { identityFromRequest, resetAuthzMetrics } from "../src/identity.js";

// What Traefik's passTLSClientCert middleware sends for a personal certificate.
const cert = (role, user) => encodeURIComponent(`Subject="OU=${role},CN=${user}"`);
const as = (user, role = "member") => ({ "X-Forwarded-Tls-Client-Cert-Info": cert(role, user) });
const alice = as("alice", "admin");
const bob = as("bob");
const carol = as("carol");

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => closeServer(server));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startApp(t, env = { IDENTITY_REQUIRED: "true", PEOPLE: "alice,bob" }) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-gifts-test-"));
  const server = createApp({ dbPath: join(directory, "gifts.sqlite"), env, clock: () => new Date("2027-03-01T12:00:00Z") });
  // One hook: Windows cannot delete an open database, so close the server first.
  t.after(async () => {
    await closeServer(server);
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

async function call(baseUrl, path, identity = {}, { method = "GET", body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...identity },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() : await response.text();
  return { status: response.status, body: data };
}

const add = (baseUrl, who, idea) => call(baseUrl, "/api/ideas", who, { method: "POST", body: idea });

test("identity: parses Traefik's header, rejects devices and look-alikes", () => {
  const env = { IDENTITY_REQUIRED: "true" };
  const req = (value) => ({ headers: value === undefined ? {} : { "x-forwarded-tls-client-cert-info": value } });
  assert.deepEqual(identityFromRequest(req(cert("admin", "alice")), env), { role: "admin", user: "alice" });
  assert.equal(identityFromRequest(req(encodeURIComponent('Subject="CN=device1"')), env), null);
  assert.equal(identityFromRequest(req(cert("root", "alice")), env), null);
});

test("serves the page to anyone but the API only to personal certificates", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t);
  const page = await call(baseUrl, "/");
  const api = await call(baseUrl, "/api/ideas");
  const device = await call(baseUrl, "/api/me", { "X-Forwarded-Tls-Client-Cert-Info": encodeURIComponent('Subject="CN=device1"') });
  const metrics = await call(baseUrl, "/metrics");

  assert.equal(page.status, 200);
  assert.match(page.body, /Gift ideas/);
  assert.equal(api.status, 401);
  assert.equal(device.status, 401);
  assert.match(metrics.body, /homelab_authz_denied_total\{reason="unauthenticated",action="gifts.api",user="",role=""\} 2/);
});

test("each person sees only their own list, whatever the role", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t);
  const me = await call(baseUrl, "/api/me", bob);
  assert.equal(me.body.user.person, "user2");
  assert.deepEqual(me.body.people, [{ id: "user1", name: "User 1" }, { id: "user2", name: "User 2" }]);

  const scarf = await add(baseUrl, alice, { title: "  A  red scarf ", link: "https://shop.example/scarf?size=m", price: 39.9, occasion: "Birthday" });
  const book = await add(baseUrl, bob, { title: "The book about birds", notes: "Hardback\nnot the paperback" });
  const forMum = await add(baseUrl, bob, { title: "Tea", recipient: "Mum" });
  assert.equal(scarf.status, 201);
  assert.deepEqual(
    { ...scarf.body.idea, id: undefined, createdAt: undefined, updatedAt: undefined },
    { id: undefined, recipient: "", title: "A red scarf", link: "https://shop.example/scarf?size=m", price: 39.9, occasion: "Birthday",
      notes: "", status: "idea", givenOn: null, createdAt: undefined, updatedAt: undefined });
  assert.equal(book.body.idea.notes, "Hardback\nnot the paperback");
  assert.equal(forMum.body.idea.recipient, "Mum");

  // Each list holds its writer's ideas only, the admin's included.
  const aliceList = await call(baseUrl, "/api/ideas", alice);
  const bobList = await call(baseUrl, "/api/ideas", bob);
  assert.deepEqual(aliceList.body.ideas.map(({ title }) => title), ["A red scarf"]);
  assert.deepEqual(bobList.body.ideas.map(({ title }) => title).sort(), ["Tea", "The book about birds"]);
  assert.doesNotMatch(JSON.stringify(bobList.body), /scarf/);

  // The other's idea answers like a missing one, and stays as it was.
  const id = scarf.body.idea.id;
  for (const [method, body] of [["PUT", { title: "Mine now" }], ["PUT", { status: "given" }], ["DELETE", undefined]]) {
    const attempt = await call(baseUrl, `/api/ideas/${id}`, bob, { method, body });
    assert.equal(attempt.status, 404, method);
    assert.deepEqual(attempt.body, { error: "Idea not found." });
  }
  const missing = await call(baseUrl, "/api/ideas/no-such-idea", bob, { method: "DELETE" });
  assert.deepEqual([missing.status, missing.body], [404, { error: "Idea not found." }]);
  assert.deepEqual((await call(baseUrl, "/api/ideas", alice)).body.ideas.map(({ title, status }) => [title, status]), [["A red scarf", "idea"]]);
  const adminTries = await call(baseUrl, `/api/ideas/${book.body.idea.id}`, alice, { method: "DELETE" });
  assert.equal(adminTries.status, 404, "the admin role sees no more");

  // A certificate that is not one of the two people has no list.
  assert.equal((await call(baseUrl, "/api/ideas", carol)).status, 403);
  assert.equal((await add(baseUrl, carol, { title: "Sneak in" })).status, 403);
  assert.equal((await call(baseUrl, "/api/me", carol)).body.user.person, null);

  const metrics = await call(baseUrl, "/metrics");
  assert.match(metrics.body, /reason="forbidden",action="idea.write",user="bob",role="member"\} 3/);
  assert.match(metrics.body, /reason="forbidden",action="idea.write",user="alice",role="admin"\} 1/);
  assert.match(metrics.body, /reason="forbidden",action="ideas.read",user="carol",role="member"\} 1/);
  assert.doesNotMatch(metrics.body, /scarf|birds|homelab_gifts_ideas/, "no ideas, and no counts of them");
});

test("bought, then given on a day; back to an idea forgets the day", async (t) => {
  const { baseUrl } = await startApp(t);
  const { id } = (await add(baseUrl, alice, { title: "Concert tickets", price: 120 })).body.idea;
  const update = (body) => call(baseUrl, `/api/ideas/${id}`, alice, { method: "PUT", body });

  assert.equal((await update({ status: "bought" })).body.idea.status, "bought");
  const given = await update({ status: "given", givenOn: "2027-02-14" });
  assert.deepEqual([given.body.idea.status, given.body.idea.givenOn, given.body.idea.price], ["given", "2027-02-14", 120]);
  assert.equal((await update({ notes: "Front row" })).body.idea.givenOn, "2027-02-14", "the day stays");
  assert.equal((await update({ status: "idea" })).body.idea.givenOn, null);
  assert.equal((await update({ status: "given" })).body.idea.givenOn, "2027-03-01", "today by default");

  // A gift from before the app, written down as given; ideas first, the latest given first.
  await add(baseUrl, alice, { title: "Old watch", status: "given", givenOn: "2026-12-25" });
  await add(baseUrl, alice, { title: "New idea" });
  const list = await call(baseUrl, "/api/ideas", alice);
  assert.deepEqual(list.body.ideas.map(({ title }) => title), ["New idea", "Concert tickets", "Old watch"]);
  assert.equal((await call(baseUrl, `/api/ideas/${id}`, alice, { method: "DELETE" })).status, 200);
  assert.equal((await call(baseUrl, "/api/ideas", alice)).body.ideas.length, 2);
});

test("checks links, prices, days and texts", async (t) => {
  const { baseUrl } = await startApp(t);
  const refused = async (idea) => (await add(baseUrl, alice, { title: "Something", ...idea })).status;
  assert.equal(await refused({ link: "javascript:alert(1)" }), 400);
  assert.equal(await refused({ link: "ftp://files.example/x" }), 400);
  assert.equal(await refused({ link: "https://user:secret@shop.example/" }), 400);
  assert.equal(await refused({ link: `https://shop.example/${"a".repeat(500)}` }), 400);
  assert.equal(await refused({ price: -1 }), 400);
  assert.equal(await refused({ price: "12" }), 400);
  assert.equal(await refused({ price: 2000000 }), 400);
  assert.equal(await refused({ title: "   " }), 400);
  assert.equal(await refused({ recipient: "x".repeat(61) }), 400);
  assert.equal(await refused({ status: "lost" }), 400);
  assert.equal(await refused({ status: "given", givenOn: "2027-02-30" }), 400);
  assert.equal(await refused({ notes: 42 }), 400);

  const fine = (await add(baseUrl, alice, { title: "Socks\u0000", link: " https://Shop.Example/a b ", price: 9.999, occasion: "Just  because" })).body.idea;
  assert.deepEqual([fine.title, fine.link, fine.price, fine.occasion], ["Socks", "https://shop.example/a%20b", 10, "Just because"]);
  assert.equal((await call(baseUrl, "/api/ideas", alice, { method: "POST", body: [] })).status, 400);
});

test("names: each person changes only their own", async (t) => {
  const { baseUrl } = await startApp(t);
  const rename = (who, person, name) => call(baseUrl, `/api/people/${person}`, who, { method: "PUT", body: { name } });
  assert.equal((await rename(bob, "user1", "Nope")).status, 403);
  assert.equal((await rename(alice, "user2", "Nope")).status, 403);
  assert.equal((await rename(alice, "user1", "<i>")).status, 400);
  const renamed = await rename(bob, "user2", "  Robin  ");
  assert.deepEqual(renamed.body.people, [{ id: "user1", name: "User 1" }, { id: "user2", name: "Robin" }]);
});

test("exposes health, and with METRICS_PORT /metrics only on the metrics server", async (t) => {
  const { server, baseUrl } = await startApp(t, { IDENTITY_REQUIRED: "true", METRICS_PORT: "9464" });
  const metricsUrl = await listen(createMetricsServer(server), t);
  assert.deepEqual((await call(baseUrl, "/healthz")).body, { status: "ok" });
  assert.equal((await call(baseUrl, "/metrics")).status, 404);
  const metrics = await call(metricsUrl, "/metrics");
  assert.match(metrics.body, /homelab_gifts_db_up 1/);
  assert.match(metrics.body, /homelab_gifts_db_size_bytes [1-9]\d*/);
  assert.match(metrics.body, /homelab_gifts_db_wal_size_bytes \d+/);
});

test("the page can be installed: its icon, manifest and images resolve", async (t) => {
  const { baseUrl } = await startApp(t);
  const page = await (await fetch(`${baseUrl}/`)).text();
  const linked = [...page.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(linked.length, 3);
  const manifest = await (await fetch(`${baseUrl}/manifest.webmanifest`)).json();
  for (const path of [...linked, ...manifest.icons.map((icon) => icon.src)]) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), /^(image\/|application\/manifest\+json)/, path);
    await response.arrayBuffer();
  }
});
