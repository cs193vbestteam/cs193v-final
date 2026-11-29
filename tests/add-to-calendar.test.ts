// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AddToCalendar } from "@/components/AddToCalendar";

/** The window behind "Add to calendar" (src/components/AddToCalendar.tsx): which calendars it offers, and where each goes. */

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

const GOOGLE = "https://calendar.google.com/calendar/render?action=TEMPLATE&text=Dinner";
async function render(googleUrl: string | null = GOOGLE) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(createElement(AddToCalendar, { fileUrl: "/e/123456/calendar.ics", googleUrl })));
  const dialog = container.querySelector("dialog")!;
  // jsdom has no <dialog> behaviour of its own.
  dialog.showModal = vi.fn(() => dialog.setAttribute("open", ""));
  dialog.close = vi.fn(() => dialog.removeAttribute("open"));
  const link = (name: string) => [...dialog.querySelectorAll("a")].find((a) => a.textContent === name);
  return { dialog, button: container.querySelector("button")!, link };
}

describe("Add to calendar", () => {
  it("is one button that opens a window with the two calendars", async () => {
    const { dialog, button, link } = await render();
    expect(button.textContent).toBe("Add to calendar");
    expect(dialog.hasAttribute("open")).toBe(false);
    await act(async () => button.click());
    expect(dialog.showModal).toHaveBeenCalledOnce();
    expect(dialog.getAttribute("aria-label")).toBe("Add to calendar");
    expect([...dialog.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["Apple Calendar", "Google Calendar"]);
    expect(link("Apple Calendar")).toBeDefined();
  });

  it("sends Apple to the calendar file, as a download", async () => {
    const { link } = await render();
    const apple = link("Apple Calendar")!;
    expect(apple.getAttribute("href")).toBe("/e/123456/calendar.ics");
    expect(apple.hasAttribute("download")).toBe(true);
  });

  it("opens Google's own form in a new tab, without handing it this page", async () => {
    const { link } = await render();
    const google = link("Google Calendar")!;
    expect(google.getAttribute("href")).toBe(GOOGLE);
    expect(google.getAttribute("target")).toBe("_blank");
    expect(google.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("offers only the file when there is no Google link", async () => {
    const { dialog } = await render(null);
    expect([...dialog.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["Apple Calendar"]);
  });

  it("closes once a calendar is chosen, and with Close", async () => {
    const { dialog, button, link } = await render();
    await act(async () => button.click());
    // The link itself is not followed here: jsdom does not navigate.
    link("Google Calendar")!.addEventListener("click", (e) => e.preventDefault());
    await act(async () => link("Google Calendar")!.click());
    expect(dialog.close).toHaveBeenCalledOnce();
    const closeButton = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Close")!;
    await act(async () => closeButton.click());
    expect(dialog.close).toHaveBeenCalledTimes(2);
  });
});
