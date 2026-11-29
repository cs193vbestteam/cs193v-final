// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { ActionWindow, WindowLink } from "@/components/ActionWindow";
import { ShareTicket } from "@/components/ShareTicket";

/**
 * The first two buttons beside a settled plan: "Share with the group" (src/components/ShareTicket.tsx)
 * and "Add to calendar", a window with the calendars to choose from (the plan page builds it from
 * ActionWindow). The calendar file's contents are in calendar.test.ts.
 */

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  container?.remove();
  root = undefined;
});

const TICKET = {
  title: "Dinner",
  place: "Gott's",
  date: "Sat, Dec 5",
  time: "7:00 PM",
  cost: "~$30/person",
  kind: "burgers",
  url: "https://settle.example/e/123456",
};
const GOOGLE = "https://calendar.google.com/calendar/render?action=TEMPLATE&text=Dinner";

describe("Share with the group", () => {
  it("is the filled button, and opens the window for sharing the plan, which has no calendar in it", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(ShareTicket, { ticket: TICKET, message: "Dinner is settled" })));
    const button = container.querySelector("button")!;
    const dialog = container.querySelector("dialog")!;
    expect(button.textContent).toBe("Share with the group");
    expect(button.className).toBe("btn w-full");
    expect(dialog.getAttribute("aria-label")).toBe("Share the plan");
    expect([...dialog.querySelectorAll("button")].map((b) => b.textContent)).toEqual(
      expect.arrayContaining(["Copy picture", "Download", "Copy message"]),
    );
    expect(dialog.textContent).not.toContain("Calendar");
  });
});

describe("Add to calendar", () => {
  // The components take their contents as children, which createElement's types want in the props.
  const el = createElement as (type: unknown, props: object, ...children: unknown[]) => React.ReactElement;
  const html = renderToStaticMarkup(
    el(
      ActionWindow,
      { label: "Add to calendar", testId: "plan-calendar" },
      el(WindowLink, { key: "a", href: "/e/123456/calendar.ics", primary: true, download: true }, "Apple Calendar"),
      el(WindowLink, { key: "g", href: GOOGLE }, "Google Calendar"),
    ),
  );

  it("is its own button beside the plan", () => {
    expect(/<button[^>]*data-testid="plan-calendar"[^>]*>Add to calendar<\/button>/.test(html)).toBe(true);
  });

  it("gives Apple the calendar file, saved from this page", () => {
    const apple = /<a[^>]*href="\/e\/123456\/calendar\.ics"[^>]*>/.exec(html)![0];
    expect(apple).toContain("download");
    expect(apple).not.toContain("target=");
  });

  it("opens Google's own form in a new tab without handing over this page", () => {
    const google = /<a[^>]*href="https:\/\/calendar\.google\.com[^"]*"[^>]*>/.exec(html)![0];
    expect(google).toContain('target="_blank" rel="noopener noreferrer"');
  });
});
