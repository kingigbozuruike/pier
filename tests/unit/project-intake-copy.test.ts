import { expect, it } from "vitest";
import { projectIntakeCopy } from "../../src/components/project-intake/copy";

/**
 * The page's own claims are pinned here: a screen where nothing has been read must not say Pier read
 * the documents, and no variant may imply approval, a committed quantity or an authorised inquiry.
 */
it("says Pier read the documents only after a reading exists", () => {
  expect(projectIntakeCopy.readBanner).toMatch(/^Pier read the documents/);
  expect(projectIntakeCopy.unreadBanner).toMatch(/^Nothing has been read yet/);
  expect(projectIntakeCopy.unreadBanner).not.toMatch(/^Pier read/);
  expect(projectIntakeCopy.readBanner).toContain("quotes the line it came from");
  expect(projectIntakeCopy.unreadBanner).toContain("quote the line it came from");
  for (const sentence of [projectIntakeCopy.readBanner, projectIntakeCopy.unreadBanner]) {
    expect(sentence).toContain("nothing here approves a specification, commits a quantity or authorises an inquiry");
  }
});

it("explains a failed reading without claiming anything was kept from it", () => {
  expect(projectIntakeCopy.failedTitle).toBe("The reading did not complete");
  expect(projectIntakeCopy.failedBody).toContain("still unread");
  expect(projectIntakeCopy.failedBody).toContain("Nothing was recorded from that attempt");
  expect(projectIntakeCopy.failedBody).not.toMatch(/Pier read/);
});
