export interface SuggestionCandidate {
  readonly label: string;
  /** What to match the typed text against, if not the label. */
  readonly filterText?: string;
  readonly sortText?: string;
  readonly insertText: string;
  /** The text before the cursor that choosing this would replace. */
  readonly typed: string;
  /** Just a word seen in a file, rather than something a language server vouches for. */
  readonly isPlainWord: boolean;
}

/**
 * Picks the few candidates worth a button, best first. Editors hand over
 * everything they know and leave the matching to their popup, which can
 * scroll; the keyboard only has room for `limit`.
 */
export function pickSuggestions<T extends SuggestionCandidate>(candidates: readonly T[], limit: number): T[] {
  const labels = new Set<string>();
  return candidates
    .map((candidate) => ({ candidate, rank: matchRank(candidate) }))
    .filter(({ rank }) => rank !== undefined)
    .sort((a, b) => a.rank! - b.rank! || compare(sortKey(a.candidate), sortKey(b.candidate)))
    .map(({ candidate }) => candidate)
    .filter(({ label }) => !labels.has(label) && labels.add(label))
    .slice(0, limit);
}

/** Lower is better; undefined if it shouldn't be offered at all. */
function matchRank({ label, filterText, insertText, typed, isPlainWord }: SuggestionCandidate): number | undefined {
  if (!typed) {
    // Every word in the file would match, which is noise.
    return isPlainWord ? undefined : 0;
  }
  if (insertText === typed) {
    return undefined;
  }
  const text = filterText ?? label;
  if (text.startsWith(typed)) {
    return 0;
  }
  const position = text.toLowerCase().indexOf(typed.toLowerCase());
  return position === -1 ? undefined : position === 0 ? 1 : 2;
}

function sortKey({ sortText, label }: SuggestionCandidate): string {
  return sortText ?? label;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
