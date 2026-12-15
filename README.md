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

### Contractor sourcing screen (synthetic only)

Open `/sourcing` to upload a takeoff and job context, review one exact immutable
RFQ batch, watch background progress/exceptions, and read a source-linked,
versioned recommendation. No award, order, negotiation or live send is exposed.
The existing manual pages remain available for genuine exceptions.

For a self-contained browser demo, run `npm run db:reset`, then run
`npm run sourcing:ui-demo` alongside `npm run dev`. The explicit demo worker loads
two invented electrical suppliers and a synthetic mailbox, prepares batches,
dispatches through `SyntheticMailAdapter`, and generates invented structured
replies six seconds after acceptance. Download the sample CSV from `/sourcing`;
use a future need-by/quote deadline, USD, and delivery postal code 78701 (or
supplier pickup). Unknown material deliberately remains an exception. This is
fixture behavior, not real supplier traffic or measured procurement savings.

Outside that fixture demo, `npm run worker` performs planning, batch preparation,
synthetic dispatch, ingestion and automatic recommendation progression; configure
the tenant-owned directory and exactly one enabled synthetic mailbox first.
Do not run two worker commands against the same database during a demo.

The human replay logs upload, one batch approval and completed recommendation
review, with client-measured focused/visible time and a 30-second idle cutoff.
Background wait time is excluded. JavaScript-off forms still submit, but their
time is explicitly unknown rather than claimed as zero. Replay JSON is private,
tenant/project-authorized, and includes workflow trace and recommendation versions.

At a ready recommendation, a contractor can save an internal package override
from existing complete supplier offers, with a required reason. Pier rechecks
expiry, eligibility, quantities, terms and the need-by date through the existing
solver; it does not split quoted scope or relax constraints. The chosen plan,
landed cost and source links appear beside Pier's unchanged recommendation.
Choices are version-specific: a later recommendation does not inherit an older
override. A reasoned **Request revised run** records a request only, without
starting a new run, re-planning or sending anything. Any future outbound batch
still needs its own exact approval. The replay includes these internal decisions,
requests, actor, time and hands-on timing (unknown without JavaScript).

The exact three-lot headless acceptance path is reproducible with
`npx vitest run tests/integration/sourcing-golden.test.ts`: one wire/lighting/devices
CSV, two eligible suppliers per lot, zero sends before one approval, scoped
once-only synthetic sends, structured email plus text-PDF adapter replies and an
automatic complete source-linked plan. Run it without a continuous demo worker.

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
