# Round 1A: from correlated reply to quote

Pier accepts `PIER QUOTE 1` as a plaintext reply or a one-page, text-readable PDF (no OCR). For a PDF, send it as the only attachment with an empty reply or the text `Quote attached.`. In either case the supplier still replies to the approved RFQ normally. Example:

```text
PIER QUOTE 1
RFQ: RFQ-EXAMPLE
Currency: USD
Scope: as requested; no substitutions
Delivery: as requested
Line: 1 | 10 | EA | 9.00
Freight: 25.00
Tax basis: exclusive
Tax: none
Fees: none
Discount: none
Total: 115.00
Valid until: 2027-03-10
Delivery by: 2027-03-20
Lead time: 35 days after_order
```

- Use the stable RFQ identifier without the revision suffix. Line numbers are the numbers in the RFQ email. Each requested line must appear exactly once with its requested quantity and unit; the fourth column is the quoted price per unit. Only attest that scope and delivery are “as requested” when there are no substitutions or changed delivery terms.
- State all four adjustments as fixed amounts or `none`. Tax basis is `inclusive` or `exclusive`. The total must reconcile after rounding each extension and each adjustment to the currency's minor units. Included tax is not added again.
- Dates are calendar dates in YYYY-MM-DD. Expiry and relative lead time are optional. A hard need-by requires an explicit latest committed delivery date, not an estimate derived from lead time. Relative lead time uses whole days and `after_order`, `after_approved_submittals` or `after_payment`.
- The extractor is deterministic, not a model. Unknown fields, mismatched quantities or units, alternate scope, conditional terms, unsupported or ambiguous attachments, and totals that do not reconcile stay out of automatic comparison and produce a reply-scoped review exception. The PDF is inspected for text, never rendered or executed. Only quote fields can reach the quote service; extraction cannot grant approval, change recipients or authorize workflow actions.
- The RFQ's **Enter quote from retained reply** action reuses the reply and its evidence. A reviewer can enter a latest delivery date with a locator to where the supplier commits to it; it reaches comparison only when that quote has been reviewed. The retained attachment (or body artifact for attachment-free mail) is also the quote's evidence link. For attachment mail, the original body normally lives on the private message row rather than in a second artifact. Additional received attachments are preserved but not auto-interpreted.

## QA contractor replay

This adapts the supplied contractor probe to send a real text PDF in the documented format. The QA attachment was a PDF signature followed by plaintext, not a renderable PDF, and it omitted per-line scope and explicit adjustment statuses. The original ambiguous/malformed case is exercised through the retained reply fallback; the replay tests the normal path without buyer field entry or a solver-only control.

```sh
export PIER_MODE=local
export DATABASE_URL=postgres://pier:pier_local_only@127.0.0.1:54329/pier_qa_probe
export PIER_LOCAL_STORAGE_DIR=.pier-data/contractor-probe
npm run db:reset
npm run predev
npx tsx scripts/contractor-probe.ts
```

Compare on explicit invocation; automatic recommendation triggering is out of scope. This is synthetic only and the recorded decision is internal, not an award or an order.
