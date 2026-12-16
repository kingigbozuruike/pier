# pier

Pier aims to be the purchasing department businesses can't afford to hire: an AI-native product that executes procurement, not just tracks it.

## Status

Early stage. We are in customer discovery and have not validated a first workflow.

- Commercial construction is the first market we are exploring.
- Round 1A is a local, synthetic-data baseline for one buyer workspace: takeoff CSV in, supplier RFQ drafts, manually captured quotes, a deterministic comparison, and an internal recommendation. Pier does not send messages, award, order, or spend.
- Built so far: app shell, database schema, tenancy, private evidence storage, audit trail, package setup, takeoff CSV import with column mapping, scope review, supplier contacts, and per-supplier RFQ drafts that the buyer sends and marks sent, supplier replies, manual quote entry with evidence and review, a deterministic quote comparison, a recorded internal recommendation, and an internal-only CSV export of each reviewed comparison.
- Headless sourcing engine (no UI yet): a takeoff CSV plus job context (job reference, currency, need-by, delivery basis and postal code) creates the job, package and frozen scope in one call, then a background planning job groups lines into category lots, routes each lot to eligible suppliers from the contractor's own directory with a recorded reason for every pick and exclusion, and freezes a replayable plan that waits for one batch approval. Unknown, ambiguous and malformed lines and thin coverage stay visible as exceptions. Nothing is sent.
- There is no real sign-in, hosted storage, or deployment. The app refuses to start outside local mode with the local-only adapters.

## Running locally

Requires Node 24 and Docker.

```sh
cp .env.example .env.local
docker compose up -d      # local Postgres on 127.0.0.1:54329
npm install
npm run db:reset          # recreate, migrate, load synthetic seed
npm run dev               # http://localhost:3000
```

Headless sourcing demo (synthetic electrical takeoff and suppliers, prints the decision trace): `npm run sourcing:demo`. Background jobs run with `npm run worker`.

Checks: `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`. Integration tests rebuild a separate `pier_test` database. The browser golden path is `npm run test:e2e` (first run: `npx playwright install chromium`); it uses the local dev database and server.

Use `npm run build` before `npm start` in production; the build also writes the comparison worker to `.next/comparison-worker.cjs`.
The process-local comparison preview cache defaults to 32 MiB. Set `PIER_COMPARISON_CACHE_BYTES` to override its byte budget.

## Repository layout

| Path | Purpose |
| --- | --- |
| `src/app/`, `src/components/` | Next.js pages and UI |
| `src/server/` | Server-only code: authorization, services, storage, database access |
| `db/migrations/` | Versioned SQL migrations, applied in order by `npm run db:migrate` |
| `db/seeds/` | Synthetic seed data (local mode only) |
| `tests/` | Unit and integration tests |
| `docs/` | Project documentation |

## Contributing

- Do not commit secrets or customer data, including discovery notes or interview recordings.
