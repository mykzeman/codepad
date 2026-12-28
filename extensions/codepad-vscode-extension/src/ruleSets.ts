import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { readLanguagePacks, withLanguagePacks, type LanguagePack } from "./languagePacks";
import cRules from "../../codepad-rules/c.json";
import cppRules from "../../codepad-rules/cpp.json";
import csharpRules from "../../codepad-rules/csharp.json";
import gdscriptRules from "../../codepad-rules/gdscript.json";
import javaRules from "../../codepad-rules/java.json";
import kotlinRules from "../../codepad-rules/kotlin.json";
import luaRules from "../../codepad-rules/lua.json";
import pythonRules from "../../codepad-rules/python.json";
import type { RuleSetWithBlocks, RuleSetWithOperators } from "@codepad/onscreen-keyboard";
import type { RuleSetAutoDeclare, RuleSetSymbolKind } from "@codepad/symbol-maker";
import type { RuleSetImports } from "@codepad/module-reference";

/** The full shape of one codepad-rules language file, as bundled at build time via esbuild's JSON loader. */
export interface RuleSet extends RuleSetWithBlocks, RuleSetWithOperators {
  readonly languageId: string;
  readonly displayName: string;
  readonly symbolKinds: readonly RuleSetSymbolKind[];
  readonly autoDeclare?: RuleSetAutoDeclare;
  readonly imports: RuleSetImports;
}

const RULE_SETS: Record<string, RuleSet> = {
  c: cRules as RuleSet,
  cpp: cppRules as RuleSet,
  csharp: csharpRules as RuleSet,
  gdscript: gdscriptRules as RuleSet,
  java: javaRules as RuleSet,
  kotlin: kotlinRules as RuleSet,
  lua: luaRules as RuleSet,
  python: pythonRules as RuleSet,
};

let packs: readonly LanguagePack[] | undefined;

/** Every language pack of the extensions that are turned on. */
export function languagePacks(): readonly LanguagePack[] {
  packs ??= readLanguagePacks(vscode.extensions.all, (folder, file) => fs.readFileSync(path.join(folder, file), "utf8"));
  return packs;
}

/** Turning an extension on or off can add or remove packs. */
export function watchLanguagePacks(context: vscode.ExtensionContext): void {
  context.subscriptions.push(vscode.extensions.onDidChange(() => (packs = undefined)));
}

/** Looks up the rule set for a VS Code document languageId (e.g. "c", "java", "kotlin"), or undefined if unsupported. */
export function ruleSetForLanguage(languageId: string): RuleSet | undefined {
  const ruleSet = RULE_SETS[languageId];
  return ruleSet && withLanguagePacks(ruleSet, languagePacks());
}
