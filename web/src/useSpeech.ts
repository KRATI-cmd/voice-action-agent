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
  const rec = useRef<Rec | null>(null);
  const wanted = useRef(false);
  const done = useRef("");
  const silent = useRef(0);
  const final = useRef(onFinal);
  const partial = useRef(onPartial);
  final.current = onFinal;
  partial.current = onPartial;

  const SR = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
  const supported = Boolean(SR);

  const speak = useCallback((text: string) => {
    if (!text || !("speechSynthesis" in window)) return;
    speechSynthesis.cancel();
    speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  }, []);

  const finish = useCallback(() => {
    wanted.current = false;
    rec.current = null;
    setListening(false);
    const text = done.current.trim();
    done.current = "";
    if (text) final.current(text);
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
      setError(e.error === "not-allowed" ? "Microphone blocked. Allow it in the browser (needs HTTPS or localhost)." : `Mic error: ${e.error}`);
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
      rec.current?.stop();
      return;
    }
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    done.current = "";
    silent.current = 0;
    wanted.current = true;
    setError("");
    setListening(true);
    begin();
  }, [SR, begin]);

  useEffect(() => () => { wanted.current = false; rec.current?.stop(); }, []);
  return { supported, listening, error, toggle, speak };
}
