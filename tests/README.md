# tests

`unit/` runs without a database. `integration/` rebuilds the local `pier_test` database and checks tenancy, storage, and migrations.

`e2e/` uses Playwright and the seeded synthetic database. After following the local setup in the root README, run `npx playwright install chromium` once, then `npm run test:e2e`.

To inspect the shared primitives manually, start the local development server with `npm run dev` and open `/design-system`. Use Appearance in the workspace rail (or mobile navigation drawer) to switch themes on any page.
