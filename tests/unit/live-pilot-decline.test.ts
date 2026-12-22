import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { prepareGmailInterpretation } from "../../src/server/gc-intake/model-interpretation";
import { answersFor, declineOf } from "../../src/server/live-pilot/register";
import type { InquiryRow, PilotFact } from "../../src/server/live-pilot/work";

function inquiryWith(facts: PilotFact[]) {
  return { id: "one", project_id: "p", package_code: "glazing", contact_id: "one", status: "provider_accepted", attempt_id: null,
    envelope: { to: "a@b.test", from: "pier@x.test", subject: "s", bodyText: "Hello Anita,",
      counterparty: { id: "one", trade: "glazing", company: "Vireo Glazing Systems", address: "a@b.test" } },
    envelope_sha256: "", approved_at: new Date(), provider_thread_id: "t", rfc_message_id: "<m>",
    register: { messageId: "m", correlatedTo: "<m>", proposal: { facts } }, register_sha256: "x", register_reviewed_by: "u",
    register_reviewed_at: new Date(), forecast_baseline: null, forecast_revisions: [], baseline_version: 1,
    created_at: new Date(), expires_at: new Date() } as unknown as InquiryRow;
}

const reply = readFileSync("docs/demo/summit/replies/glazing-decline.txt", "utf8").replaceAll("\r\n", "\n");

const stored = (round: string, name: string) => {
  const answer = JSON.parse(readFileSync(`tests/fixtures/live-model/${round}/replies/${name}.json`, "utf8")) as unknown;
  return prepareGmailInterpretation("reply", reply, name.endsWith(".followup") ? "followup" : undefined)
    .check(answer).facts as unknown as PilotFact[];
};

describe("a firm that declines is shown as having declined, from what the reading stored", () => {
  const none = { lead: null, price: false };

  it("recognises the decline in the readings that kept a condition, with the reason the firm gave", () => {
    const declined = declineOf(stored("round-4a", "glazing-decline.followup"), none);
    expect(declined).not.toBeNull();
    expect(declined!.reason).toMatch(/mock-up requirement and test standard/);
    expect(declined!.reason).not.toMatch(/\.\.\.|\(gap /);
  });

  it("does not take a condition for a refusal: a firm that will commit once something is named has not declined", () => {
    expect(declineOf(stored("round-4b", "glazing-decline"), none)).toBeNull();
    const deferred = (qualification: string): PilotFact[] =>
      [{ field: "lead_weeks", state: "uncertain", evidence: [], qualification }];
    expect(declineOf(deferred("We can only quote once the approved drawings arrive"), none)).toBeNull();
    expect(declineOf(deferred("Supplier will only commit to a lead time after the mock-up requirement is named"), none)).toBeNull();
    expect(declineOf(deferred("Supplier is declining to quote at this stage"), none)).not.toBeNull();
    expect(declineOf(deferred("We cannot quote this package"), none)).not.toBeNull();
    expect(declineOf(deferred("We can not quote this package"), none)).not.toBeNull();
  });

  it("recognises the answer the live reader returned for the same reply", () => {
    const live: PilotFact[] = [
      { field: "certainty", state: "uncertain", evidence: [],
        qualification: "Supplier will not commit to a lead time until mock-up requirement and test standard are named" }];
    expect(declineOf(live, none)).toEqual({ reason: "Supplier will not commit to a lead time until mock-up requirement and test standard are named" });
  });

  it("does not call an answer a decline when it gave a lead time or a price, or states nothing about declining", () => {
    const facts = stored("round-4a", "glazing-decline.followup");
    expect(declineOf(facts, { lead: 30, price: false })).toBeNull();
    expect(declineOf(facts, { lead: null, price: true })).toBeNull();
    expect(declineOf([{ field: "lead_weeks", state: "unknown", evidence: [] }], none)).toBeNull();
    expect(declineOf([{ field: "certainty", state: "uncertain", evidence: [], qualification: "Subject to mill confirmation" }], none)).toBeNull();
  });
});

describe("an answer with no figure and no refusal still carries the firm's own reason", () => {
  it("shows the stored condition under the firm's name, from any fact that kept one", () => {
    const answers = answersFor("glazing", "Glazing", [inquiryWith(stored("round-4b", "glazing-decline"))], new Map());
    const offer = answers.offers[0]!;
    expect(offer.declined).toBeNull();
    expect(offer.leadWeeks).toBeNull();
    expect(offer.condition).toMatch(/commit to a lead time after the mock-up requirement and test standard are named/);
    expect(offer.condition).not.toMatch(/\.\.\./);
  });

  it("does not invent a reason for an answer that gave a figure or kept none", () => {
    const plain = answersFor("glazing", "Glazing", [inquiryWith([{ field: "lead_weeks", state: "unknown", evidence: [] }])], new Map());
    expect(plain.offers[0]!.condition).toBeNull();
  });
});
