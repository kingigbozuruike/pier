# Project documents and candidate packages

A GC opens a project from a short form and the documents it already has, and Pier turns those documents
into a provisional, fully cited register. This is the MVP's project-discovery path
([MVP 5.2 and 5.3](../docs/project-state.md)): the GC never adds a takeoff, never maps a column and never
types a package. The project email path lands in the same project record.

## What the GC does

1. On **Projects**, **New project** takes the project name and, optionally, job reference, location,
   owner, architect, project type and design phase, plus up to eight documents.
2. If documents are attached, Pier keeps each original and opens `/projects/[projectId]/intake`; without
   them it opens the project as before. An owner or architect email goes through **Intake review** and
   its create or link decision attaches that message and its attachments to the same project record.
3. **Read documents** classifies each document and proposes candidate packages. Every value shows the
   quote and the document line it came from. A fact reads "Not read yet" until a document that states
   it has been read, and "Not stated in the documents" only after that. Documents that disagree,
   values that are absent and dependencies no document names are listed for review.

Nothing on this path approves a specification, commits a quantity, maps a trade contact or authorises an
inquiry. A package is a proposal until somebody uses it.

The same reader runs on the live pilot path: when a message's attachments are read behind the live
attachment gate, each one with readable text is classified by this reader on the shared ledger, and the
accepted intake attaches those originals and readings to its project, so the register below is what the
GC reviews either way. See [the live Gmail pilot bridge](gc-workspace.md#live-gmail-pilot-bridge).

## What the GC sees next

The packages a reading proposes become the project's own register. Reading a project's documents seeds
one `gc_package_register` row per cited package with `source = 'documents'`, the source line
(`owner-program.pdf · line 3`) and, where a document states them, the required-on-site date, its project
week, the dependency and the design readiness (migration 0043). Seeding is additive and idempotent: a row
that already exists — seeded earlier or made by hand — is never rewritten, so a second read changes
nothing. That also means a row seeded from a partial read keeps the evidence it was seeded with;
re-reading a corrected document never silently upgrades a row a person may already have reviewed. The project page shows those packages with their citations and a primary link to this page; the
GC workspace lists the same rows with their need-by, dependency and readiness, and only asks for a
takeoff when a project has no documents to read.

## Who may use it

The local workspace's admin: a seeded local identity or the real pilot owner. Each read is still
authorised through project membership, so a project an admin cannot see is not found. Deployed mode has
no such surface at all.

## Formats and reading

| Format | Read as |
| --- | --- |
| CSV, TSV, text, Markdown | UTF-8 text, as written |
| PDF | page by page, up to 20 pages |
| XLSX | the first worksheet, in sheet order |

The bytes decide the type and the file name must agree, so a renamed binary is refused instead of stored.
The form's server action accepts up to 90 MB so that eight 10 MB documents reach Pier's own field errors
rather than a framework rejection.
A file whose text cannot be read is kept and recorded as unreadable with the reason; it never becomes an
empty reading. Text is bounded at 32 768 characters per document, and a document larger than 10 MB is
refused at upload.

The reader is the same deterministic reader the live attachment intake uses
([gc-workspace.md](gc-workspace.md#live-gmail-pilot-bridge)); extraction is one model call per document.

## The model call

- Model: `claude-haiku-4-5`, output bounded to 2 048 tokens.
- Classification: `program`, `schematic`, `specification`, `schedule`, `procurement_register`,
  `package_list`, `correspondence` or `other`.
- Extraction: project name, job reference, location, owner, architect and start date, and candidate
  packages with scope, estimated quantity and unit, required-on-site date, dependency and design
  readiness — each only where the document states it. Every citation carries the document's line and
  its quote plus, where the quote holds one, the fact itself as short text (`text`). That text must
  appear inside the quote, so a model can shorten "Owner: Summit Ridge Development LLC" to
  "Summit Ridge Development LLC" but never add words the document does not contain. The screen shows the
  text as the value with the quote beneath it, and shows only the quote — labelled as the document's
  words — when there is no text.
- Deterministic validation holds every fact to its document, fact by fact. A quote that is not on the line it
  cites (or the two lines after it, for a wrapped paragraph), a quantity that is not the number in its quote,
  a date that is not in its quote or not a real calendar date, a repeated package code, a document's own
  control number offered as the job reference, and a release week that is not before the required week each
  drop **that one fact**; the rest of the reading stands and the reading records what it dropped. A reading
  is refused whole only when it is cut off at its output limit, is not JSON, or nothing in it could be
  checked, and is then stored as unreadable with the reason.
- The reader answers in one JSON shape (`text` for an extracted fact, `open_items` for the design items a
  document lists as open). An open item carries its reference, description, owner, project week and the
  package codes it affects, each read from its own row, so the project screen and the inquiries use the
  fields and never match a sentence. Documents that list packages (schedule, program, package list) are read
  first, and the codes they settle are passed to the narratives, which describe known packages and do not add
  their own components as packages. When two documents name the same open item, the entry that states
  who owes it and by which week is the one kept, whichever document was read first.
- Column names are the GC's own: a workbook with `Package, Description, Estimated quantity, Unit,
  Required on site, Depends on` and a schedule with `row_type, id, name, …, required_on_site_week,
  required_on_site_date, depends_on` both reach the same register.

A bare number beside a required-on-site date is read as that package's week only when the document says its required-on-site figures are weeks (a column such as `required_on_site_week`, or a sentence calling the figure a week); a release week and the same week with its date, stated by two documents, are one fact.

Dates are read from the quote, not from the model's formatting: `2028-09-01`, `1 September 2028`,
`Sept 1, 2028` and a stated `week 48` all parse, and a model value that contradicts its own quote is
refused. When the model gives no date and the quote carries several, the words decide: a required-on-site
date follows "required", "need", "install", "deliver" or "on site", and a project start follows "notice to
proceed", "start" or "commence". If the words do not say, nothing is picked — the field is left unresolved
and the package is flagged. A need-by may carry a date, a stated week, or both; when both are stated and disagree, or when
a stated week disagrees with the week its own date computes to, the package is flagged.

Project weeks are computed only from a cited start date: week 1 begins on that date and a date before it
has no week. No document start date means need-by dates stay calendar dates and the ambiguity is listed.

## What a trade inquiry says

An inquiry is composed by code from the register, with no model call, and says each thing once: who we are
and the job, the package and its scope, the required-on-site date as `Project week 48 (29 November 2027)`,
the design status, the open items that name this package (one line per reference, so an item listed in two
places is one line), what we need, and by when. It names no file or line, never says how Pier read or
reconciled the documents, and adds no work the documents do not state. When documents word a package's
scope differently, the wording that lists the packages still speaks first and, among wordings of the same
standing, a wording is quoted as the scope only when it names the package in full (every word of the fullest name the documents give it) and states no requirement — a measure, a warranty term or a week — and when none does, the fullest package name is the scope ("Structural steel framing", "Curtain wall and glazing"), so a schedule remark or a program clause is never taken for a scope. The reader is told to read each package from its own table row and to leave the scope empty rather than quote a remark. A message ends with "Thank you," and the sender's name and firm only when the sending user is a real one; a seeded stand-in user is never named.
The five questions to answer are plain-word lines (`Lead weeks:`, `Lead basis:`, `Certainty:`,
`Exclusions:`, `Price (optional, indicative only):`) that the reply reader still matches. Attachments go
out with the type they are: a file that arrived by email is stored as `application/octet-stream`, and
`documentContentType` reads a PDF or CSV from its name (and a PDF from its first bytes) at preparation and
again at send, so an approved draft written earlier is sent typed correctly without changing what was
approved. A draft nobody has approved, claimed or sent is prepared again from the current register by the
pilot's own pass (`refreshDraftInquiries`): its recipient, return-by date and message identity are kept, the
change is an `inquiry_draft_prepared_again` audit event naming the replaced and the new digest, and
nothing is deleted or touched once an inquiry is approved.

## What a follow-up question says

A follow-up is composed by code from the record and greets the contact by the first name the inquiry used. It
says where the package now lands against the week it is needed, quotes the trade's own stated condition whole
(no gap codes, no trailing dots), asks the trade to confirm it in writing, asks what would turn an estimate
into a commitment, and ends with `Please reply by 29 December 2026, or say if you cannot respond by then.`
and, when the sender is a real user, the same sign-off the inquiries carry. A draft nobody has approved is
withdrawn and prepared again when its wording is out of date (`followup_draft_prepared_again` audit event);
an approved or sent follow-up is never changed.

## Gates and spend

Reading is off unless all three hold in the environment:

| Variable | Value |
| --- | --- |
| `PIER_DOCUMENT_MODEL_ENABLE` | `1` |
| `PIER_DOCUMENT_PRICING_CONFIRMED` | the exact pricing line below |
| `ANTHROPIC_API_KEY` | the workspace key |

```
claude-haiku-4-5 input=1 output=5 cache_write_5m=1.25 cache_write_1h=2 cache_read=0.10 USD/MTok service_tier=standard_only
```

Haiku 4.5 does not accept an inference geography, so the request no longer sends one and the line no longer claims one. The line confirmed before this change (the same prices with `inference_geo=global`) is still accepted, so a workspace that already set it needs no new value; set the line above for a new one. The reader's output limit is 6 000 tokens, and a provider response with an error status is never billed: its reservation is returned and the message's attempt is not spent.

One reservation per document is taken on the existing aggregate interpretation ledger before the call and
settled to its actual cost afterwards, with headroom for cache writes so settlement cannot exceed the
reservation; a rejected or mismatched response halts the ledger rather than guessing. A per-document
advisory lock means a second click while a reading is in flight pays nothing and reads nothing twice. With
the gate off, documents stay unread and the page says so — nothing is fabricated, and a failed attempt is
reported on the page instead of being dropped.

## Storage

| Table | Holds |
| --- | --- |
| `projects` | the short form's own fields: `location`, `owner_name`, `architect_name`, `project_type`, `design_phase` |
| `artifacts` | the original bytes, `kind = 'project_document'` |
| `gc_project_documents` | one row per document per project, `source` `upload` or `email`, immutable |
| `gc_document_readings` | one immutable row per document: the classification and cited proposals, or the reason it could not be read |

The merged register is derived from the readings on every read; there is no second copy of a fact to drift.

## Retention

Both tables are permanent project records, not expiring pilot rows: a document and its reading stay for
the life of the project, are never updated, and are removed only with the project's own records. The
original bytes remain in the private artifact store under the project, and nothing here is swept on the
168-hour clock the Gmail pilot store uses. A superseding document is added as a new row; the reading it
replaces stays as history.
