const MAX_SPOKEN = 200;

/**
 * What the agent says aloud. The screen shows the full reply; speech is a short version:
 * markdown stripped, long replies cut at a sentence boundary with a pointer to the screen.
 */
export function toSpeech(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= MAX_SPOKEN) return plain;

  const sentences = plain.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [plain];
  let out = "";
  for (const s of sentences) {
    if ((out + s).length > MAX_SPOKEN) break;
    out += s;
  }
  out = out.trim() || plain.slice(0, MAX_SPOKEN).replace(/\s+\S*$/, "");
  return `${out} The full text is on screen.`;
}
