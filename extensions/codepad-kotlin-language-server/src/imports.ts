import type * as ast from "./ast";
import { plainName } from "./symbols";

export interface TextInsertion {
  readonly offset: number;
  readonly text: string;
}

/** How to import `path`, keeping the imports in order if they are. */
export function importEdit({ annotations, packageName, imports }: ast.KotlinFile, source: string, path: string): TextInsertion {
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const pathOf = (i: ast.Import) => i.path.map(plainName).join(".");
  const next = imports.find((i) => i.path.length > 0 && pathOf(i) > path.replaceAll("`", ""));
  if (next) {
    return { offset: next.start, text: `import ${path}${newline}` };
  }
  if (imports.length > 0) {
    return { offset: imports[imports.length - 1].end, text: `${newline}import ${path}` };
  }
  const above = packageName[packageName.length - 1] ?? annotations[annotations.length - 1];
  if (above) {
    return { offset: above.end, text: `${newline}${newline}import ${path}` };
  }
  const shebang = /^#!.*(\r?\n)?/.exec(source)?.[0] ?? "";
  return { offset: shebang.length, text: `import ${path}${newline}${newline}` };
}
