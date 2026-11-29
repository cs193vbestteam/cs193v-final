// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ShareTicket } from "@/components/ShareTicket";

/**
 * "Share", one of the four buttons beside a settled plan (src/components/ShareTicket.tsx): the
 * plan for the person's own calendar lives in its window, with the picture and the message. The
 * calendar file's contents are in calendar.test.ts.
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
async function render(calendar: { fileUrl: string; googleUrl: string | null } | null) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(createElement(ShareTicket, { ticket: TICKET, message: "Dinner is settled", calendar })),
  );
  const dialog = container.querySelector("dialog")!;
  const link = (name: string) => [...dialog.querySelectorAll("a")].find((a) => a.textContent!.startsWith(name));
  return { dialog, button: container.querySelector("button")!, link };
}

describe("Share", () => {
  it("is one button, called Share, that opens the window for sharing the plan", async () => {
    const { dialog, button } = await render({ fileUrl: "/e/123456/calendar.ics", googleUrl: GOOGLE });
    expect(button.textContent).toBe("Share");
    expect(dialog.getAttribute("aria-label")).toBe("Share the plan");
    expect([...dialog.querySelectorAll("button")].map((b) => b.textContent)).toEqual(
      expect.arrayContaining(["Copy picture", "Download", "Copy message"]),
    );
  });

  it("has the plan for your calendar in the same window: the file for Apple, Google's own form", async () => {
    const { dialog, link } = await render({ fileUrl: "/e/123456/calendar.ics", googleUrl: GOOGLE });
    expect(dialog.querySelector('[data-testid="share-calendar"]')!.textContent).toContain("Add to your calendar");
    const apple = link("Apple Calendar")!;
    expect(apple.getAttribute("href")).toBe("/e/123456/calendar.ics");
    expect(apple.hasAttribute("download")).toBe(true);
    const google = link("Google Calendar")!;
    expect(google.getAttribute("href")).toBe(GOOGLE);
    expect(google.getAttribute("target")).toBe("_blank");
    expect(google.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("offers only the file when there is no Google link, and nothing for a plan with no date", async () => {
    const fileOnly = await render({ fileUrl: "/e/123456/calendar.ics", googleUrl: null });
    expect(fileOnly.link("Apple Calendar")).toBeDefined();
    expect(fileOnly.link("Google Calendar")).toBeUndefined();
    await act(async () => root!.unmount());
    root = undefined;
    const none = await render(null);
    expect(none.dialog.querySelector('[data-testid="share-calendar"]')).toBeNull();
  });
});
