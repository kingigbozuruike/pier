# Approved trade directory and procurement rules

The organization's approved trade directory is [trade-directory.csv](trade-directory.csv). It is the only
source of counterparties for a trade inquiry. This page states what the directory means and the rules a
procurement run follows. `status` in the CSV is what a deterministic rule reads; nothing in this file
overrides it.

## Directory

| Column | Meaning |
| --- | --- |
| trade_code | Stable short code for the trade |
| trade_name | Trade description as the firm names it |
| package_codes | Package tokens this trade may be invited on |
| company | Legal or trading name of the firm |
| contact_name, contact_title | The person the inquiry is addressed to |
| email | The one mailbox the firm receives inquiries at |
| phone, city | Contact details as recorded by the GC |
| relationship | Why this firm is in the directory |
| status | `approved` may be invited; `pending` may not |
| notes | Scope limits and open compliance items |

Seven firms are listed. Six are `approved`. One reinforcing steel prospect is `pending` until its
certificate of insurance and W-9 are on file; a pending firm is not a recipient, not an alternate and not
a fallback, and the record says why rather than only that it cannot be used.

## Eligibility rules

- **Approved and current.** A recipient must be `approved` in the directory at the moment the request is
  approved. A pending, archived or unlisted firm is never selected, however well it fits the scope.
- **One trade code per inquiry.** An inquiry carries one package and one counterparty. Two firms on the
  same package are two inquiries, each approved on its own.
- **Preferred is not automatic.** Where more than one approved firm covers a package, the preferred
  relationship is the default, and an alternate is invited deliberately, with the reason recorded. A
  preferred relationship is never silently replaced.
- **No substitution of identity.** The recipient address is the directory address. A reply is correlated
  to the exact address that was asked. A message that arrives from a different address is a different
  counterparty, not a correction of one.
- **No free-form addresses.** A new address is added to the directory through the GC's own record keeping,
  with the reason, before it is used.

## Inquiry types and design maturity

| Inquiry | Use it when | It is not |
| --- | --- | --- |
| Lead-time and availability inquiry | A package is identified and the design is at schematic design or earlier | A price request the trade can be held to |
| Budget request | The design is developed enough for a stated scope and a basis | A bid |
| Request for quotation | The scope, quantity and basis are frozen and a like-for-like comparison is intended | An award |
| Release or order | A qualified human, an approved subcontract and an authorized commercial party decide | Anything Pier decides |

The package state in the register governs which of these is honest to send. While the design narrative is
at schematic design with open gaps, a lead-time and budget inquiry is the limit, and an indicative price
is recorded as indicative with its basis, never as a bid.

## Approval and dispatch

- **Exact approval.** A human approves the exact recipients, subject, body and attachments. Any change to
  any of them is a new approval. An approval is not permission to send anything else in the same thread.
- **One send per approval.** An uncertain outcome is recorded as uncertain and is not retried blindly.
- **Approval is not authorization for the work.** Pier does not award, order, commit, or promise a date on
  behalf of the GC, and nothing it writes is a purchase order.

## Reply handling

- Every request carries a return-by date: five working days after the request was drafted, on weekdays.
  The date is stated in the request, and it is the same date the register counts down from.
- One reply slot per request. An acknowledgement that carries no lead figure does not close the request.
- A late reply is recorded late. It still changes the record; it does not reopen a closed item.
- A follow-up is sent only when a specific missing fact is decisive. It is threaded to the original
  request and approved like any other send. There is no reminder timer and no repeat outreach.
- A reply is not an award, and receiving one never closes the procurement work by itself.

## Prices

- An indicative price is recorded with the currency and the basis the trade stated: per ton, per square
  foot, lump sum. A basis that was not stated is not inferred.
- Two prices are compared only when they come from two firms, in the same currency, on the same basis,
  with scope and exclusions that do not conflict. Otherwise the figures are shown as stated and the reason
  a comparison is not made is named.
- Pier does not convert currencies, divide a total by a guessed quantity, or average a range.
- Alternate routes, premium options and mill substitutions are recorded as the trade stated them, with
  the conditions attached. They are recommendations for a human to accept or refuse.

## Escalation

Raise the package to the GC for a decision, rather than drafting another question, when:

- a stated lead time moves by more than two weeks from what the record holds
- a delivery or release date lands after the package's required-on-site week
- the trade's exclusions remove scope the package assumed it was buying
- an item on the design narrative's missing-information list passes the week it was needed by
- capacity, compliance or an approval gate is unknown in a way the trade will not resolve
- a reply contradicts an earlier one without withdrawing it

The escalation states the package, what changed, the evidence, what is unknown, and who has to decide.
It does not propose an award.

## Records and history

- A communication is retained as sent and as received, with its thread, message identity and date.
- A quote, an estimate and a commitment are separate records. A later figure replaces neither; it becomes
  a new revision, and the earlier forecast stays visible as a previous revision.
- The procurement register can be exported as CSV. The export states what the screen states, including
  unknown values as unknown.
