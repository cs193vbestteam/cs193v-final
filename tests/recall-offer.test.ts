// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendMessageAction } from "@/app/actions";
import { PrivateChat } from "@/components/PrivateChat";
import { OPENING_MESSAGE } from "@/lib/extract-rules";
import type { Remembered } from "@/lib/memory";
import { emptyMemberState, type MemberState } from "@/lib/member-state";
import { recallQuestion, recalled } from "@/lib/recall";
import { RECALL_YES, recallOffer } from "@/lib/recall-offer";

/**
 * What is remembered from an earlier plan is offered in the assistant's opening message, sent to
 * the model, and recorded on a yes. The chat opens on a greeting screen that does not show the
 * opening message, so the offer has to be on that screen: nobody can say whether something is
 * still right without reading it.
 */

vi.mock("@/app/actions", () => ({ sendMessageAction: vi.fn(), setReadyAction: vi.fn() }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: () => {} });

const KEPT: Remembered = { version: 1, dietary: ["vegetarian"], travelMode: "bike" };

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  container?.remove();
  root = undefined;
});

async function chatWith(messages: { role: "assistant" | "user"; content: string }[]) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      createElement(PrivateChat, {
        eventId: "event-1",
        inviteCode: "invite-1",
        name: "Eli",
        initialMessages: messages,
        initialSummary: [],
        initialMissing: ["time", "budget", "distance", "diet"],
        ready: false,
      }),
    ),
  );
  return container;
}

describe("the offer of what is remembered", () => {
  it("is found in the opening message exactly as the assistant wrote it", () => {
    const question = recallQuestion(KEPT);
    expect(recallOffer(`${OPENING_MESSAGE} ${question}`)).toBe(question);
    expect(question).toContain("vegetarian");
  });

  it("is nothing for an opening message that offers nothing, or no message", () => {
    expect(recallOffer(OPENING_MESSAGE)).toBeNull();
    expect(recallOffer(undefined)).toBeNull();
  });

  it("is on the greeting screen, before the person has written anything", async () => {
    const question = recallQuestion(KEPT);
    const page = await chatWith([{ role: "assistant", content: `${OPENING_MESSAGE} ${question}` }]);
    expect(page.querySelector(".chat-welcome")).not.toBeNull();
    expect(page.querySelector(".chat-recall")?.textContent).toBe(question);
  });

  it("is not drawn when nothing is remembered", async () => {
    const page = await chatWith([{ role: "assistant", content: OPENING_MESSAGE }]);
    expect(page.querySelector(".chat-welcome")).not.toBeNull();
    expect(page.querySelector(".chat-recall")).toBeNull();
  });

  const answers = (page: HTMLElement) => [...page.querySelectorAll<HTMLButtonElement>(".recall-answers button")];

  it("can be answered with one tap, and the tap is a yes the server records without a model", async () => {
    const offered: MemberState = { ...emptyMemberState(), recall: { memory: KEPT, status: "offered" } };
    const after = recalled(offered, RECALL_YES);
    expect(after.recall?.status).toBe("confirmed");
    expect(after.prefs.dietary).toEqual(["vegetarian"]);

    const send = vi.mocked(sendMessageAction);
    send.mockClear();
    send.mockResolvedValue({ error: "not in this test" });
    const page = await chatWith([{ role: "assistant", content: `${OPENING_MESSAGE} ${recallQuestion(KEPT)}` }]);
    const [yes] = answers(page);
    expect(yes.textContent).toBe("Yes, still right");
    await act(async () => yes.click());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("event-1", "invite-1", RECALL_YES);
  });

  it("asks what changed in the message box, and sends nothing, on the other tap", async () => {
    const send = vi.mocked(sendMessageAction);
    send.mockClear();
    const page = await chatWith([{ role: "assistant", content: `${OPENING_MESSAGE} ${recallQuestion(KEPT)}` }]);
    const box = page.querySelector<HTMLInputElement>(".prompt-input")!;
    expect(box.placeholder).toContain("Try:");
    await act(async () => answers(page)[1].click());
    expect(send).not.toHaveBeenCalled();
    expect(box.placeholder).toContain("What changed?");
    expect(document.activeElement).toBe(box);
  });

  it("offers no one-tap answers when nothing is remembered", async () => {
    const page = await chatWith([{ role: "assistant", content: OPENING_MESSAGE }]);
    expect(answers(page)).toHaveLength(0);
  });
});
