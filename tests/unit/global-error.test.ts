import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import GlobalError from "../../src/app/global-error";

it("renders a standalone Pier fallback with a retry action and no internal error details", () => {
  const error = Object.assign(new Error("internal database details"), { digest: "internal-digest" });
  const html = renderToStaticMarkup(createElement(GlobalError, { error, retry: () => {} }));

  expect(html).toContain('<html lang="en">');
  expect(html).toContain("<title>Page unavailable · Pier</title>");
  expect(html).toContain("We couldn’t load this page");
  expect(html).toContain("Nothing was changed.");
  expect(html).toMatch(/<button type="button"[^>]*>Try again<\/button>/);
  expect(html).not.toContain(error.message);
  expect(html).not.toContain(error.digest);
});
