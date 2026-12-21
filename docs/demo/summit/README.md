# Summit Office Development demonstration set

The source documents for one awarded job, the Summit Office Development, in a workspace with no customer data. They are the inputs a
GC would receive and the records its own office would hold: an owner program, an architect's schematic
design narrative, a preliminary schedule, an approved trade directory with procurement rules, the project
email that starts the job, and a participant playbook with the replies test participants send.

Every company, person, address, price and date here is invented for the demonstration. The documents
themselves carry no such label, because a real project email does not; this page is where that is stated.
The only real addresses are the founder-controlled test inboxes at `kingparamount101@gmail.com` and its
`+` aliases.

## Documents

| File | What it is | Written by |
| --- | --- | --- |
| [project-email.txt](project-email.txt) | The owner/architect message that starts the job: the subject on the first line, then the prose body naming the documents, the milestone dates and the two questions, with no package table in it | `scripts/summit-demo-documents.ts` |
| [owner-program.md](owner-program.md), [owner-program.pdf](owner-program.pdf) | Owner's project program SRD-2614-PGM-003 Rev 3: areas, floors, phasing, target milestones, and the package list with each required-on-site week and dependency | The script (Markdown and PDF from one source) |
| [architect-schematic-design.pdf](architect-schematic-design.pdf) | Schematic design narrative HPA-2614-SD-100 Rev 0: structural, mechanical, electrical, roofing and glazing sections, design maturity and missing-information gaps | The script |
| [milestone-schedule.csv](milestone-schedule.csv), [milestone-schedule.pdf](milestone-schedule.pdf) | Preliminary schedule SRD-2614-SCH-001 Rev A: milestones and each package's required-on-site week and date | The script (CSV and PDF from one set of rows) |
| [trade-directory.csv](trade-directory.csv) | The approved trade directory: seven firms, six approved and one pending, with contact identities | The script |
| [procurement-rules.md](procurement-rules.md) | What the directory means: eligibility, inquiry types, approval, reply handling, prices, escalation | Hand-written |
| [demo-script.md](demo-script.md) | The presenter's click-by-click script of the run, with what to say and what appears at each step | Hand-written |
| [participant-playbook.md](participant-playbook.md) | What each human participant sends and replies, and what they must not do | Hand-written |
| [replies/](replies/) | The trade reply bodies the participants send, one per firm and moment | Hand-written |

## The project in one paragraph

Nine storeys of Class A office over two levels of below-grade parking at 1180 Kestrel Parkway, Summit
Ridge, Colorado: 239,600 gsf above grade, a cast-in-place parking structure with a structural steel tower
above it, 282 parking stalls. The owner is Summit Ridge Development LLC, the architect is Halstead & Pike
Architects, and the construction manager is Breakwater Construction Group. Phase 1 is Levels 1-5 and the
podium; Phase 2 is Levels 6-9 and the penthouse.

**Schedule basis.** Project week 1 is the week of Monday 4 January 2027, the owner's notice to proceed.
Every date in the set is derived from that origin, so changing the origin changes every date at once and
no document can drift from another.

## Packages and their weeks

| Package | Required on site | Start | Assumed lead | Depends on |
| --- | --- | --- | --- | --- |
| `steel` | week 48 (2027-11-29) | week 16 | 34 weeks | - |
| `roofing` | week 52 (2027-12-27) | week 30 | 22 weeks | steel |
| `cooling` | week 54 (2028-01-10) | week 24 | 30 weeks | - |
| `switchgear` | week 56 (2028-01-24) | week 26 | 30 weeks | cooling |
| `glazing` | week 58 (2028-02-07) | week 30 | 28 weeks | steel |

The steel arithmetic the demonstration is built around: a release in week 16 and a 34-week lead puts
delivery in week 50, two weeks past the week-48 requirement; a revision to 40 weeks puts it in week 56,
eight weeks past.

## Regenerating

```sh
npm run demo:summit-documents
```

The script writes the PDFs, the owner program Markdown, both CSVs and the project email, then reads each
PDF back through the repository's own attachment reader (`src/server/gc-intake/attachment-text.ts`) and
refuses to finish if one no longer parses as text. It also refuses a project email body over 4096 bytes,
which is the bound the live intake applies, and a table wider than the page.

The reply bodies are hand-written: they are what a person types, not output. `tests/unit/summit-demo-documents.test.ts`
checks that every PDF reads back through the reader, that the project email carries no package table and no
machine-readable block, that the attached program and schedule state every package with its required-on-site
week and dependency, and that the email, the schedule CSV and the directory still agree with each other.

## How a run uses it

1. The architect's email arrives in the GC inbox (playbook step 1). The body is prose; Pier reads it for the
   project and job reference, and reads the attached program, narrative and schedule for the packages, each
   quoting the row it came from.
2. The GC reviews the proposed packages against [the directory](trade-directory.csv) and [the rules](procurement-rules.md),
   and approves the exact inquiries.
3. The trades answer with [the replies](replies/), including a cooling design-readiness answer and a steel
   lead-time revision.
4. The register is read and exported against the schedule.

The [MVP demo runbook](../gc-demo-runbook.md) is the operator script for that run. This folder is its
inputs, not its instructions.
