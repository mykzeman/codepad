import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import oniguruma from "vscode-oniguruma";
import textmate from "vscode-textmate";

const require = createRequire(import.meta.url);

/** Loads the grammar for a language, such as "kotlin", into the same TextMate engine VS Code uses. */
export async function loadGrammar(language) {
  const grammarUrl = new URL(`../syntaxes/${language}.tmLanguage.json`, import.meta.url);
  await oniguruma.loadWASM(readFileSync(require.resolve("vscode-oniguruma/release/onig.wasm")));
  const registry = new textmate.Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (patterns) => new oniguruma.OnigScanner(patterns),
      createOnigString: (text) => new oniguruma.OnigString(text),
    }),
    loadGrammar: async () => textmate.parseRawGrammar(readFileSync(grammarUrl, "utf8"), grammarUrl.pathname),
  });
  return registry.loadGrammar(`source.${language}`);
}

/** Splits source into `{ text, scopes, start }`, with start an offset into the source. */
export function tokenizeText(grammar, source) {
  const tokens = [];
  let state = textmate.INITIAL;
  let lineStart = 0;
  for (const line of source.split("\n")) {
    const result = grammar.tokenizeLine(line, state);
    state = result.ruleStack;
    for (const { startIndex, endIndex, scopes } of result.tokens) {
      tokens.push({ text: line.slice(startIndex, endIndex), scopes, start: lineStart + startIndex });
    }
    lineStart += line.length + 1;
  }
  return tokens;
}

/** Returns a function asserting the innermost scope of each listed piece of text, in order of appearance. */
export function checker(grammar) {
  return (source, ...expected) => {
    const tokens = tokenizeText(grammar, source).filter((t) => t.text.trim());
    let from = 0;
    for (const [text, scope] of expected) {
      const index = tokens.findIndex((t, i) => i >= from && t.text.trim() === text);
      assert.notEqual(index, -1, `no token "${text}" in ${JSON.stringify(tokens.slice(from).map((t) => t.text))}`);
      const actual = tokens[index].scopes.at(-1);
      assert.ok(actual.startsWith(scope), `"${text}" is ${actual}, expected ${scope}`);
      from = index + 1;
    }
  };
}
