"use client";

import { useActionState } from "react";
import { Badge, Card, CardHeader, formatDateTime } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import type { StoredResearchNote } from "@/server/gc-intake/web-research";
import {
  acceptNoteCopy, citationLabel, emptyNotesCopy, modeChoiceCopy, researchBoundCopy, researchModes,
} from "@/components/gc-intake/research-copy";

type Action = (state: ActionState, form: FormData) => Promise<ActionState>;

/**
 * Unverified public-source research: one metered run against the operator's own questions, then a
 * human accept or dismiss per note. A note never becomes a fact, a forecast input or a decision.
 */
/** What one run can reserve, before the button. */
const costLine = researchBoundCopy;

export function ResearchNotes({ notes, enabled, reason, canAct, projectId, run, review, costMicros }: {
  notes: StoredResearchNote[]; enabled: boolean; reason: string; canAct: boolean; projectId: string;
  run: Action; review: Action; costMicros: number | null;
}) {
  const [state, submit, pending] = useActionState(run, INITIAL_ACTION_STATE);
  const [reviewState, reviewSubmit, reviewing] = useActionState(review, INITIAL_ACTION_STATE);
  return <Card>
    <CardHeader title="Public-source research"
      description="Notes from public pages, searched once per run against your own questions. Web research is a signal, not a supplier quote: nothing here is a price or a decision, and nothing feeds the forecast." />
    <div className="space-y-4 p-4 text-sm">
      {enabled ? <form action={submit} className="space-y-2 rounded-lg border border-divider p-3">
        <input type="hidden" name="projectId" value={projectId} />
        <label className="block text-xs text-muted">What should be researched? One question per line, at most three.
          <textarea name="questions" className="input mt-1 block min-h-20 w-full" required
            placeholder={"Are there public notices of steel mill outages for this delivery window?\nIs there a published building-code change affecting metal deck?"} />
        </label>
        <p className="text-xs text-muted">{costLine(costMicros)}</p>
        <label className="block text-xs text-muted">Optional: paste sources instead of searching
          <textarea name="sources" className="input mt-1 block min-h-20 w-full font-mono text-xs"
            placeholder={"https://example.gov/notice\nPasted text of that page, at least a sentence."} />
          <span className="text-xs text-muted">Separate sources with a blank line. Pasted text lets Pier check that
            every quote really appears in the source.</span>
        </label>
        <p className="text-xs text-muted">{modeChoiceCopy}</p>
        <div className="flex flex-wrap gap-2">
          <button className="btn btn-primary" name="mode" value="search" disabled={pending || !canAct}>
            {pending ? "Researching…" : researchModes.search}
          </button>
          <button className="btn btn-secondary" name="mode" value="pasted" disabled={pending || !canAct}>
            {pending ? "Researching…" : researchModes.pasted}
          </button>
        </div>
        {!canAct ? <p className="text-xs text-muted">{reason}</p> : null}
        {state.message ? <p className={state.ok ? "text-xs text-success" : "text-xs text-warning"} role="status">
          {state.message}
        </p> : null}
      </form> : <p className="text-xs text-muted">{reason}</p>}
      {notes.length ? <div className="space-y-3">
        <h3 className="text-sm font-semibold">Research notes · {notes.length}</h3>
        {notes.map((note) => <section key={note.id} className="space-y-2 rounded-lg border border-divider p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <h4 className="font-semibold wrap-anywhere">{note.finding}</h4>
              <p className="text-xs text-muted">Question: “{note.question}”{note.packageCode ? ` · package ${note.packageCode}` : ""}</p>
            </div>
            <Badge tone={note.reviewedState === "accepted" ? "info" : note.reviewedState === "dismissed"
              ? "neutral" : "warning"}>
              {note.reviewedState === "accepted" ? "Accepted"
                : note.reviewedState === "dismissed" ? "Dismissed" : "New"}
            </Badge>
          </div>
          <ul className="space-y-1 text-xs">
            {[...new Map(note.citations.map((citation) => [citation.url, citation])).values()].map((citation) => <li key={citation.url} className="wrap-anywhere">
              <span className="font-medium">{citation.title}</span>{" · "}
              <a href={citation.url} target="_blank" rel="noreferrer" title={citation.url}
                className="underline [overflow-wrap:normal]">{citationLabel(citation.url)}</a>
              {citation.publishedOrUpdated ? ` · published ${citation.publishedOrUpdated}` : ""}
              <span className="block text-muted">“{citation.quote}”</span>
              {note.mode === "tool" ? <span className="block text-warning">
                Tool mode cannot re-check this quote against the page; open the source before relying on it.</span> : null}
            </li>)}
          </ul>
          <p className="text-xs text-muted">
            {note.mode === "tool" ? "Searched on the web; quotes are the model's, so check the source." : "Read from pasted source text; each quote was found there."} · Public-source signal, not a supplier quote.
            {" · "}Expires {formatDateTime(note.expiresAt)}
          </p>
          {note.reviewedState === null ? <p className="text-xs text-muted">{acceptNoteCopy}</p> : null}
          {note.reviewedState === null && canAct ? <form action={reviewSubmit} className="flex gap-2">
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="noteId" value={note.id} />
            <button name="reviewedState" value="accepted" className="btn btn-secondary" disabled={reviewing}>
              Accept note
            </button>
            <button name="reviewedState" value="dismissed" className="btn btn-ghost" disabled={reviewing}>Dismiss</button>
          </form> : note.reviewedByName ? <p className="text-xs text-muted">
            {note.reviewedState === "accepted" ? "Accepted" : "Dismissed"} by {note.reviewedByName} ·{" "}
            {note.reviewedAt ? formatDateTime(note.reviewedAt) : ""}
          </p> : null}
          {reviewState.message && reviewState.data?.noteId === note.id
            ? <p className={reviewState.ok ? "text-xs text-success" : "text-xs text-warning"} role="status">
              {reviewState.message}
            </p> : null}
        </section>)}
      </div> : <p className="text-xs text-muted">{emptyNotesCopy(state.data?.dropped)}</p>}
    </div>
  </Card>;
}
