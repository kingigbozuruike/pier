"use client";

import { useActionState, useState } from "react";
import { reviewRecommendationAction, type ComparisonRoute } from "@/app/projects/[projectId]/packages/[packageId]/comparison/actions";
import { keepInputs } from "@/components/quote/forms";
import { INITIAL_ACTION_STATE } from "@/server/action-state";

export interface Choice {
  rfqId: string;
  supplierName: string;
  /** What the choice will be recorded as. */
  kind: "selected" | "override";
  detail: string;
}

export function RecommendationForm({ route, inputVersion, choices, hasPackagePlan }: { route: ComparisonRoute; inputVersion: string; choices: Choice[]; hasPackagePlan: boolean }) {
  const [state, action, pending] = useActionState(reviewRecommendationAction.bind(null, route), INITIAL_ACTION_STATE);
  const [choice, setChoice] = useState("");
  const [rationale, setRationale] = useState("");
  const errors = state.fieldErrors ?? {};
  const picked = choices.find((c) => c.rfqId === choice);
  const choiceError = errors.decision ?? errors.rfqId;
  return (
    <form onSubmit={keepInputs(action)} className="space-y-4 px-5 py-4" noValidate>
      <input type="hidden" name="inputVersion" value={inputVersion} />
      <input type="hidden" name="decision" value={choice === "" ? "" : picked ? "choose" : "insufficient_evidence"} />
      <input type="hidden" name="rfqId" value={picked?.rfqId ?? ""} />
      <fieldset aria-describedby={choiceError ? "choice-error" : undefined}>
        <legend className="label">Your decision</legend>
        <div className="mt-1 space-y-2">
          {choices.map((c) => (
            <label key={c.rfqId} className="flex items-start gap-2 text-sm text-slate-800">
              <input type="radio" name="choice" value={c.rfqId} checked={choice === c.rfqId} onChange={() => setChoice(c.rfqId)} className="mt-0.5 size-4 border-slate-300" />
              <span>
                <span className="font-medium">{hasPackagePlan ? "Choose" : "Recommend"} {c.supplierName}</span>
                <span className="block text-xs text-slate-600">
                  {c.detail}
                  {c.kind === "override" ? " Recorded as an override." : ""}
                </span>
              </span>
            </label>
          ))}
          <label className="flex items-start gap-2 text-sm text-slate-800">
            <input type="radio" name="choice" value="none" checked={choice === "none"} onChange={() => setChoice("none")} className="mt-0.5 size-4 border-slate-300" />
            <span>
              <span className="font-medium">Not enough evidence to recommend anyone</span>
              <span className="block text-xs text-slate-600">Records that no supplier is recommended on what has been reviewed so far.</span>
            </span>
          </label>
        </div>
        {choiceError ? (
          <p id="choice-error" className="mt-1 text-xs font-medium text-red-700">
            {choiceError}
          </p>
        ) : null}
      </fieldset>
      <div>
        <label htmlFor="rationale" className="label">
          {picked?.kind === "override" ? "Why you are overriding the comparison" : "Reasons"}
        </label>
        <textarea
          id="rationale"
          name="rationale"
          rows={3}
          maxLength={4000}
          value={rationale}
          onChange={(e) => setRationale(e.target.value)}
          className={`input ${errors.rationale ? "input-invalid" : ""}`}
          aria-invalid={errors.rationale ? true : undefined}
          aria-describedby={errors.rationale ? "rationale-error" : undefined}
        />
        {errors.rationale ? (
          <p id="rationale-error" className="mt-1 text-xs font-medium text-red-700">
            {errors.rationale}
          </p>
        ) : null}
      </div>
      <p className="text-sm text-slate-600">
        This saves an internal record with a locked copy of the comparison above. It does not award the work, place an order, or tell any supplier anything.
      </p>
      <div className="flex items-center gap-3">
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? "Saving…" : "Record decision"}
        </button>
        {state.message && Object.keys(errors).length === 0 ? (
          <p role="alert" className="text-sm font-medium text-red-700">
            {state.message}
          </p>
        ) : null}
      </div>
    </form>
  );
}
