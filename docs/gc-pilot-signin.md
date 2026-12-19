# Dedicated local pilot sign-in

The Summit pilot runs the Gmail workspace as the exact mailbox owner. The seeded synthetic
picker cannot do that: `local-seeded` lists only `users.is_synthetic` rows, and the vault requires
the current tenant, binding, mailbox and admin membership. This sign-in adds a second local-only
session adapter so that the one real binding owner can use the pilot without changing any existing
identity, binding or gate.

It is default-off, local-only and separate from the synthetic preview and from any deployed sign-in.

## What it does not do

- It does not enable Gmail, model or send gates, and it never writes them: every provider action still
  needs the flags in [the live run](gc-gmail-live-test.md) and the preflight.
- It does not create, enrol, promote or edit a user, membership or binding. The identity is the
  binding's existing owner.
- It does not touch the `local-seeded` adapter, the `pier_local_identity` cookie, the synthetic
  picker or the deployed sign-in path.

## Configuration

All values come from the protected pilot runtime environment. Adapter selection is the switch, so an
unset `PIER_SESSION_ADAPTER` leaves the pilot sign-in off.

| Variable | Meaning |
| --- | --- |
| `PIER_SESSION_ADAPTER=local-pilot` | Selects this adapter. Refused in deployed mode. |
| `PIER_PILOT_ORIGIN` | The exact loopback origin, `http://127.0.0.1:<port>` — no path, query, fragment or credentials. The preflight uses `http://127.0.0.1:3202`. |
| `PIER_GMAIL_ORG_ID`, `PIER_GMAIL_BINDING_ID`, `PIER_GMAIL_MAILBOX_ADDRESS` | The existing binding, shared with the live workspace. The owner is read from the vault, never from a user ID or email setting. |
| `PIER_PILOT_PAIRING_FILE` | Absolute path to the protected local file the pairing code is written to (mode 0600). |

The database must be the dedicated loopback pilot store (`postgres://…@127.0.0.1/pier_gmail_local`
with no query or fragment). Anything else, and any deployed mode, fails closed at start.

## Before the first pairing

Issuing a code writes to migration 0037's tables, so they must exist before pairing. Apply migrations
only under separate explicit authorization for that database, from the exact pinned checkout:

- Confirm `DATABASE_URL` is exactly `postgres://<protected credentials>@127.0.0.1:<port>/pier_gmail_local`
  with no query or fragment, that it is the dedicated pilot store rather than the product or test
  database, and that `PIER_MODE=local`.
- Run `npm run db:migrate` and require that only the expected pending migrations apply — currently 0037,
  or the still-pending 0032–0037 if the pilot has not been staged yet. Sign-in refuses every code and
  session when the tables are missing or the URL is not the pilot store.
- Never reset, recreate or seed the pilot database (`db:reset`, `db:seed`, `gc-workspace:demo`). Existing
  bindings, checkpoints, evidence and ledger rows stay untouched.
- Confirm `PIER_PILOT_ORIGIN` is exactly the origin the app will be started on before issuing a code; a
  code issued for one origin cannot be used on another.
- Keep `PIER_PILOT_PAIRING_FILE` outside the code checkout, for example under the protected pilot runtime
  directory, and keep it mode 0600. It is never part of the repository and must be deleted after use.

## Signing in

1. With the protected pilot environment loaded in the exact pinned checkout, run `npm run pilot:pair`.
   It issues one code, supersedes any earlier unconsumed code, and writes it to `PIER_PILOT_PAIRING_FILE`
   with mode 0600. The code is never printed, logged or placed in a URL; delete the file after use.
2. Start the pilot app on the configured origin and open a separate browser profile at
   `http://127.0.0.1:<port>/projects/<pilotProjectId>/gc/live`. The app shows the pilot sign-in card
   wherever an unauthenticated page is requested.
3. Type the code. A same-origin POST exchanges it for a session; the code expires after ten minutes and
   is single-use. The session cookie is opaque, `HttpOnly`, `SameSite=Strict`, pilot-specific and lasts
   eight hours; sign out from the rail.

## What every request re-checks

A request resolves to an actor only when all of these still hold, including inside mutations:

- the request's `Host` is the configured loopback host, `Origin` (when present) is the configured origin,
  any `X-Forwarded-Host`/`X-Forwarded-Proto` repeats exactly that host and scheme, and `Sec-Fetch-Site`
  is same-origin or a direct navigation;
- the session row exists, is unexpired and unrevoked, and matches the configured tenant and binding;
- its user is the current owner of that binding's vault row and the mailbox still matches;
- that user is still an org admin.

Wrong host or origin, an expired, reused or superseded code, an absent, malformed, tampered, expired or
revoked session, a different owner, tenant, mailbox or binding, a removed admin, a non-pilot database and
deployed mode all fail closed. Nothing falls back to a configured email or to loopback alone.

Codes and session tokens are stored only as SHA-256 digests. Redeeming a code is one atomic update, so a
replay or a concurrent second attempt creates no session; a rebind deletes its codes and sessions through
the vault cascade.

## Verification

`tests/unit/gc-pilot-signin.test.ts` pins the configuration rules (loopback-only origin, pilot database,
local-only adapter), the host/origin/fetch-metadata gate and code normalization.
`tests/integration/gc-pilot-signin.test.ts` uses a disposable database with a non-synthetic admin owner
and proves: the exact owner signs in and resolves to an admin actor; one-use and concurrency behaviour;
expiry and supersession; refusal on a wrong tenant, binding, mailbox or owner; refusal after admin loss,
mailbox change or bindings removal; refusal of absent, malformed, expired and revoked sessions; an
unchanged synthetic picker; and unchanged provider gates and environment across sign-in. Migration 0037
adds the coverage in `tests/integration/migrations.test.ts`.

Not verified in that evidence: a real browser exchange against the live pilot store, and the live
operator run itself.

## Limits

- The session cookie travels over plain loopback HTTP, so it is deliberately not `Secure`. Anything that
  can read this Mac's loopback traffic or its browser profile can observe or replay it while it is live.
  It is scoped to one on-device origin and is not suitable for a shared, networked or multi-user machine;
  sign out when the pilot step is done.
- This is a browser convenience for one operator. It grants no provider, model, send or spend authority of
  its own; every live action still needs its existing gate and its own approval.
- Applying migrations, issuing codes and running the live workspace each need their own authorization.
  This document is a runbook, not permission.
