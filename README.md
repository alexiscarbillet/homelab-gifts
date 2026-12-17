# homelab-gifts

Gift ideas for two people, each list for its writer's eyes only. Each person notes ideas as they
come (for the other person, or for anyone else), marks them bought, then given. Given gifts stay
in the list, so the same one is not given twice.

## Features

- Signed in by the household client certificate (no passwords). `PEOPLE` names the certificates
  of user1 and user2, in that order. Each person reads, adds, changes and deletes only their own
  ideas: every query is limited to the signed-in person's rows, whatever the role (the admin
  role sees no more). Another person's idea answers 404, exactly like one that does not exist.
  A certificate not in `PEOPLE` has no list (403).
- Names: user1 and user2 are shown with names chosen in the app (no real names in the code).
  Both names are shown to both, since an idea says who it is for; each person changes only their
  own.
- An idea: who it is for, a title, and optionally a link (http or https), a price, an occasion
  and notes. Ideas, Bought and Given tabs, a For filter once the list has ideas for other people,
  and the total of what is bought and not given yet.
- SQLite with write-ahead logging.

What the app does not protect against: whoever administers the server can read the database file
(and its backups). The app never shows one person's list to the other, but it does not encrypt it.

## Run locally

Requires Node.js 24 or newer. No package install is needed.

```sh
DEV_IDENTITY=member:alice PEOPLE=alice,bob npm start
```

Open [http://localhost:8080](http://localhost:8080). The default database is
`./data/gifts.sqlite`; set `PORT`, `HOST` or `DB_PATH` to change the port, address or database
file. With `METRICS_PORT` set, `/metrics` is served only on that port.

In the homelab, Traefik checks the household client certificate and passes its name (CN) and
role (OU) to the app; `src/identity.js` (the same file in every homelab app) reads them only when
`IDENTITY_REQUIRED=true`.

Run the tests with `npm test`.

## API

- `GET /api/me`: the signed-in person (`person`: user1, user2 or null) and both names.
- `PUT /api/people/:id` (`{ "name": ... }`): one's own name.
- `GET /api/ideas`: one's own ideas: ideas first, then bought, then given (latest first).
- `POST /api/ideas` (`{ title, recipient?, link?, price?, occasion?, notes?, status?, givenOn? }`):
  `recipient` is `""` for the other person, or someone else's name; `status` is `idea` (the
  default), `bought` or `given`; `givenOn` (YYYY-MM-DD) only counts for `given` and defaults to
  today.
- `PUT /api/ideas/:id` (any of those) and `DELETE /api/ideas/:id`.

Refused requests are counted in `homelab_authz_denied_total` (alert AppAuthorizationDenied),
including a request for the other person's idea.

## Operations

- `GET /healthz` checks the database. `/metrics`: `homelab_gifts_db_up`, database and WAL size,
  health query duration and `homelab_authz_denied_total`. No counts of ideas: on a dashboard,
  they would tell one person about the other's list.
- The container runs as UID/GID `1000:1000`, listens on port `8080` and keeps the database in
  `/data`; mount persistent storage there. Only Traefik may reach the app port: the identity
  header is trusted because of that network policy (`homelab-app` chart, `identity.enabled`).
- Logs are JSON and never contain ideas or notes (a refused request logs the certificate name and
  the path, whose only id is a random one).

## Tracing

The image starts with `node --import ./tracing.mjs server.js`. `tracing.mjs` (the same file in
every homelab app) loads OpenTelemetry only when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set, as
the `homelab-app` chart does, and sends the spans to VictoriaTraces. Without it, it does nothing.
The OpenTelemetry packages are the only runtime dependencies; CI scans them and the image with
Trivy.
