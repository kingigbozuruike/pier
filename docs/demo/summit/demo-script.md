# Summit Office Development: presenter's script

A click-by-click run of the Summit job for an audience, from the architect's email to the exported register.
Every step is a click in Pier. The only things typed are the words a person would type in a message.

Two labels need care. Anything marked **⟨57⟩** is owned by the intake and reply work, and anything marked
**⟨59⟩** by the proposal and send work; the button names in those steps are written as they are expected to
read and must be checked against the built screen before the run. Where a ⟨57⟩ or ⟨59⟩ step still opens in a
terminal on the day, say so and keep the same order: the audience must never see a message id pasted or a
command typed. Everything else is the labels the product has today.

Say nothing on screen that describes the project as a simulation. The company and the job are fictional; the
product, the mailbox, the sends and the readings are not. If someone asks, the answer is: "the project is a
made-up job that a real architect would recognise; everything Pier does with it is real."

## Before the audience arrives

| Do once | Where | Why |
| --- | --- | --- |
| Sign in as the workspace owner | `/` | The live pages are gated to one admin identity |
| Confirm the mailbox is connected and the retention worker is running | your terminal, once | A stale lease makes every live screen refuse to read |
| Check the ledger line reads `$6 cap, $X left` | `/projects/<id>/gc/live` | The readings are metered; a nearly empty ledger stops the run |
| Confirm six trades are approved and `rebar` is pending | the directory | One deliberate refusal to show, if it comes up |
| Keep [the playbook](participant-playbook.md) open on the sending side | another screen or a phone | The counterparties are played by you or a colleague |

Do **not** create the project by hand before the run. The whole point of act 1 is that the job arrives and
Pier finds it.

## Act 1 — the job arrives (2 minutes)

**Send:** as Dana Whitfield (`+architect`), subject `Summit Office Development: schematic design package for
procurement`, body [`project-email.txt`](project-email.txt), the five documents attached.

**Say:** "An architect has sent us a project: a nine-storey office building, about 240,000 square feet, with
the owner's program, the schematic narrative and a preliminary schedule. This is the email a general
contractor actually gets — no takeoff, no spreadsheet of packages, just a design package and two questions."

**Click:** **Check mail** in the **Project inbox** — the page also checks by itself when it opens — then
**Review this message** on the new card ⟨57⟩. No message id is typed any way, and no terminal appears on
screen.

**Appears:** the message with its sender, subject, thread, the five attachments with their type and size, and
the body as received.

## Act 2 — Pier reads it (3 minutes)

**Say:** "Pier reads the email and then reads each attached document, and it has to show me the line it read
every value from. If a document does not state something, it stays empty rather than being filled in."

**Click:** **Read this message** to see the sender, subject, the five attachments with their type and size and
the exact body; tick "I read this exact body and these attachments…", then **Record intake** ⟨57⟩. The five
documents are classified in that one metered step, so nothing else is clicked to read them.

**Appears:** a reading per document with a quote and a line for every value it proposes: the project name, the
job reference, the location, the phase, and the candidate packages — steel, roofing, cooling, switchgear and
glazing — each with the required-on-site week, the date and the dependency the program or the schedule states.

**Say, pointing at the packages:** "Those came out of the documents, not out of the email, and not out of
anything I typed. Steel is needed on site in week 48, which is Monday 29 November 2027. Switchgear waits on
cooling, and roofing and glazing wait on steel."

**If asked why a value is empty:** that is the honest answer — the document did not state it.

## Act 3 — the project exists (1 minute)

**Click:** **Create a project** ⟨57⟩, name and job reference confirmed from the reading, then **Record
decision** / **Create project**.

**Appears:** the project page, with the documents kept as received and a link to the cited packages.

**Say:** "That is the only record Pier writes from the email. Everything else it read stays a proposal until
I approve it."

## Act 4 — the design is not finished, and Pier says so (2 minutes)

**Click:** **Project documents** → the candidate package cards, then open the narrative's gaps.

**Say:** "Schematic design, about sixty percent. The architect tells us what is frozen and what is not: the
steel grid is fixed but the member sizes are not; the cooling equipment is sized on an assumed 520-ton load;
the switchgear bus rating waits on a utility letter and on the mechanical loads. Nine numbered gaps, each
with the week it is needed and the packages it blocks."

**Appears:** the gaps with their reference numbers, and the package cards naming the gap that holds each one.

## Act 5 — two inquiries, on steel (4 minutes)

**Say:** "The owner wants to know what the schedule exposure is. So we ask the two steel firms on our approved
directory — one supply-and-fabricate, one fabricate-and-erect — for a lead time, a basis, exclusions and an
indicative price. Not a bid: the design is not ready for a bid."

**Click:** on the steel package, draft the inquiry ⟨59⟩, then **Review exact inquiry** → read recipient,
subject, body, attachments and the return-by date → **Approve exact inquiry** → **Send live now**.

**Appears:** `Sent and recorded` with the receipt, and the reply clock moving to `awaiting reply · return by
<date>`.

**Say:** "The recipients are the directory's own addresses, and I approved the exact words before anything
left. Pier will not send this twice."

Repeat for the second steel firm.

## Act 6 — the replies come back (5 minutes)

**Send:** Dale's and Priya's first replies from [the replies folder](replies/).

**Click:** press **Check mail** in the **Project inbox**; the reply appears under the inquiry's own package
card in **Replies to this inquiry** ⟨57⟩, so no id is looked up. **Review reply** → **Read this reply** shows
the sender header, the Message-ID read from the reply itself and Gmail's authentication result beside the
body; tick and press **Record and interpret this reply**, then **Review this reply** → **Mark this reply
reviewed**.

**Appears:** cited `Lead weeks` 34 and 32, each basis, `estimate` certainty, exclusions and an indicative
price — every one with its quote. The reply feeds nothing until the review step.

**Say:** "34 weeks from release of shop drawings, which puts a week-16 release at week 50 against a week-48
need. Two weeks late, before anyone has done anything wrong."

## Act 7 — the comparison refuses to flatter (2 minutes)

**Click:** the package's **Prices across counterparties**.

**Appears:** `incomparable`, with the reason: one firm's price excludes erection and connection design, the
other includes them, and their lead bases differ. Both figures are shown untouched.

**Say:** "The honest answer here is that these two numbers are not the same thing. Pier will not turn two
different scopes into one comparison, and it will not convert a currency or average a range to look clever."

## Act 8 — the forecast (3 minutes)

**Click:** accept the reviewed reply as the forecast baseline and revision ⟨59⟩ — the cause and the release
week come from the reply and the schedule, not from typing.

**Appears:** **week 50, two weeks past the need**, with the baseline and the current forecast kept separate.

**Say:** "Two weeks of exposure on steel. That is a material-level number, not a claim that the building
opens two weeks late."

## Act 9 — the mill moves (6 minutes)

**Send:** Dale's revision, 40 weeks, with the mill position and the alternate route.

**Click:** record and review the revision, then accept it as the next revision.

**Appears:** **week 50 → week 56, eight weeks past the need, six weeks later than before**, with week 50 kept
as the previous forecast.

**Say:** "Same package, same supplier, worse news: eight weeks of exposure. The alternate mill is a 36-week
position with its own conditions — ex-works, no shop priming, a premium, and no galvanising. Pier will not
quietly swap the two: it shows the conditions and asks for a decision."

## Act 10 — the mechanical side answers (2 minutes)

**Send:** Tomas's design-readiness reply.

**Click:** record and review it, as above.

**Appears:** the cooling package's claimed load, unit sizes and weights, the frozen and unfrozen items, and
the gap (`EN-06`, the glazing values) still open.

**Say:** "This is what 'the design is not ready' looks like as evidence: I can see exactly which input holds
the selection and who owes it."

## Act 11 — the decision and the follow-through (4 minutes)

**Click:** the decision the register proposes ⟨59⟩ → read it → approve the exact follow-up → **Send live now**
→ the reply lands → record it → close the item.

**Say:** "Pier asks one specific question with a date on it, in the thread it already owns. The objective stays
open until the answer actually changes something; sending an email is not finishing the work."

If the closure is unresolved, say so: "It is still open, and the clock is still on it."

## Act 12 — export and restart (2 minutes)

**Click:** **Export CSV** on the register, then **Audit history**.

**Say:** "What the screen shows is what the CSV carries, including which packages are exposed and which are
unknown. Every approval, send, reading and closure is in the history with who and when."

**Then:** reload the page. Everything returns as it was.

## If something goes wrong

| What you see | What to say | What not to do |
| --- | --- | --- |
| A reading refuses a document | "It kept the file and refused the reading rather than guess. Here is the reason it gave." | Do not re-upload a doctored file |
| A send returns `uncertain` | "We do not know whether that left. Pier will not resend it; I check the Sent copy." | Do not click send again |
| The ledger refuses a reading | "The workspace budget is the limit. That is a spend decision, not a bug." | Do not raise it mid-run |
| The forecast reads `Unknown` | "It is missing one fact, and it names it. That is more useful than a number I could not defend." | Do not edit a row to force a date |
| A package appears without a source | "That would be a defect: every package has to quote a line." | Do not carry on as if it were right |

## What the audience should take away

- The job came in as an ordinary email with ordinary attachments, and no one retyped it.
- The packages, the weeks and the dependencies were read from the documents and cited.
- Pier compared two real offers and refused to pretend they were comparable.
- The forecast is arithmetic anyone can check, and it moves when the supplier's own numbers move.
- Every outbound word was approved first, and nothing was awarded, ordered or promised.
