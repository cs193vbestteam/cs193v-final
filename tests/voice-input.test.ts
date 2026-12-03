import { describe, expect, it } from "vitest";
import { recognitionClass, voiceError, withSpoken } from "@/components/VoiceButton";
import { securityHeaders } from "../next.config";

describe("speaking a chat message", () => {
  it("adds what was said to the draft, and keeps to the message limit", () => {
    expect(withSpoken("", " dinner after seven ", 100)).toBe("dinner after seven");
    expect(withSpoken("around $30", "no seafood", 100)).toBe("around $30 no seafood");
    expect(withSpoken("kept", "   ", 100)).toBe("kept");
    expect(withSpoken("abc", "defgh", 6)).toBe("abc de");
  });

  it("says what to do when the microphone cannot be used, and nothing when they were only silent", () => {
    expect(voiceError("not-allowed")).toMatch(/blocked for this site/);
    expect(voiceError("audio-capture")).toMatch(/No microphone/);
    expect(voiceError("network")).toMatch(/type instead/);
    expect(voiceError("no-speech")).toBeNull();
    expect(voiceError("aborted")).toBeNull();
  });

  it("finds the browser's recogniser under either name, and none where there is none", () => {
    class Fake {}
    expect(recognitionClass({ SpeechRecognition: Fake })).toBe(Fake);
    expect(recognitionClass({ webkitSpeechRecognition: Fake })).toBe(Fake);
    expect(recognitionClass({})).toBeNull();
    expect(recognitionClass(undefined)).toBeNull();
  });

  it("is allowed the microphone on this site only; camera and location stay off", () => {
    const policy = securityHeaders.find((h) => h.key === "Permissions-Policy")?.value;
    expect(policy).toBe("camera=(), microphone=(self), geolocation=()");
  });
});
