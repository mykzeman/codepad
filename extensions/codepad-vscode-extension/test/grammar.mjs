import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import oniguruma from "vscode-oniguruma";
import textmate from "vscode-textmate";

const require = createRequire(import.meta.url);
const grammarUrl = new URL("../syntaxes/kotlin.tmLanguage.json", import.meta.url);

/** Loads the grammar into the same TextMate engine VS Code uses. */
export async function loadKotlinGrammar() {
  await oniguruma.loadWASM(readFileSync(require.resolve("vscode-oniguruma/release/onig.wasm")));
  const registry = new textmate.Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (patterns) => new oniguruma.OnigScanner(patterns),
      createOnigString: (text) => new oniguruma.OnigString(text),
    }),
    loadGrammar: async () => textmate.parseRawGrammar(readFileSync(grammarUrl, "utf8"), grammarUrl.pathname),
  });
  return registry.loadGrammar("source.kotlin");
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
