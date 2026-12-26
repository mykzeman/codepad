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

/** The language's rule set plus what its packs add. Their blocks stay out of it, since they get keyboard tabs of their own. */
export function withLanguagePacks(ruleSet: RuleSet, packs: readonly LanguagePack[]): RuleSet {
  const own = packs.filter((pack) => pack.languageId === ruleSet.languageId);
  const types = own.flatMap((pack) => pack.types ?? []);
  return {
    ...ruleSet,
    symbolKinds: [
      ...ruleSet.symbolKinds.map((kind) => (kind.types ? { ...kind, types: [...kind.types, ...types] } : kind)),
      ...own.flatMap((pack) => (pack.symbolKinds ?? []).map((kind) => ({ ...kind, group: pack.displayName }))),
    ],
    imports: { ...ruleSet.imports, stdlib: [...ruleSet.imports.stdlib, ...own.flatMap((pack) => pack.imports ?? [])] },
  };
}
