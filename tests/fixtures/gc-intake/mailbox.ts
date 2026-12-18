import type { SyntheticMailboxFixture } from "../../../src/server/gc-intake/service";

export function packageSheet(name = "Juniper Civic Annex", jobReference = "GC-1701", deckReference = jobReference) {
  return Buffer.from([
    "package_code,project_name,job_reference,scope,need_by_week,depends_on",
    `steel,${name},${jobReference},Structural steel framing,48,`,
    `metal_deck,${name},${deckReference},,TBD,steel`,
  ].join("\n"));
}

export function gcFixture(id: string, overrides: Partial<SyntheticMailboxFixture> = {}): SyntheticMailboxFixture {
  return {
    source: "synthetic_fixture_v1",
    providerEnvelopeId: `fixture-delivery-${id}`,
    providerThreadId: `fixture-thread-${id}`,
    senderAddress: "planner@example.invalid",
    priorProviderEnvelopeId: null,
    receivedAt: "2027-01-06T15:20:00Z",
    email: {
      providerSourceId: "original-message",
      filename: "project-intake.eml",
      bytes: Buffer.from("From: planner@example.invalid\r\nTo: gc-inbox@example.invalid\r\nSubject: Juniper Civic Annex\r\n\r\nFictional package sheet and drawing for intake review.\r\n"),
    },
    packageSheet: { providerSourceId: "attachment-sheet", filename: "packages.csv", bytes: packageSheet() },
    drawing: { providerSourceId: "attachment-drawing", filename: "steel-drawing.pdf", bytes: Buffer.from([0xff, 0x0, 0x8a]) },
    ...overrides,
  };
}
