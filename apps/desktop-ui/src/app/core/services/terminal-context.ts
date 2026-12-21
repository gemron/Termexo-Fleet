// Offer single-key controls only for the explicit Codex command prompt we can
// display in full. Other CLIs and multi-line prompts keep their original text.
export function codexApprovalCommand(output: string): string | null {
  const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const start = lines.lastIndexOf('Would you like to run the following command?');
  if (start < 0) return null;
  const prompt = lines.slice(start + 1);
  if (prompt[0] === 'Environment: local') {
    prompt.shift();
    // Codex prints a single reason line for explicit permission requests.
    // Keep it visible in the terminal and verify the same full snapshot on send.
    if (/^Reason: \S/.test(prompt[0] ?? '')) prompt.shift();
  }
  if (prompt.length !== 5
    || !prompt[0].startsWith('$ ')
    || /[\u202a-\u202e\u2066-\u2069]/u.test(prompt[0])
    || prompt[1] !== '› 1. Yes, proceed (y)'
    || !/^2\. Yes, and don't ask again .+ \(p\)$/.test(prompt[2])
    || prompt[3] !== '3. No, and tell Codex what to do differently (esc)'
    || prompt[4] !== 'Press enter to confirm or esc to cancel') return null;
  return prompt[0].slice(2).trim() || null;
}

/** Match literal text only. The offsets refer to the original string, even for
 * Unicode case folds that would change the length of a lowercased copy. */
export function terminalMatchOffsets(text: string, query: string): number[] {
  if (!query || !text) return [];
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return Array.from(text.matchAll(new RegExp(literal, 'giu')), match => match.index);
}
