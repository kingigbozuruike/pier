# Summit Office Development: presenter's script

A click-by-click run of the Summit job for an audience, from the architect's email to the exported register.
The whole run happens on one screen, `/`, and the only things typed are the words a person would type in a
message.

Every button named below was checked against the one-screen pilot at `pilot/one-screen-b` (stage 1–3 on
main in pier#106, stages 4–7 in PR B). Every step is a click: no message id is pasted, no terminal appears
on screen, and the screen checks the mailbox by itself, so nobody presses anything to make mail arrive.

Say nothing on screen that describes the project as a simulation. The company and the job are fictional; the
product, the mailbox, the sends and the readings are not. If someone asks, the answer is: "the project is a
made-up job that a real architect would recognise; everything Pier does with it is real."

## Before the audience arrives

| Do once | Where | Why |
| --- | --- | --- |
| Sign in with the pairing code handed to you | `/` | The pilot is gated to one handed-out code, not a password |
| Confirm the screen says **Pier is watching the inbox.** | `/` | If it says the mailbox cannot be read, the run cannot start |
| Confirm the budget line still has room | the operator's own record, not the screen | The readings are metered, and a nearly empty budget stops the run |
| Confirm six trades are approved and `rebar` is pending | the directory | One deliberate refusal to show, if it comes up |
| Keep [the playbook](participant-playbook.md) open on the sending side | another screen or a phone | The counterparties are played by you or a colleague |

Do **not** create the project by hand before the run. The whole point of act 1 is that the job arrives and
Pier finds it.

## Act 1 — the job arrives (2 minutes)

**Send:** as Dana Whitfield (`+architect`), the message in [`project-email.txt`](project-email.txt) — its first
line is the subject, the rest is the body — with the five documents attached. The `SUM-104` in the subject is
what routes the message to this job; leave it in.

**Say:** "An architect has sent us a project: a nine-storey office building, about 240,000 square feet, with
the owner's program, the schematic narrative and a preliminary schedule. This is the email a general
contractor actually gets — no takeoff, no spreadsheet of packages, just a design package and two questions."

**Watch:** the screen, which is already on `/`, changes from **Pier is watching the inbox.** to a reading and
then to a notice by itself — a tab left visible checks the mailbox every fifteen seconds. Nothing is clicked
to fetch it.

**Appears:** one notice with the project name, the job reference, who sent it and when, how many documents
came with it, and the location and design line the documents themselves state — plus **Approve** and **Not a
project**.

## Act 2 — Pier reads it (3 minutes)

**Say:** "Pier reads the email and then reads each attached document, and it has to show me the line it read
every value from. If a document does not state something, it stays empty rather than being filled in."

**Click:** **Approve**. That is the only click in this act: the reading is already done, and approving it is
what creates the project from what the documents said.

**Appears:** the job, with its name, job number, address and design line, owner, architect and job start; then
**Needs you**, **Schedule**, **Trade inquiries**, **Still open**, **Export register (CSV)** and **History**,
then **Still needed**, **Market research** and **Documents**.

**Say, pointing at the documents:** "Those are the files as they arrived, and each name opens the stored
original. The packages, the weeks and the dependencies came out of them, not out of the email, and not out of
anything I typed."

## Act 3 — the design is not finished, and Pier says so (1 minute)

**Point at Still needed.** Column and beam sizing and the mill order list from the structural engineer in
week 12; connection design criteria in week 16; the utility fault current and service letter from the owner
in week 18; the cooling load calculation and selections from the MEP engineer in week 20; curb, drainage and
screen criteria in week 22.

**Say:** "Schematic design, about sixty percent. Each line names the one input that holds a package and who
owes it, so nobody has to interpret a narrative to find out what is missing."

**Point at Market research**, two lines with their dates and sources: what the public record says about
rooftop equipment, mill order books and switchgear delivery.

**Say:** "That is research, not a forecast. It says what it read and when, and it never becomes a lead time on
its own."

## Act 4 — Pier prepares the inquiries (2 minutes)

**Point at Needs you:** one card per package, each with the firm, the package and what the inquiry asks for —
lead time in weeks, what the lead time runs from, whether it is an estimate or a commitment, what the work
leaves out, and an indicative price and what it is quoted per. The reply is asked for by 28 December 2026,
with the documents the inquiry carries named on the card.

**Say:** "It prepared the questions from the scope, the required-on-site week and the maturity the documents
state, and it picked the firm from our own approved directory. It has not sent anything, and it will not
until I approve that exact message."

## Act 5 — send the two on steel (4 minutes)

**Click:** **Approve and send** on **Kestrel Iron Works LLC**'s card. The card goes, and the trade appears
under **Trade inquiries** as sent.

**Then:** **Approve and send** on **Ridgeline Steel Fabricators**' card.

**Say:** "Two firms on steel is deliberate. The comparison is only independent if two firms answer the same
question, and nothing has left the building until I press that button on that card."

**If someone asks why only one firm on the others:** "One approved contact per package is what the directory
gives on those, and Pier does not invent a second name to make a comparison look fuller."

## Act 6 — the replies come back (4 minutes)

**Send:** Dale's and Priya's first replies from [the replies folder](replies/), as the playbook says.

**Watch:** the screen, which records and reviews each answer by itself. Nothing is pasted, and no mail is
attached by hand.

**Appears under Answers:** each firm's own line — `Kestrel Iron Works LLC quoted 34 weeks.` with its price
and price basis, `Counted from release of approved shop drawings and mill order placement`, `Stated as an
estimate`, and what the work leaves out; then Ridgeline's, from contract execution, on the rolling slot.

**Say:** "34 weeks from release of shop drawings, which puts a week-16 release at week 50 against a week-48
need. Two weeks late, before anyone has done anything wrong."

## Act 7 — the comparison refuses to flatter (2 minutes)

**Point at the line above the two offers.** "The firms quoted on different bases or left out different work,
so their prices are not compared. Each is shown as it was stated."

**Say:** "The honest answer here is that these two numbers are not the same thing. One excludes erection and
connection design, the other includes them, and their lead bases differ. Pier will not turn two different
scopes into one comparison, and it will not convert a currency or average a range to look clever."

## Act 8 — the schedule states the exposure (2 minutes)

**Point at Schedule.** Structural steel framing and steel deck: needed project week 48, Kestrel Iron Works LLC
gave 34 weeks, and the line says `Lands in project week 50, 2 weeks past project week 48.`

**Say:** "Two weeks of exposure on steel, in the same words the schedule uses, with the date beside the week.
That is a material-level number, not a claim that the building opens two weeks late."

## Act 9 — the mill moves (6 minutes)

**Send:** Dale's revision, 40 weeks, with the mill position and the alternate route.

**Watch:** the screen by itself, then **Needs you** changes into a change card headed **Structural steel
framing and steel deck: project week 56**.

**Read it out:** **What changed** — "Kestrel Iron Works LLC moved from 34 to 40 weeks: project week 50 becomes
project week 56." **What it means** — eight weeks after it is needed in project week 48. **What is unknown** —
the date is an estimate, and the answer's own condition is unconfirmed: the alternate mill holds a 36-week
position if the mill order is placed within 10 business days. **What Pier recommends** — ask Kestrel to
confirm that in writing before the window closes, and to say what it needs from us.

**Say:** "Same package, same supplier, worse news: eight weeks of exposure, and the condition it comes with is
the supplier's own. The alternate mill is a 36-week position with its own terms — ex-works, no shop priming, a
premium, no galvanising. Pier will not quietly swap the two."

**Point at the question under it**, then **Approve and send**. It asks the two things that settle it, in the
thread Pier already owns, and asks for a reply by 28 December 2026.

## Act 10 — the answer to that question (2 minutes)

**Send:** Dale's alternate-mill reply.

**Watch:** the screen. **Schedule** changes to `Lands in project week 52, 4 weeks past project week 48.`, the
change card is gone because what it asked has been answered, and **Still open** now reads
`Structural steel framing and steel deck · the capacity the trade stated — Answered <the day it arrived>`.

**Say:** "It closed the question because the trade answered it, not because the email went out. That is the
difference between sending mail and getting an answer."

## Act 11 — the mechanical side answers (2 minutes)

**Send:** Tomas's design-readiness reply.

**Watch:** **Answers** gains the cooling package: the claimed load, unit sizes and weights, the frozen and
unfrozen items — and **Still needed** keeps `EN-06`, the glazing values, open.

**Say:** "This is what 'the design is not ready' looks like as evidence: I can see exactly which input holds
the selection and who owes it."

**If a package shows no week:** "It waits on another package the plan names, so it has no week yet. Pier does
not invent an overlap to fill the column."

## Act 12 — export and restart (2 minutes)

**Click:** **Export register (CSV)** — the file downloads — then **History**.

**Appears:** one plain page: what was asked of whom and when, what came back, and which questions are still
open, each on its own line with its date.

**Say:** "What the screen shows is what the file carries. Every approval, send, reading and answer is on the
history page with the day it happened, and nothing there is an email body."

**Then:** reload the page. Everything returns as it was: the job, the week the steel lands, the two answers
and the question still open.

## If something goes wrong

| What you see | What to say | What not to do |
| --- | --- | --- |
| A reading refuses a message | "It kept the message and refused the reading rather than guess. Here is the reason it gave." | Do not resend the message with different words |
| A message is held because the sender could not be confirmed | "It will not read mail it cannot verify the sender of. That is the whole point of a mailbox like this." | Do not approve it by hand |
| A send returns uncertain | "We do not know whether that left. Pier will not resend it; I check the Sent copy." | Do not press send again |
| The budget refuses a reading | "The workspace budget is the limit. That is a spend decision, not a bug." | Do not raise it mid-run |
| A package shows no week | "It waits on another package the plan names. Pier does not invent an overlap." | Do not edit a row to force a date |
| A package appears without a source | "That would be a defect: every package has to quote a line." | Do not carry on as if it were right |

## What the audience should take away

- The job came in as an ordinary email with ordinary attachments, and no one retyped it.
- The packages, the weeks and the dependencies were read from the documents and cited.
- One screen showed what needed a person — and only that — and everything else happened without a click.
- Pier compared two real offers and refused to pretend they were comparable.
- The week moved when the supplier's own numbers moved, and the screen said what that meant and what was
  still unknown.
- Every outbound word was approved first, and nothing was awarded, ordered or promised.
