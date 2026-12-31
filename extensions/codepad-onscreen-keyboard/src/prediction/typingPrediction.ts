import { keywordsFor } from "./keywords";
import { SEED_WORDS } from "./seedWords";

const WORD = /[\p{L}_$][\p{L}\p{N}_$]*/gu;
const WORD_AT_END = /[\p{L}_$][\p{L}\p{N}_$]*$/u;
const PROSE_LANGUAGES = new Set(["markdown", "plaintext"]);
const HASH_COMMENTS = new Set(["gdscript", "python"]);

/** How often each word was typed, and each "word next" pair. */
export interface LearnedWords {
  readonly words: Readonly<Record<string, number>>;
  readonly pairs: Readonly<Record<string, number>>;
}

export interface PredictionRequest {
  readonly languageId: string;
  /** The line's text up to the cursor. */
  readonly before: string;
  /** The file's text, to learn from what's already there. */
  readonly text: string;
  readonly learned: LearnedWords;
  readonly limit: number;
}

/** The word being typed, or "" between words. */
export function wordBefore(before: string): string {
  return WORD_AT_END.exec(before)?.[0] ?? "";
}

/** Whether people write sentences here, going by the line alone: in a comment, a string or a text file. */
export function isProse(languageId: string, before: string): boolean {
  if (PROSE_LANGUAGES.has(languageId)) {
    return true;
  }
  const code = before.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  const comment = languageId === "lua" ? /--/ : HASH_COMMENTS.has(languageId) ? /#/ : /\/\/|\/\*|^\s*\*(?:\s|$)/;
  return comment.test(code) || code.replace(/""/g, "").includes('"');
}

/**
 * Words to offer as buttons, best first: how to finish the word being typed,
 * or after a space, what tends to come next.
 */
export function predictWords({ languageId, before, text, learned, limit }: PredictionRequest): string[] {
  const typed = wordBefore(before);
  if (!typed) {
    const previous = /([\p{L}_$][\p{L}\p{N}_$]*)[ \t]+$/u.exec(before)?.[1];
    return previous ? mostUsed(followers(previous, text, learned.pairs)).slice(0, limit) : [];
  }

  const prefix = typed.toLowerCase();
  const matches = (word: string) => word.length > typed.length && word.toLowerCase().startsWith(prefix);
  const own = mostUsed(new Map(Object.entries(learned.words).filter(([word]) => matches(word))));
  const known = (isProse(languageId, before) ? SEED_WORDS : keywordsFor(languageId)).filter(matches);
  const isCapitalized = isProse(languageId, before) && /^\p{Lu}/u.test(typed);
  const words = [...own, ...known].map((word) => (isCapitalized ? word[0].toUpperCase() + word.slice(1) : word));
  return [...new Set(words)].slice(0, limit);
}

/** What came after `previous`, in this file and in earlier typing. */
function followers(previous: string, text: string, pairs: Readonly<Record<string, number>>): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (word: string, count: number) => counts.set(word, (counts.get(word) ?? 0) + count);
  for (const line of text.split("\n")) {
    if (!line.includes(previous)) {
      continue;
    }
    const words = [...line.matchAll(WORD)];
    for (let i = 1; i < words.length; i++) {
      const [last, next] = [words[i - 1], words[i]];
      const between = line.slice(last.index + last[0].length, next.index);
      if (last[0] === previous && /^[ \t]+$/.test(between)) {
        add(next[0], 1);
      }
    }
  }
  for (const [pair, count] of Object.entries(pairs)) {
    if (pair.startsWith(`${previous} `)) {
      add(pair.slice(previous.length + 1), count);
    }
  }
  return counts;
}

function mostUsed(counts: ReadonlyMap<string, number>): string[] {
  return [...counts].sort(([, a], [, b]) => b - a).map(([word]) => word);
}

/** `learned` plus the word that ends `before`. Short words are quicker to type than to pick. */
export function learnWord(learned: LearnedWords, before: string, maxEntries = 2000): LearnedWords {
  const word = wordBefore(before);
  if (word.length < 2 || word.length > 40) {
    return learned;
  }
  const previous = /([\p{L}_$][\p{L}\p{N}_$]*)[ \t]+$/u.exec(before.slice(0, -word.length))?.[1];
  return {
    words: word.length < 3 ? learned.words : count(learned.words, word, maxEntries),
    pairs: previous ? count(learned.pairs, `${previous} ${word}`, maxEntries) : learned.pairs,
  };
}

/** Counts `key` once more. When full, the least used half makes way. */
function count(counts: Readonly<Record<string, number>>, key: string, maxEntries: number): Record<string, number> {
  const entries = new Map(Object.entries(counts));
  entries.set(key, (entries.get(key) ?? 0) + 1);
  if (entries.size <= maxEntries) {
    return Object.fromEntries(entries);
  }
  return Object.fromEntries([...entries].filter(([k]) => k !== key).sort(([, a], [, b]) => b - a).slice(0, maxEntries / 2).concat([[key, entries.get(key)!]]));
}
