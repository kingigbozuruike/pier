# tests

`unit/` runs without a database. `integration/` rebuilds the local `pier_test` database and checks tenancy, storage, and migrations.

`e2e/` uses Playwright and the seeded synthetic database. After following the local setup in the root README, run `npx playwright install chromium` once, then `npm run test:e2e`.

To inspect the shared primitives manually, start the local development server with `PIER_THEME_PREVIEW=1 npm run dev` and open `/design-system`. The appearance control is intentionally not exposed in the workspace while its pages still use light-only styles.
