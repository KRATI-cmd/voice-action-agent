/** How long after the speaker stops before the mic may open: the tail of the audio is still in the room. */
export const TAIL_MS = 350;
/** A transcript this soon after the agent spoke is checked against what it said. */
export const ECHO_WINDOW_MS = 4000;

const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

/**
 * True when `heard` is (most likely) the agent's own voice picked up by the mic rather than the user:
 * nearly all of its words appear, in order, in what was just spoken. Short phrases like "yes" or "cancel"
 * are never treated as echo, or the user's real answers would be thrown away.
 */
export function isEcho(heard: string, spoken: string): boolean {
  const h = words(heard);
  const s = words(spoken);
  if (h.length < 4 || !s.length) return false;
  let from = 0;
  let matched = 0;
  for (const w of h) {
    const at = s.indexOf(w, from);
    if (at >= 0) { matched++; from = at + 1; }
  }
  return matched / h.length >= 0.8;
}

/** Milliseconds to wait before opening the mic, given when speech last ended (null: never / still speaking handled by caller). */
export function micDelay(speechEndedAt: number | null, now: number, speakingNow: boolean): number {
  if (speakingNow) return TAIL_MS;
  if (speechEndedAt == null) return 0;
  return Math.max(0, TAIL_MS - (now - speechEndedAt));
}

/** Should this transcript be dropped as an echo of the agent's last utterance? */
export function shouldDropAsEcho(heard: string, lastSpoken: string, speechEndedAt: number | null, now: number): boolean {
  if (!lastSpoken) return false;
  const recent = speechEndedAt == null || now - speechEndedAt <= ECHO_WINDOW_MS;
  return recent && isEcho(heard, lastSpoken);
}
