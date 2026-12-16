import { micDelay, shouldDropAsEcho } from "./echoGuard";
import { useCallback, useEffect, useRef, useState } from "react";

// Web Speech API (Chrome/Edge/Android Chrome). The mic needs HTTPS or localhost.
type Rec = {
  lang: string; interimResults: boolean; continuous: boolean;
  onresult: ((e: any) => void) | null; onerror: ((e: any) => void) | null; onend: (() => void) | null;
  start(): void; stop(): void;
};

const MAX_SILENT_RESTARTS = 3; // ~3 quiet cycles in a row (about 15-20 s) and we finish on our own

/**
 * Push-to-talk that survives pauses. The browser ends a recognition after a short silence, which cut
 * long emails off. Here a session lasts until the user taps stop (or stays silent for a while):
 * each browser recognition is restarted and the finished pieces are joined.
 * `onPartial` gets the live text so far; `onFinal` gets the whole thing once, when listening stops.
 */
export function useSpeech(onFinal: (text: string) => void, onPartial?: (text: string) => void) {
  const [listening, setListening] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [speaking, setSpeaking] = useState(false);
  const rec = useRef<Rec | null>(null);
  const wanted = useRef(false);
  const done = useRef("");
  const silent = useRef(0);
  const lastSpoken = useRef("");
  const speechEndedAt = useRef<number | null>(null);
  const final = useRef(onFinal);
  const partial = useRef(onPartial);
  final.current = onFinal;
  partial.current = onPartial;

  const SR = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
  const supported = Boolean(SR);

  // Echo guard, both directions: never speak while the mic is open (it would hear itself), and starting
  // the mic silences any speech first. The full reply is always on screen, so a skipped utterance loses nothing.
  const speak = useCallback((text: string) => {
    if (!text || !("speechSynthesis" in window)) return;
    if (wanted.current) return;
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    lastSpoken.current = text;
    u.onstart = () => setSpeaking(true);
    u.onend = () => { speechEndedAt.current = Date.now(); setSpeaking(false); };
    u.onerror = () => { speechEndedAt.current = Date.now(); setSpeaking(false); };
    speechSynthesis.speak(u);
  }, []);

  const stopSpeaking = useCallback(() => {
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    speechEndedAt.current = Date.now();
    setSpeaking(false);
  }, []);

  const finish = useCallback(() => {
    wanted.current = false;
    rec.current = null;
    setListening(false);
    const text = done.current.trim();
    done.current = "";
    if (text && shouldDropAsEcho(text, lastSpoken.current, speechEndedAt.current, Date.now())) {
      setNotice("That sounded like my own voice, so I ignored it. Tap 🎤 and speak once I've finished.");
    } else if (text) final.current(text);
    else setNotice("I didn't catch anything. Tap 🎤 and try again, a little closer to the mic.");
  }, []);

  const begin = useCallback(() => {
    const r: Rec = new SR();
    r.lang = "en-IN";
    r.interimResults = true;
    r.continuous = false; // restarting is more reliable than continuous mode, which repeats text on Android
    let heardSomething = false;

    r.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        const t: string = res[0].transcript;
        heardSomething = true;
        if (res.isFinal) done.current = `${done.current} ${t}`.trim();
        else interim += t;
      }
      partial.current?.(`${done.current} ${interim}`.trim());
    };
    r.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return; // normal: onend decides what to do
      setError(
        e.error === "not-allowed" || e.error === "service-not-allowed"
          ? "Microphone blocked. Allow it in the browser's site settings (needs HTTPS or localhost)."
          : e.error === "audio-capture"
            ? "No microphone found. Check that one is connected and not used by another app."
            : e.error === "network"
              ? "Speech recognition couldn't reach its service. Check your connection, or type instead."
              : `Mic error: ${e.error}`
      );
      wanted.current = false;
    };
    r.onend = () => {
      silent.current = heardSomething ? 0 : silent.current + 1;
      if (wanted.current && silent.current < MAX_SILENT_RESTARTS) {
        setTimeout(() => { if (wanted.current) begin(); }, 100);
      } else {
        finish();
      }
    };
    rec.current = r;
    r.start();
  }, [SR, finish]);

  const toggle = useCallback(() => {
    if (!SR) return;
    if (wanted.current) { // user tapped stop: end this recognition; onend then delivers the text
      wanted.current = false;
      if (rec.current) rec.current.stop();
      else finish(); // stopped before the mic had actually opened (waiting for speech to die away)
      return;
    }
    done.current = "";
    silent.current = 0;
    wanted.current = true; // set first: from here on speak() stays quiet
    setError("");
    setNotice("");
    setListening(true);
    // Barge-in: tapping the mic while the agent talks cuts it off. Either way, wait out the speaker's tail
    // before the mic opens, or the end of the reply is transcribed as the user's words.
    const wasSpeaking = "speechSynthesis" in window && speechSynthesis.speaking;
    if (wasSpeaking) { speechSynthesis.cancel(); speechEndedAt.current = Date.now(); setSpeaking(false); }
    const delay = micDelay(speechEndedAt.current, Date.now(), wasSpeaking);
    if (delay > 0) { setTimeout(() => { if (wanted.current) begin(); }, delay); return; }
    begin();
  }, [SR, begin, finish]);

  useEffect(() => () => { wanted.current = false; rec.current?.stop(); }, []);
  return { supported, listening, speaking, error, notice, toggle, speak, stopSpeaking };
}
