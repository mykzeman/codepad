import { FileModel, distinct, typeNames } from "./fileModel";
import { importEdit, type TextInsertion } from "./imports";
import { isSameSymbol, isType, type Project } from "./project";
import { plainName, type KotlinSymbol } from "./symbols";

export interface Location {
  readonly uri: string;
  readonly start: number;
  readonly end: number;
}

/** More than this is no help in finding the right one. */
const MAX_GUESSES = 20;

/** What the name at an offset refers to. */
export function symbolsAt(model: FileModel, offset: number): readonly KotlinSymbol[] {
  const declared = model.declarationAt(offset);
  if (declared) {
    return [declared];
  }
  const use = model.useAt(offset);
  const { symbols, isCertain } = use ? model.resolve(use) : { symbols: [], isCertain: true };
  if (isCertain) {
    return symbols;
  }
  // The project's own code first, as it's likelier to be what was meant.
  const isLibrary = (s: KotlinSymbol) => Number(s.file.isLibrary);
  return distinct([...symbols].sort((a, b) => isLibrary(a) - isLibrary(b))).slice(0, MAX_GUESSES);
}

export function definitionsAt(model: FileModel, offset: number): Location[] {
  const symbols = symbolsAt(model, offset);
  // A library's overloads are next to each other, so one of them shows them all.
  const isRepeat = (s: KotlinSymbol, i: number) => s.file.isLibrary && symbols.findIndex((o) => o.name === s.name && o.file === s.file && o.parent === s.parent) < i;
  return symbols.filter((s, i) => !isRepeat(s, i)).map(locationOf);
}

/**
 * Everywhere the name at an offset is used. Where the type before a dot
 * isn't known, a member with the right name counts, since a use too many
 * is easier to dismiss than one that's missing.
 */
export function referencesAt(model: FileModel, offset: number, includeDeclaration: boolean, sources: Iterable<readonly [uri: string, source: string]>): Location[] {
  const { project } = model;
  const targets = distinct(symbolsAt(model, offset).flatMap((s) => [s, ...overrides(project, s)]));
  if (targets.length === 0) {
    return [];
  }
  const { name } = targets[0];
  const isTarget = (symbol: KotlinSymbol) => targets.some((t) => isSameSymbol(t, symbol));
  const usesIn = (searched: FileModel): Location[] => {
    const aliases = searched.tree.imports.filter((i) => i.alias && i.path.length > 0 && plainName(i.path[i.path.length - 1]) === name).map((i) => plainName(i.alias!));
    return searched.uses
      .filter((u) => (u.name === name || aliases.includes(u.name)) && searched.resolve(u).symbols.some(isTarget))
      .map(({ start, end }) => ({ uri: searched.file.uri, start, end }));
  };
  const found = usesIn(model);
  if (!targets.every((t) => isOnlyVisibleIn(model, t))) {
    for (const [uri, source] of sources) {
      const file = project.get(uri);
      if (uri !== model.file.uri && file && !file.isLibrary && source.includes(name)) {
        found.push(...usesIn(new FileModel(project, uri, source, file)));
      }
    }
  }
  const declarations = includeDeclaration ? targets.filter((t) => !t.file.isLibrary && t.nameEnd > t.nameStart).map(locationOf) : [];
  return [...declarations, ...found];
}

function isOnlyVisibleIn(model: FileModel, { kind, modifiers, parent, file }: KotlinSymbol): boolean {
  const isLocal = kind === "variable" || kind === "typeParameter";
  return file.uri === model.file.uri && (isLocal || modifiers.includes("private") || (kind === "function" && !parent && file.isScript));
}

/** Members that override this one, or that it overrides. */
function overrides(project: Project, symbol: KotlinSymbol): KotlinSymbol[] {
  const { name, kind, parent, parameters } = symbol;
  if (!parent || (kind !== "function" && kind !== "property")) {
    return [];
  }
  const isRelated = (other: KotlinSymbol) =>
    project.hierarchy(other).types.some((t) => isSameSymbol(t, parent)) || project.hierarchy(parent).types.some((t) => isSameSymbol(t, other));
  return project
    .membersNamed(name)
    .filter((m) => m.kind === kind && m.parent && m.parameters?.length === parameters?.length && !isSameSymbol(m, symbol) && isRelated(m.parent));
}

const locationOf = ({ file, nameStart, nameEnd }: KotlinSymbol): Location => ({ uri: file.uri, start: nameStart, end: nameEnd });

export interface ImportChoice {
  readonly path: string;
  readonly edit: TextInsertion;
}

/** Imports that would give the name at an offset a meaning, if it has none. */
export function missingImportsAt(model: FileModel, offset: number): ImportChoice[] {
  const use = model.useAt(offset);
  if (!use || use.role === "import" || use.role === "argumentName" || (use.prefix?.length ?? 0) > 0) {
    return [];
  }
  const { symbols, isCertain } = model.resolve(use);
  const target = use.receiver && model.typeOf(use.receiver);
  const receiverTypes = target?.kind === "instance" ? typeNames(model.project.hierarchy(target.type).types) : undefined;
  if (symbols.length > 0 && (isCertain || (use.receiver && !receiverTypes))) {
    return [];
  }
  const suits = (s: KotlinSymbol) => {
    if (use.role === "type") {
      return isType(s);
    }
    return use.receiver ? s.receiver !== undefined && (receiverTypes?.has(s.receiver) ?? true) : s.receiver === undefined;
  };
  const paths = model.project.importable(model.file, use.name).filter(suits).map((s) => `${s.file.packageName}.${s.name}`);
  return [...new Set(paths)].map((path) => ({ path, edit: importEdit(model.tree, model.source, path) }));
}

/** The project's own symbols whose names have the letters of `query` in order, closest matches first. */
export function findSymbols(project: Project, query: string, limit: number): KotlinSymbol[] {
  const wanted = query.toLowerCase();
  const found: { symbol: KotlinSymbol; rank: number }[] = [];
  const add = (symbol: KotlinSymbol) => {
    const name = symbol.name.toLowerCase();
    const at = name.indexOf(wanted);
    if (symbol.nameEnd > symbol.nameStart && (at !== -1 || hasInOrder(name, wanted))) {
      found.push({ symbol, rank: name === wanted ? 0 : at === 0 ? 1 : at > 0 ? 2 : 3 });
    }
    symbol.members.forEach(add);
  };
  for (const file of project.all) {
    if (!file.isLibrary) {
      file.symbols.forEach(add);
    }
  }
  return found.sort((a, b) => a.rank - b.rank || a.symbol.name.length - b.symbol.name.length).slice(0, limit).map((f) => f.symbol);
}

function hasInOrder(text: string, letters: string): boolean {
  let at = 0;
  for (const letter of text) {
    if (letter === letters[at]) {
      at++;
    }
  }
  return at >= letters.length;
}
