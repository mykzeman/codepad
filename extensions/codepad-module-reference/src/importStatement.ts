import { pythonInsertLine } from "./pythonInsertLine";
import type { RuleSetImports } from "./ruleSetTypes";

/**
 * Renders the full import/include statement for a stdlib or project-dependency path.
 * {name}, for languages that assign a module to a variable, is the path's last part.
 */
export function buildImportStatement(rules: RuleSetImports, path: string): string {
  const name = (path.split(/[./]/).at(-1) ?? path).replace(/\W/g, "_");
  const template = rules.stdlib.find((entry) => entry.path === path)?.statementTemplate ?? rules.statementTemplate;
  return template.split("{path}").join(path).split("{name}").join(name);
}

/**
 * The reverse of buildImportStatement: recovers the path a line was built
 * from, whatever {name} it was given. Returns undefined for lines that
 * don't match the template shape at all (not an import statement, or a
 * different kind of line entirely).
 */
export function parseImportPath(rules: RuleSetImports, line: string): string | undefined {
  const templates = new Set([rules.statementTemplate, ...rules.stdlib.flatMap((entry) => entry.statementTemplate ?? [])]);
  for (const template of templates) {
    const pattern = template
      .replace(/[\\^$.*+?()[\]|]/g, "\\$&")
      .replace("{name}", "\\w+")
      // No import path has these, but C#'s "using var file = File.OpenRead(path);" does.
      .replace("{path}", "([^()=]+)");
    const path = new RegExp(`^${pattern}$`).exec(line.trim())?.[1];
    if (path !== undefined) {
      return path;
    }
  }
  return undefined;
}

/**
 * The line a new import goes on: after the existing ones, or for a file
 * without any, after whatever has to stay above them.
 */
export function importInsertLine(rules: RuleSetImports, lines: readonly string[]): number {
  if (rules.insertPosition === "after-docstring") {
    return pythonInsertLine(lines);
  }

  // Unreal's build fails unless a header's generated include is the last one.
  const generated = lines.findIndex((text) => /^\s*#\s*include\s+"[^"]*\.generated\.h"/.test(text));
  if (generated >= 0) {
    return generated;
  }

  // An import after "#if UNITY_EDITOR" is only there in some builds, so prefer
  // the last one outside such blocks. An include guard puts all of them in one.
  let depth = 0;
  let last: { line: number; depth: number } | undefined;
  lines.forEach((text, line) => {
    if (/^\s*#\s*if/.test(text)) {
      depth++;
    } else if (/^\s*#\s*endif/.test(text)) {
      depth--;
    } else if (parseImportPath(rules, text) !== undefined && (!last || depth <= last.depth)) {
      last = { line, depth };
    }
  });
  if (last) {
    return last.line + 1;
  }

  if (rules.insertPosition === "top-of-file") {
    return lines.findIndex((text) => /^\s*#\s*pragma\s+once\b/.test(text)) + 1;
  }
  const packageLine = lines.findIndex((text) => /^\s*package\s+/.test(text));
  if (packageLine >= 0) {
    return packageLine + 1;
  }
  // C# requires these to come first.
  return lines.map((text) => /^\s*(?:#\s*(?:define|undef)|global\s+using|extern\s+alias)\s/.test(text)).lastIndexOf(true) + 1;
}

export type ImportPlan =
  | { readonly alreadyPresent: true }
  | { readonly alreadyPresent: false; readonly statement: string; readonly insertIndex: number };

/**
 * Decides whether a path needs a new import statement and, if so, the
 * statement text and where it goes relative to the *other already-existing
 * import lines* the caller passes in (0 = before all of them, N = after
 * all of them — this package only reasons about the import block itself).
 * importInsertLine() finds the actual line in a file.
 */
export function planImportInsertion(
  rules: RuleSetImports,
  existingImportLines: readonly string[],
  path: string,
): ImportPlan {
  const alreadyPresent = existingImportLines.some((line) => parseImportPath(rules, line) === path);
  if (alreadyPresent) {
    return { alreadyPresent: true };
  }

  return {
    alreadyPresent: false,
    statement: buildImportStatement(rules, path),
    insertIndex: existingImportLines.length,
  };
}
