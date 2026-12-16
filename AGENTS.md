# Working on Pier

Pier is a procurement operator, not a manual dashboard. For one awarded construction job, the contractor provides a takeoff, approves one exact supplier RFQ batch, handles material exceptions, and reviews an evidence-linked recommendation. Pier owns the work in between. Keep manual screens as recovery paths; models may interpret evidence, but deterministic rules govern eligibility, approval, and comparison.

## Boundaries

- No dispatch before a human approves the exact frozen recipients and message payloads. Changed scope, recipients, or payloads require a new approval. Approval in a synthetic run is not permission to send live mail.
- Work with synthetic data by default. Real mail, accounts, recipients, customer data, retention, and any pilot need separate explicit authorization. No negotiation, awards, purchase orders, or spend in Round 1A. Never commit secrets, customer data, or machine-local paths.
- Keep PRs scoped and verify their exact head. A green build or review is not permission to merge, enable auto-merge, or deploy. Merging or enabling auto-merge requires the project owner's explicit approval for that specific PR in the current conversation.

## Start here

- Read [current project state and handoff](docs/project-state.md), then check `origin/main` and any relevant PR heads. Only count behavior as shipped when it is on `main`; keep candidate evidence tied to its own SHA.
- Local setup: [README](README.md) (Node 24, npm, Docker/Postgres). Use `npm ci` for a lockfile install and `npm run dev` for the app. `npm run worker` uses synthetic mail. `npm run db:reset` recreates and seeds the configured database; use only a disposable local database.
- CI commands: `npm run typecheck`, `npm run lint`, `npm run build`, `npm test`, `npm run test:e2e`. See [CI](.github/workflows/ci.yml) and [test setup](tests/README.md) for DB and Chromium prerequisites.
- Repo map: [UI](src/app/) and [components](src/components/); [sourcing](src/server/sourcing/), [mail](src/server/mail/), and [comparison](src/server/comparison/); [SQL migrations](db/migrations/), [scripts](scripts/), [tests](tests/), and [docs](docs/README.md).

## Keep the handoff current

Every behavior-changing PR updates the affected current-state and validation notes in the same PR. Give the exact revision, checks and results, and what was not verified. If interrupted, leave the branch/PR, last head and checks, incomplete work, and next action in the PR or under **In flight**; never present that work as merged. Replace stale current-state notes instead of keeping a running diary: Git and PRs hold the history.
