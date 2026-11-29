import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReturnLink } from "@/components/ReturnLink";

describe("the Return button", () => {
  it("is a link that says where it goes", () => {
    const html = renderToStaticMarkup(createElement(ReturnLink, { label: "Return to the home page" }));
    expect(html).toContain('href="/"');
    expect(html).toContain('aria-label="Return to the home page"');
    expect(html).toContain("Return");
  });

  it("goes where it is told to", () => {
    const html = renderToStaticMarkup(createElement(ReturnLink, { href: "/#plans", label: "Return to your plans" }));
    expect(html).toContain('href="/#plans"');
  });

  // Every page a person goes into has one: the plan (and its invitation), the account, the privacy
  // page, and the three ways in.
  it.each([
    "src/app/e/[code]/page.tsx",
    "src/app/account/page.tsx",
    "src/app/privacy/page.tsx",
    "src/components/AuthForm.tsx",
    "src/components/GuestForm.tsx",
  ])("is on %s", (file) => {
    expect(readFileSync(file, "utf8")).toContain("<ReturnLink");
  });
});
