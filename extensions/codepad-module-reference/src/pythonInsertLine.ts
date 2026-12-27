const TRIPLE_QUOTED = String.raw`"""(?:\\[\s\S]|[^\\])*?"""|'''(?:\\[\s\S]|[^\\])*?'''`;
const QUOTED = String.raw`"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'`;
const LITERAL_OR_COMMENT = new RegExp(String.raw`#[^\n]*|${TRIPLE_QUOTED}|${QUOTED}`, "g");
/** A file's docstring, with the comments and blank lines above it. */
const DOCSTRING = new RegExp(
  String.raw`^(?:[ \t]*(?:#[^\n]*)?\n)*[rRuU]?(?:${TRIPLE_QUOTED}|${QUOTED})[ \t]*(?:#[^\n]*)?(?=\n|$)`,
);

/**
 * The line a new Python import goes on: after the last import that isn't
 * indented, since indented ones belong to a function or a condition. Without
 * any, after the docstring, or else after the "#!" and encoding lines, which
 * only work at the top.
 */
export function pythonInsertLine(lines: readonly string[]): number {
  const text = lines.join("\n");
  const code = text.replace(LITERAL_OR_COMMENT, (match) => match.replace(/[^\n]/g, " ")).split("\n");
  let afterImports = 0;
  for (let line = 0; line < code.length; line++) {
    if (!/^(?:import|from)\s/.test(code[line])) {
      continue;
    }
    // One import can take several lines, in brackets or with a "\" at the end of each.
    let depth = openBrackets(code[line]);
    while ((depth > 0 || code[line].endsWith("\\")) && line + 1 < code.length) {
      depth += openBrackets(code[++line]);
    }
    afterImports = line + 1;
  }
  if (afterImports > 0) {
    return afterImports;
  }
  const docstring = DOCSTRING.exec(text)?.[0];
  if (docstring !== undefined) {
    return docstring.split("\n").length;
  }
  return lines.slice(0, 2).map((line) => /^#(?:!|.*coding[:=])/.test(line)).lastIndexOf(true) + 1;
}

function openBrackets(code: string): number {
  return code.split("(").length - code.split(")").length;
}
