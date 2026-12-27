/** The subset of a codepad-rules language file this package reads — mirrors the imports part of language-rules.schema.json. */

export interface RuleSetImportEntry {
  readonly path: string;
  readonly label: string;
  readonly description?: string;
  /** Overrides the language's template, e.g. for Unreal's headers, which are included with quotes. */
  readonly statementTemplate?: string;
}

export interface RuleSetImports {
  /** e.g. "#include <{path}>" or "import {path};" — must contain a "{path}" placeholder. */
  readonly statementTemplate: string;
  readonly insertPosition: "top-of-file" | "after-existing-imports" | "after-docstring";
  readonly stdlib: readonly RuleSetImportEntry[];
}
