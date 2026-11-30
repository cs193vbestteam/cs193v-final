"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { VoiceButton, withSpoken } from "./VoiceButton";
import { sendMessageAction, setReadyAction } from "@/app/actions";
import { MAX_MESSAGE_CHARS, MESSAGE_HINT_FROM } from "@/lib/chat-limits";
import type { MissingField } from "@/lib/constraints";
import type { ChatTurn } from "@/lib/extract";
import type { AnswerStep } from "@/lib/member-state";
import { RECALL_YES, recallOffer } from "@/lib/recall-offer";
import { AnswerDial } from "./AnswerDial";
import { useLiquidGlass } from "./LiquidGlass";

type Props = {
  eventId: string;
  inviteCode: string;
  /** The person's name, for the greeting before they have said anything. */
  name?: string;
  initialMessages: ChatTurn[];
  initialSummary: string[];
  initialMissing: MissingField[];
  /** The questions and which are answered, for the progress bar. Left out, no bar is drawn. */
  initialProgress?: AnswerStep[];
  ready: boolean;
  /** Everyone else is done and there is no plan yet: finishing here starts the negotiation. */
  lastOne?: boolean;
  /**
   * For someone who is done: what happens now, and where to go for it (#153). A tester pressed
   * "I'm done" and could not tell whether they were finished or what the group was waiting for.
   */
  next?: { text: string; href?: string; link?: string } | null;
};

const MISSING_LABEL: Record<MissingField, string> = {
  time: "when",
  budget: "budget",
  distance: "distance",
  diet: "what you can't eat",
};

type ChatSnapshot = {
  eventId: string;
  messages: ChatTurn[];
  summary: string[];
  missing: MissingField[];
  progress: AnswerStep[];
};

const NO_PROGRESS: AnswerStep[] = [];

/** Ready-made answers for each question. A tap adds one to the message box. */
const QUICK: Record<AnswerStep["topic"], string[]> = {
  time: ["Dinner after 7", "Lunch", "Any time works"],
  budget: ["Around $30", "Up to $50", "No budget limit"],
  travel: ["15 minutes at most", "30 minutes at most", "Any distance"],
  diet: ["Nothing I can't eat", "Vegetarian", "No spicy food"],
  cuisine: ["Thai", "Japanese", "No preference on food"],
};

export function PrivateChat({
  eventId,
  inviteCode,
  name,
  initialMessages,
  initialSummary,
  initialMissing,
  initialProgress = NO_PROGRESS,
  ready,
  lastOne = false,
  next = null,
}: Props) {
  const [finding, setFinding] = useState(false);
  const [localReply, setLocalReply] = useState<ChatSnapshot | null>(null);
  const [submission, setSubmission] = useState<ChatSnapshot | null>(null);
  const [text, setText] = useState("");
  // They pressed "Something changed" under what is remembered: the message box asks what.
  const [changing, setChanging] = useState(false);
  /** A question the person chose to answer out of turn. Cleared when they send. */
  const [picked, setPicked] = useState<AnswerStep["topic"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** What the browser thinks it is hearing, shown in the empty box until the words are settled. */
  const [hearing, setHearing] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const bottom = useRef<HTMLDivElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const chat = useRef<HTMLElement>(null);
  /** Messages the page loaded with. Only replies that arrive after that write themselves in. */
  const [loadedWith] = useState(initialMessages.length);
  /** Whether there is conversation hidden above or below, for the faded edges and the way back down. */
  const [hidden, setHidden] = useState({ above: false, below: false });

  function measure() {
    const el = log.current;
    if (!el) return;
    const above = el.scrollTop > 8;
    const below = el.scrollHeight - el.clientHeight - el.scrollTop > 48;
    setHidden((was) => (was.above === above && was.below === below ? was : { above, below }));
  }
  /**
   * To the very end of the conversation. The log itself is scrolled, so the page does not move
   * with it and the last message clears the message box whatever sits under the conversation.
   * "Nearest" on the end marker could stop short of that, and "Latest" then did nothing.
   */
  function toEnd() {
    const el = log.current;
    if (el && typeof el.scrollTo === "function") el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    else bottom.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  const input = useRef<HTMLInputElement>(null);

  const serverSnapshot: ChatSnapshot = {
    eventId,
    messages: initialMessages,
    summary: initialSummary,
    missing: initialMissing,
    progress: initialProgress,
  };
  // Chats are append-only. Keep a completed send until server props catch up,
  // then render refreshed props directly instead of copying them into state.
  const latest =
    localReply?.eventId === eventId && localReply.messages.length > initialMessages.length
      ? localReply
      : serverSnapshot;
  // A refresh during a send must not erase its optimistic message or draft.
  const { messages, summary, missing, progress } = submission?.eventId === eventId ? submission : latest;
  const firstUser = messages.findIndex((m) => m.role === "user");

  // The assistant has asked them to click "I'm done": draw the eye to it until they do.
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant")?.content ?? "";
  const askedToFinish = !ready && missing.length === 0 && /\bI['’]m done\b/i.test(lastAssistant);

  // Before the person has said anything, the chat opens on a greeting instead of a lone bubble.
  // The whole chat is the greeting then: the orb, their name, two short lines and the message box.
  // The progress and the way to finish appear with the first message. Who processes the chat is
  // named on the line under the message box, before anyone types.
  const welcome = !ready && missing.length > 0 && messages.length > 0 && messages.every((m) => m.role === "assistant");
  const opening = welcome;
  // The one part of the assistant's opening message the greeting must not leave out: what it
  // remembers from an earlier plan and asks about (recall.ts). It is sent to the model and a yes
  // records it, so it is shown here, where the person reads it before they answer.
  const remembered = opening ? recallOffer(messages[0]?.content) : null;

  /** The orb leans toward the pointer anywhere over the chat. */
  function lean(e: React.PointerEvent<HTMLElement>) {
    if (e.pointerType !== "mouse") return;
    const r = e.currentTarget.getBoundingClientRect();
    e.currentTarget.style.setProperty("--px", (((e.clientX - r.left) / r.width) * 2 - 1).toFixed(2));
    e.currentTarget.style.setProperty("--py", (((e.clientY - r.top) / r.height) * 2 - 1).toFixed(2));
  }

  const answered = progress.filter((s) => s.done).length;
  // The ready-made answers belong to what the assistant just asked, or to the question the person
  // picked themselves. A reply can ask about two things at once ("a budget, or a travel time?"):
  // then both are shown, two answers each. After an open question ("what are you hoping for?")
  // there is no topic at all, so one answer is offered for each thing still unanswered.
  const pickedStep = progress.find((s) => s.topic === picked);
  const shown = pickedStep ? [pickedStep] : progress.filter((s) => s.asking);
  const quick =
    shown.length === 1
      ? QUICK[shown[0].topic]
      : shown.length > 1
        ? shown.flatMap((s) => QUICK[s.topic].slice(0, 2))
        : progress.filter((s) => !s.done).map((s) => QUICK[s.topic][0]);

  // The glass is cut to each element's size, so it is recut when messages arrive or the greeting goes.
  useLiquidGlass(chat, `${messages.length}:${welcome}:${pending}`);

  function addQuick(answer: string) {
    setText((draft) => (draft.trim() ? `${draft.trim().replace(/[,.]$/, "")}, ${answer.toLowerCase()}` : answer));
    input.current?.focus();
  }

  useEffect(() => {
    // The greeting is read from its top; a conversation is followed at its end.
    if (!messages.some((m) => m.role === "user")) return;
    toEnd();
    // A reply can change what sits under the conversation (the quick answers go, "All set" comes),
    // and that moves the end after the first scroll. A long reply was left half under the message
    // box. So the end is found again once the page has settled.
    const again = [200, 600, 1100].map((ms) =>
      setTimeout(() => {
        toEnd();
        measure();
      }, ms),
    );
    return () => again.forEach(clearTimeout);
    // Also when they press "I'm done": their answers are listed at the end of the conversation.
  }, [messages, ready]);

  function send(e: React.FormEvent) {
    e.preventDefault();
    deliver(text, true);
  }

  /** Sends a message: what is in the box, or a one-tap answer, which leaves a draft in the box alone. */
  function deliver(said: string, fromBox: boolean) {
    const msg = said.trim();
    if (!msg || pending) return;
    if (fromBox) setText("");
    setPicked(null);
    setError(null);
    setSubmission({ eventId, messages: [...messages, { role: "user", content: msg }], summary, missing, progress });
    startTransition(async () => {
      try {
        const res = await sendMessageAction(eventId, inviteCode, msg);
        if ("messages" in res) {
          setLocalReply({
            eventId,
            messages: res.messages,
            summary: res.summary,
            missing: res.missing,
            progress: res.progress,
          });
        } else {
          setError(res.error);
          setText((draft) => draft || msg);
        }
      } catch {
        setError("Couldn't send your message. Please try again.");
        setText((draft) => draft || msg);
      } finally {
        setSubmission(null);
      }
    });
  }

  function toggleReady() {
    setError(null);
    setFinding(!ready && lastOne);
    startTransition(async () => {
      try {
        const res = await setReadyAction(eventId, inviteCode, !ready);
        // A notice means being done was saved but the automatic run failed: say what to do next.
        if (res.error || res.notice) setError(res.error ?? res.notice ?? null);
        // "Change my answers" leads straight back to the conversation.
        else if (ready) input.current?.focus();
      } catch {
        setError("Couldn't save that. Please try again.");
      } finally {
        setFinding(false);
      }
    });
  }

  return (
    <section
      ref={chat}
      onPointerMove={lean}
      // Once the person is done the chat steps back: on a narrow screen it no longer fills the
      // window, so the group and the plan under it are in reach.
      className={`chat card flex ${ready ? "h-[min(30rem,calc(100dvh-5.75rem))]" : "h-[calc(100dvh-5.75rem)]"} max-h-[64rem] min-h-[24rem] scroll-mt-[5.25rem] flex-col !p-0 lg:absolute lg:inset-0 lg:h-auto lg:max-h-none`}
    >
      <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
        <h2 className="font-serif text-xl">Your private assistant</h2>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={log}
          onScroll={measure}
          data-above={hidden.above || undefined}
          data-below={hidden.below || undefined}
          className="chat-log scroll-quiet min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4"
          role="log"
          aria-label="Conversation with your assistant"
          aria-live="polite"
          tabIndex={0}
        >
          {opening ? (
            <div className="chat-welcome">
              <Orb size="clamp(4.5rem, 14vw, 6rem)" busy={pending} />
              <p className="chat-hello">{name ? `Hello, ${name}` : "Hello"}</p>
              <p className="chat-ask">I can help with your plan today.</p>
              {remembered && <p className="chat-recall">{remembered}</p>}
              {remembered && (
                // The two answers the question asks for, without typing. A yes is sent as it is;
                // a change has to be said in words, so that one only moves to the message box.
                <div className="recall-answers" role="group" aria-label="Is what I remember still right?">
                  <button
                    type="button"
                    className="quick-chip"
                    disabled={pending}
                    onClick={() => deliver(RECALL_YES, false)}
                  >
                    Yes, still right
                  </button>
                  <button
                    type="button"
                    className="quick-chip"
                    disabled={pending}
                    onClick={() => {
                      setChanging(true);
                      input.current?.focus();
                    }}
                  >
                    Something changed
                  </button>
                </div>
              )}
            </div>
          ) : (
            messages.map((m, i) =>
              // What the assistant said before the person spoke is the greeting screen's job; once
              // they have written, the conversation starts with their own first message.
              i < firstUser ? null : (
                <div
                  key={i}
                  className={`bubble-in flex items-end gap-2.5 ${m.role === "user" ? "justify-end" : "justify-start"}`}
                >
                  {/* The assistant's mark, on the first of its messages in a row. */}
                  {m.role === "assistant" && (
                    <span
                      aria-hidden
                      className="chat-mark"
                      data-quiet={messages[i - 1]?.role === "assistant" || undefined}
                    >
                      <LockIcon />
                    </span>
                  )}
                  <p
                    className={`whitespace-pre-wrap text-[0.9375rem] leading-relaxed ${
                      m.role === "user"
                        ? "bubble-mine liquid max-w-[80%] rounded-[1.25rem] rounded-br-md px-4 py-2.5"
                        : "bubble-theirs liquid max-w-[85%] rounded-[1.25rem] rounded-bl-md px-4 py-2.5 text-ink"
                    }`}
                  >
                    {m.role === "assistant" && i >= loadedWith ? <Written text={m.content} /> : m.content}
                  </p>
                </div>
              ),
            )
          )}
          {pending && (
            <p className={`flex items-center gap-2.5 text-xs text-ink-3 ${opening ? "justify-center" : "pl-9"}`}>
              {finding ? (
                <span aria-hidden className="lattice">
                  {Array.from({ length: 9 }, (_, k) => (
                    <i key={k} style={{ "--i": (k % 3) + Math.floor(k / 3) } as React.CSSProperties} />
                  ))}
                </span>
              ) : (
                <svg aria-hidden className="thought-line" viewBox="0 0 44 12" width="44" height="12">
                  <path d="M1 6 Q 6.25 0 11.5 6 T 22 6 T 32.5 6 T 43 6" pathLength={1} />
                </svg>
              )}
              <span className="shiny">
                {finding ? "Everyone's done. Settling the plan…" : "Assistant is thinking…"}
              </span>
            </p>
          )}
          {/* What the assistant has, shown once the person has pressed "I'm done": the moment to check
              it. "Change my answers" under the chat is the way back. */}
          {ready && summary.length > 0 && (
            <section className="chat-recap bubble-in" aria-labelledby="recap-label">
              <h3 id="recap-label" className="eyebrow">
                Your answers
              </h3>
              <ul>
                {summary.map((line) => {
                  const cut = line.indexOf(": ");
                  return (
                    <li key={line}>
                      {cut < 0 ? (
                        line
                      ) : (
                        <>
                          <span>{line.slice(0, cut)}</span>
                          <strong>{line.slice(cut + 2)}</strong>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          <div ref={bottom} className="chat-end" />
        </div>
        {hidden.below && !opening && (
          <button type="button" className="chat-latest" onClick={toEnd}>
            <svg aria-hidden viewBox="0 0 16 16" width="12" height="12" fill="none">
              <path
                d="M8 3v10M3.5 8.5 8 13l4.5-4.5"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            Latest
          </button>
        )}
        {/* The message box floats over the end of the conversation, so messages pass under its glass. */}
        <div className="composer">
          {/* Ready-made answers to what the assistant just asked sit right above the box they fill.
              Nothing is sent until the person presses Send. */}
          {!ready && progress.length > 0 && quick.length > 0 && (
            <div
              // A new set of answers comes in one after another, so the change of question is seen.
              key={quick.join("|")}
              className="quick-row"
              role="group"
              aria-label="Quick answers"
              // Only at the end of the conversation, where the person is about to type. Scrolled
              // back to read, they would lie over the messages, so they step away until then.
              data-away={hidden.below || undefined}
              inert={hidden.below || undefined}
            >
              {quick.map((answer, n) => (
                <button
                  key={answer}
                  type="button"
                  className="quick-chip"
                  style={{ "--i": n } as React.CSSProperties}
                  onClick={() => addQuick(answer)}
                >
                  {answer}
                </button>
              ))}
            </div>
          )}
          <form
            onSubmit={send}
            className="prompt-bar liquid"
            data-liquid="64"
            data-liquid-blur="5"
            data-busy={pending || undefined}
          >
            <input
              ref={input}
              className="prompt-input"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={
                hearing ??
                (changing && remembered
                  ? 'What changed? For example "I eat fish now"'
                  : 'Try: "dinner after 7, around $30, vegetarian"')
              }
              maxLength={MAX_MESSAGE_CHARS}
              aria-label="Message your assistant"
              aria-describedby={text.length >= MESSAGE_HINT_FROM ? "message-room" : undefined}
              autoComplete="off"
            />
            <VoiceButton
              disabled={pending}
              onError={setError}
              onText={(final, interim) => {
                if (final) setText((draft) => withSpoken(draft, final, MAX_MESSAGE_CHARS));
                setHearing(interim ? `${interim}…` : null);
              }}
            />
            <button className="prompt-send" disabled={pending || !text.trim()}>
              <span className="sr-only">Send</span>
              <svg aria-hidden viewBox="0 0 16 16" width="16" height="16" fill="none">
                <path
                  d="M8 13V3M3.5 7.5 8 3l4.5 4.5"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </form>
        </div>
      </div>

      {text.length >= MESSAGE_HINT_FROM && (
        <p id="message-room" className="px-4 pb-2 text-xs text-ink-3">
          {MAX_MESSAGE_CHARS - text.length} characters left. Messages are short on purpose.
        </p>
      )}
      {/* Under the message box: what is still missing, the way to finish, and what happens after. */}
      {!opening && (
        <div className={`border-t px-5 py-2 ${ready ? "border-moss/30 bg-moss-soft" : "border-line"}`}>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            {ready ? (
              <p role="status" className="min-w-0 flex-1 basis-64 text-sm text-ink-2">
                <svg aria-hidden className="status-mark" viewBox="0 0 20 20" width="20" height="20">
                  <circle cx="10" cy="10" r="8.5" pathLength={1} />
                  <path d="M6 10.4 8.8 13 14 7.4" pathLength={1} />
                </svg>{" "}
                <strong className="font-medium text-moss">Your part is done.</strong>
                {next && (
                  <>
                    {" "}
                    {next.text}
                    {next.href && next.link && (
                      <>
                        {" "}
                        <a href={next.href} className="link">
                          {next.link}
                        </a>
                      </>
                    )}
                  </>
                )}
              </p>
            ) : (
              <span
                className={`font-mono text-[0.75rem] uppercase tracking-wider ${missing.length ? "text-ink-3" : "text-moss"}`}
              >
                {missing.length
                  ? `Still needs: ${missing.map((m) => MISSING_LABEL[m]).join(", ")}`
                  : answered < progress.length
                    ? "All set ✓ I'm fine with anything else"
                    : "All set ✓"}
              </span>
            )}
            <button
              type="button"
              onClick={toggleReady}
              disabled={pending || (!ready && missing.length > 0)}
              className={ready ? "btn-ghost btn-sm" : `btn btn-sm${askedToFinish ? " btn-attention" : ""}`}
              data-attention={askedToFinish || undefined}
            >
              {finding ? "Settling the plan…" : ready ? "Change my answers" : "I'm done"}
            </button>
          </div>
        </div>
      )}

      {/* Then how far through the questions they are, and which one the assistant is on. */}
      {!ready && !opening && progress.length > 0 && (
        <div className="chat-progress border-t border-line px-5 py-2">
          <div className="flex items-center gap-3">
            <AnswerDial progress={progress} />
            <div className="min-w-0 flex-1">
              <p className="font-mono text-[0.75rem] uppercase tracking-wider text-ink-3">
                <span id="answers-label" className="sr-only">
                  Your answers
                </span>
                {answered} of {progress.length} answered
              </p>
              <ol aria-labelledby="answers-label" className="mt-1 flex flex-wrap gap-1.5">
                {progress.map((s) => (
                  <li key={s.topic}>
                    <button
                      type="button"
                      className="answer-chip"
                      data-done={s.done || undefined}
                      data-asking={s.asking || undefined}
                      aria-pressed={shown.includes(s)}
                      onClick={() => setPicked(picked === s.topic ? null : s.topic)}
                    >
                      {s.done && (
                        <span aria-hidden className="answer-chip-check">
                          ✓{" "}
                        </span>
                      )}
                      {s.label}
                      <span className="sr-only">
                        {s.asking
                          ? ": the assistant is asking this now"
                          : s.done
                            ? ": answered"
                            : s.required
                              ? ": needed before you can finish"
                              : ": optional, not answered"}
                      </span>
                    </button>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="border-t border-line px-5 py-2 text-sm text-seal-ink">
          {error}
        </p>
      )}
      {/* Who processes the chat, at the very bottom of the card: a quiet title that opens. It is on the page
          before anything is typed. The words are AI-CONSENT.md's: what leaves, who gets it,
          and for how long. */}
      <div className="chat-foot">
        <details className="notice">
          <summary>
            <LockIcon />
            Processed by Anthropic&apos;s Claude. Where your messages go
          </summary>
          <p className="mt-1.5 text-xs leading-relaxed text-ink-3">
            Your messages and meal preferences are sent to Anthropic&apos;s Claude. Anthropic does not use API chats for
            training by default. Its standard retention policy is up to 30 days, with longer retention for flagged
            content or legal requirements. Your group sees the plan, not your chat. If you answer about rides, the plan
            shows your name with your ride.{" "}
            <a className="link link-small" href="/privacy" target="_blank" rel="noopener">
              How your data is used<span className="sr-only"> (opens in a new tab)</span>
            </a>
          </p>
        </details>
      </div>
    </section>
  );
}

/**
 * A reply that has just arrived, written in a word at a time. All of the words are in the page
 * from the start (a screen reader hears the reply once, whole); only their ink comes in.
 */
function Written({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\s+)/).map((part, k) =>
        part.trim() ? (
          <span key={k} className="word-in" style={{ "--w": Math.min(k / 2, 70) } as React.CSSProperties}>
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

/**
 * The assistant, as a ball of dark glass with ribbons of light inside. It is the first thing seen in a chat nobody has
 * written in yet: it wakes once, turns while the first reply is on its way, and its highlight follows the pointer. Decoration only.
 */
function Orb({ size, busy = false }: { size: string; busy?: boolean }) {
  return (
    <span
      aria-hidden
      className="orb"
      data-busy={busy || undefined}
      data-wake
      style={{ "--s": size } as React.CSSProperties}
    >
      <b />
      <b />
      <b />
      <i />
    </span>
  );
}

function LockIcon() {
  return (
    <svg aria-hidden width="11" height="11" viewBox="0 0 16 16" fill="none">
      <rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
