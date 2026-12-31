import type { RuleSetBlock } from "@codepad/onscreen-keyboard";
import type { RuleSetSymbolKind } from "@codepad/symbol-maker";
import type { RuleSetImportEntry } from "@codepad/module-reference";
import type { RuleSet } from "./ruleSets";
import type { Starter } from "./newWorkspaceWizardCommand";

/** What an engine or library adds to a language, from an extension of its own: see language-pack.schema.json. */
export interface LanguagePack {
  readonly id: string;
  readonly displayName: string;
  readonly languageId: string;
  readonly blocks: readonly RuleSetBlock[];
  readonly types?: readonly string[];
  readonly symbolKinds?: readonly RuleSetSymbolKind[];
  readonly imports?: readonly RuleSetImportEntry[];
  readonly starter?: Starter;
}

/** The parts of vscode.Extension used here, so that tests need no editor. */
export interface PackSource {
  readonly id: string;
  readonly extensionPath: string;
  readonly packageJSON: { readonly contributes?: { readonly codepadPacks?: readonly { readonly path: string }[] } };
}

/** The packs that the given extensions contribute. One that can't be read mustn't take the keyboard down with it. */
export function readLanguagePacks(extensions: readonly PackSource[], readFile: (folder: string, path: string) => string): LanguagePack[] {
  const packs: LanguagePack[] = [];
  for (const extension of extensions) {
    for (const { path } of extension.packageJSON.contributes?.codepadPacks ?? []) {
      try {
        packs.push(JSON.parse(readFile(extension.extensionPath, path)) as LanguagePack);
      } catch (error) {
        console.error(`Codepad: can't read ${path} of ${extension.id}`, error);
      }
    }
  }
  return packs;
}

/** An engine that the user can turn on. */
export interface Engine {
  readonly name: string;
  readonly languageIds: readonly string[];
}

/** An engine with a pack for each of its languages is still one choice, so packs go together by their name. */
export function enginesOf(packs: readonly LanguagePack[]): Engine[] {
  const names = [...new Set(packs.map((pack) => pack.displayName))].sort((a, b) => a.localeCompare(b));
  return names.map((name) => ({ name, languageIds: packs.filter((pack) => pack.displayName === name).map((pack) => pack.languageId) }));
}

/** The packs of the engines that the user turned on. */
export function packsInUse(packs: readonly LanguagePack[], engines: readonly string[]): LanguagePack[] {
  return packs.filter((pack) => engines.includes(pack.displayName));
}

/** The language's rule set plus what its packs add. Their blocks stay out of it, since they get keyboard tabs of their own. */
export function withLanguagePacks(ruleSet: RuleSet, packs: readonly LanguagePack[]): RuleSet {
  const own = packs.filter((pack) => pack.languageId === ruleSet.languageId);
  const types = own.flatMap((pack) => pack.types ?? []);
  // Two engines for one language can share names, such as Vector2.
  const withTypes = (known: readonly string[]) => [...new Set([...known, ...types])];
  return {
    ...ruleSet,
    symbolKinds: [
      ...ruleSet.symbolKinds.map((kind) => (kind.types ? { ...kind, types: withTypes(kind.types) } : kind)),
      ...own.flatMap((pack) => (pack.symbolKinds ?? []).map((kind) => ({ ...kind, group: pack.displayName }))),
    ],
    imports: { ...ruleSet.imports, stdlib: [...ruleSet.imports.stdlib, ...own.flatMap((pack) => pack.imports ?? [])] },
  };
}
