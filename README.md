# pier

Pier aims to be the purchasing department businesses can't afford to hire: an AI-native product that executes procurement, not just tracks it.

## Status

Pier is in customer discovery, starting with commercial construction. Round 1A runs locally with synthetic data and mail. It does not send real supplier mail, award, order, or spend. See [current project state](docs/project-state.md) for shipped behavior, in-flight work, and validation evidence, and [AGENTS.md](AGENTS.md) for engineering boundaries and how to resume work.

## Running locally

Requires Node 24 and Docker.

```sh
cp .env.example .env.local
docker compose up -d      # local Postgres on 127.0.0.1:54329
npm ci                    # install the locked dependencies
npm run db:reset          # recreate, migrate, load synthetic seed
npm run dev               # http://localhost:3000
```

Headless sourcing demo (synthetic electrical takeoff and suppliers, prints the decision trace): `npm run sourcing:demo`. Background jobs run with `npm run worker`.

To replay the buyer workflow on a disposable seeded database, run `npm run sourcing:ui-demo` alongside the dev server instead of `npm run worker` on that database, then open `/sourcing`. Use the sample takeoff, approve the exact batch, and review the recommendation. The demo uses invented supplier replies; it does not contact suppliers.

Checks: `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`. Integration tests rebuild a separate `pier_test` database. The browser golden path is `npm run test:e2e` (first run: `npx playwright install chromium`); it uses the local dev database and server.

To run a production build locally, use `npm run build` before `npm start`. The build also writes the comparison worker to `.next/comparison-worker.cjs`. This is not a supported deployment: the app refuses to start in deployed mode with local-only adapters.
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
