/**
 * Light cleanup of speech-to-text before it reaches the model: drops filler sounds and stuttered repeats.
 * Deliberately conservative: it never removes real words, because "I mean" / "actually" can be meaningful.
 * Mid-sentence self-corrections ("no wait, make that…") are handled by the model, per its instructions.
 */
const FILLER = /\b(?:u+h+m*|u+m+|e+r+m*|e+h+m*|h+m+|m+m+h?m*|ah+)\b[,.]?/gi;

function strip(raw: string): string {
  return raw
    .replace(FILLER, " ")
    // "the the", "send send it" -> single word (case-insensitive), only for repeated whole words
    .replace(/\b(\p{L}+)(\s+\1\b)+/giu, "$1")
    .replace(/\s+([,.!?])/g, "$1")
    .replace(/^[\s,.]+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function cleanTranscript(raw: string): string {
  return strip(raw) || raw.trim(); // never return an empty prompt
}

/** False for silence, filler sounds and stray punctuation: nothing the user actually said. */
export const hasSpeech = (raw: string) => /[\p{L}\p{N}]/u.test(strip(raw));
