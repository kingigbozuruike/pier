# Mock-only Gmail candidate text review

The [server seam](../src/server/gc-intake/gmail-candidate-text.ts) is off by default and can only use an injected mock. There is no app, CLI or worker entry point, working HTTP route, OAuth change, Gmail request, interpretation, send, stored text or schema change. The existing live transport still rejects requests for content.

## What one review verifies

The authority for trying a candidate is an unexpired `candidate` disposition in the deletable store for that exact message, tenant, account binding, mailbox and admin. The requested project must exist in that tenant and be present in the supplied policy. Excluded, ambiguous, matched-reply and missing rows cannot invoke even the mock metadata call.

The metadata-only poll deliberately stores **no suggested project or raw headers**. A stored candidate does not authorize a project or establish a historical match. The seam checks *fresh* mock metadata for the same message ID against the current policy using existing deterministic classification and requires a single candidate for the exact requested project. Known correspondence, reply/reference headers and `Re:`/`Fw:`/`Fwd:` subjects cannot open a text request, even if other signals match. This is not a sender-authentication or thread-correlation assertion; mail without reply indicators is still untrusted and never associated with a project by this seam.

Each review can request one selected text response. The strict response must identify the same message and freshly checked thread and not carry an excluded label. It accepts one `text/plain` payload with inline canonical base64url and exact decoded size, at most 4,096 bytes of valid UTF-8, with no attachment IDs, parts, HTML, unsupported controls, or extra fields. It returns only that literal, untrusted text; nothing renders it as HTML. It verifies cleanup health and retained eligibility before the mock metadata call, again before text access, and again before returning text. An expired or changed disposition, project deletion, binding mismatch, unhealthy cleanup or invalid response discards the result without writes or retry.

## Future live transport is a separate approval

After live metadata acceptance, a new reviewed adapter would need deliberate one-message authorization pinned to the exact binding, reviewed project, message and expiry; carry the binding through token lookup and each bounded provider request. Keep the existing metadata transport's allowlist unchanged. The adapter must bound streamed wire bytes and time before decoding, independently verify a same-message response and fail closed if it cannot prove the expected MIME shape and lack of attachments. If Gmail cannot expose enough structure without over-reading, do not enable text access. Hold exact binding authority across the request boundary and recheck the lease and candidate before releasing text; discard results on disconnect or expiry. No automatic body fetch, archived-message sweep, rebaseline, or model feed is implied. Review and authorize any retention or remote processing separately.

Run `npm test -- tests/integration/gc-gmail-candidate-text.test.ts tests/integration/gc-gmail-supervised-metadata.test.ts` against disposable PostgreSQL.
