"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Speak instead of typing. The browser's own speech recognition turns the words into text, which
 * is put in the message box for the person to read and send themselves: nothing is sent to the
 * assistant until they press send, and Settle never receives the sound.
 *
 * Who hears the sound is the browser's maker (Google in Chrome, Apple in Safari), which is said
 * on the button and on the privacy page. A browser without speech recognition shows no button.
 */

type Result = { isFinal: boolean; 0: { transcript: string } };
type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<Result> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};
type RecognitionClass = new () => Recognition;

export const recognitionClass = (w: unknown): RecognitionClass | null => {
  const win = w as { SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass } | undefined;
  return win?.SpeechRecognition ?? win?.webkitSpeechRecognition ?? null;
};

/** What the person is told when listening could not start or stopped early. Silence is not an error. */
export function voiceError(code: string): string | null {
  if (code === "not-allowed" || code === "service-not-allowed")
    return "The microphone is blocked for this site. Allow it in your browser's settings, or type instead.";
  if (code === "audio-capture") return "No microphone was found. You can type instead.";
  if (code === "network") return "Speech could not be turned into text just now. You can type instead.";
  return null; // "no-speech", "aborted": they said nothing or stopped it themselves
}

/** The draft with what was just said added to it, kept within the message limit. */
export function withSpoken(draft: string, spoken: string, max: number): string {
  const said = spoken.trim();
  if (!said) return draft;
  const base = draft.trim();
  return (base ? `${base} ${said}` : said).slice(0, max);
}

export function VoiceButton({
  disabled,
  onText,
  onError,
}: {
  disabled: boolean;
  /** Called as words arrive: `final` text is settled, `interim` is the browser's guess so far. */
  onText: (final: string, interim: string) => void;
  onError: (message: string | null) => void;
}) {
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const recognition = useRef<Recognition | null>(null);

  // Decided after the page is shown, so the server and the browser render the same thing first.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- only the browser knows
    setSupported(recognitionClass(window) !== null);
    return () => recognition.current?.abort();
  }, []);

  if (!supported) return null;

  function toggle() {
    if (listening) {
      recognition.current?.stop();
      return;
    }
    const Speech = recognitionClass(window);
    if (!Speech) return;
    const r = new Speech();
    r.lang = navigator.language || "en-US";
    r.interimResults = true;
    r.continuous = false; // one utterance: it stops by itself when they pause
    r.onresult = (e) => {
      let final = "";
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const text = e.results[i][0].transcript;
        if (e.results[i].isFinal) final += text;
        else interim += text;
      }
      onText(final, interim);
    };
    r.onerror = (e) => onError(voiceError(e.error));
    r.onend = () => {
      setListening(false);
      onText("", "");
      recognition.current = null;
    };
    recognition.current = r;
    onError(null);
    try {
      r.start();
      setListening(true);
    } catch {
      recognition.current = null;
    }
  }

  return (
    <button
      type="button"
      className="prompt-mic"
      onClick={toggle}
      disabled={disabled}
      aria-pressed={listening}
      data-listening={listening || undefined}
      title="Speak your answer. Your browser turns it into text (Google in Chrome, Apple in Safari); you read it before sending."
    >
      <span className="sr-only">{listening ? "Stop listening" : "Speak your answer"}</span>
      <svg aria-hidden viewBox="0 0 16 16" width="16" height="16" fill="none">
        <rect x="5.75" y="1.75" width="4.5" height="8" rx="2.25" stroke="currentColor" strokeWidth="1.5" />
        <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.25" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </button>
  );
}
