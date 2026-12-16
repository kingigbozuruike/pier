import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool } from "../../src/server/db/pool";
import { getObjectStore } from "../../src/server/storage/object-store";
import { openSendOutcomeScenario } from "../fixtures/sourcing/send-outcomes";
import { avery } from "../integration/helpers";

test.beforeAll(() => loadLocalEnv());
test.afterAll(() => closePool());

test("failed and uncertain sends are shown as send problems, never as replies", async ({ page }) => {
  const fixture = await openSendOutcomeScenario(avery, getObjectStore());
  try {
    await page.goto(`/sourcing/${fixture.runId}`);
    const status = page.getByRole("region", { name: "Run status", exact: true });
    await expect(status).toContainText("2 approved requests did not reach their supplier");
    await expect(status).toContainText(`${fixture.failedRfq}: the send failed`);
    await expect(status).toContainText(`${fixture.uncertainRfq}: the send outcome is uncertain`);
    await expect(status).toContainText("2 of 4 approved suppliers have replied.");
    await expect(status).toContainText(/Pier does not resend automatically/);
    await expect(status).toContainText("when it has enough comparable evidence, or by the quote deadline");
    await expect(status).not.toContainText(/All 4 approved suppliers have replied|Waiting for supplier replies/);
  } finally { await fixture.close(); }
});
