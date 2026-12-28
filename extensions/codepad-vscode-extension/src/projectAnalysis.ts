import * as vscode from "vscode";
import {
  listProjectSymbols,
  referenceCandidates,
  type CollectedFile,
  type FileSymbol,
  type ProjectSymbol,
} from "@codepad/symbol-maker";
import { fileSymbols, readSymbols } from "./fileSymbols";
import { collectProjectSymbols } from "./symbolRegistry";

const MAX_FILES = 5_000;
/** Bigger files are nearly always generated. */
const MAX_FILE_SIZE = 1_000_000;
/** With more than this, the list of names to insert would be slow, and too long to find anything in. */
const MAX_REFERENCES = 20_000;
/** A server that has just been started may not answer yet. */
const RETRIES = 4;
const RETRY_DELAY_MS = 1_000;
const FILES_AT_ONCE = 8;
const SERVER_TIMEOUT_MS = 20_000;
/** How many files in a row a language may find nothing in before the rest are skipped. */
const EMPTY_FILES_ALLOWED = 5;

/** Other people's code, and what tools generate. */
const EXCLUDED =
  "**/{node_modules,bower_components,.git,.gradle,.godot,.venv,venv,__pycache__,site-packages,dist,obj,Intermediate}/**";
const EXCLUDED_PATHS = /(?:^|\/)(?:Library\/PackageCache|build\/generated|target\/(?:debug|release|generated-sources))\//;

/** Languages that hold text or data, not functions, classes and variables. */
const NOT_CODE: ReadonlySet<string> = new Set([
  "bibtex", "code-text-binary", "css", "diff", "dockercompose", "dockerfile", "dotenv", "git-commit", "git-rebase", "handlebars",
  "html", "ignore", "ini", "json", "jsonc", "jsonl", "latex", "less", "log", "makefile", "markdown", "plaintext", "properties", "pug",
  "restructuredtext", "scss", "search-result", "snippets", "tex", "toml", "xml", "xsl", "yaml",
]);

export interface FoundSymbol extends ProjectSymbol {
  readonly uri: vscode.Uri;
}

export interface Analysis {
  readonly symbols: readonly FoundSymbol[];
  readonly fileCount: number;
  /** What the user should know about what isn't in the list. */
  readonly notes: readonly string[];
}

interface Language {
  readonly id: string;
  readonly name: string;
}

/** Undefined if it was cancelled. */
export async function analyseProject(
  progress: (done: number, total: number) => void,
  token: vscode.CancellationToken,
): Promise<Analysis | undefined> {
  const languages = codeLanguages();
  const include = `**/*.{${[...languages.keys()].join(",")}}`;
  const uris = (await vscode.workspace.findFiles(include, EXCLUDED, undefined, token))
    .filter((uri) => !EXCLUDED_PATHS.test(uri.path))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const files = uris.slice(0, MAX_FILES);
  const reader = new SymbolReader(token);
  const symbols: FoundSymbol[] = [];
  const collected: CollectedFile[] = [];
  let tooBig = 0;
  let unreadable = 0;
  let done = 0;

  const readNext = async (): Promise<void> => {
    for (let uri = files.shift(); uri && !token.isCancellationRequested; uri = files.shift()) {
      const language = languages.get(extensionOf(uri));
      if (language) {
        try {
          const text = await readText(uri);
          if (text === undefined) {
            tooBig++;
          } else {
            const found = await reader.read(uri, text, language);
            symbols.push(...listProjectSymbols(found, vscode.workspace.asRelativePath(uri)).map((s) => ({ ...s, uri })));
            collected.push({
              scope: uri.fsPath,
              languageId: language.id,
              text,
              symbols: referenceCandidates(found, []).map(({ name, kind, detail }) => ({ name, kindId: kind, type: detail })),
            });
          }
        } catch (error) {
          console.error(`Codepad: reading ${uri.toString()} failed`, error);
          unreadable++;
        }
      }
      progress(++done, Math.min(uris.length, MAX_FILES));
    }
  };
  progress(0, files.length);
  await Promise.all(Array.from({ length: FILES_AT_ONCE }, readNext));
  if (token.isCancellationRequested) {
    return undefined;
  }

  const notes: string[] = [];
  if (uris.length > MAX_FILES) {
    notes.push(`This project has ${uris.length.toLocaleString()} code files. Only the first ${MAX_FILES.toLocaleString()} were read.`);
  }
  if (tooBig > 0) {
    notes.push(`Skipped ${countOf(tooBig, "file")} over 1 MB.`);
  }
  if (unreadable > 0) {
    notes.push(`${countOf(unreadable, "file")} couldn't be read.`);
  }
  const silent = reader.silentLanguages();
  if (silent.length > 0) {
    notes.push(`Found nothing in ${silent.join(", ")} files. An extension for the language may add support.`);
  }
  if (symbols.length <= MAX_REFERENCES) {
    await collectProjectSymbols(collected);
  } else {
    notes.push("There are too many to also offer them all under Insert a name.");
  }
  return { symbols, fileCount: collected.length, notes };
}

export function countOf(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

/** Reads files without opening them where Codepad can do so itself, and otherwise asks the language's server. */
class SymbolReader {
  /** Whether to ask a server, for languages that Codepad could read itself. Decided by the first file. */
  private readonly usesServer = new Map<string, Promise<boolean>>();
  private readonly started = new Map<string, Promise<void>>();
  private readonly results = new Map<string, { name: string; emptyInARow: number; found: boolean }>();

  constructor(private readonly token: vscode.CancellationToken) {}

  async read(uri: vscode.Uri, text: string, { id, name }: Language): Promise<FileSymbol[]> {
    if (id === "kotlin") {
      return readSymbols(text, id) ?? [];
    }
    const scanned = readSymbols(text, id);
    if (scanned) {
      if (scanned.length === 0) {
        return []; // Tells nothing about whether there's a server.
      }
      let usesServer = this.usesServer.get(id);
      if (!usesServer) {
        usesServer = this.askServer(uri, id).then((symbols) => symbols.length > 0);
        this.usesServer.set(id, usesServer);
      }
      const symbols = (await usesServer) ? await this.askServer(uri, id) : [];
      return symbols.length > 0 ? symbols : scanned;
    }

    let result = this.results.get(id);
    if (!result) {
      result = { name, emptyInARow: 0, found: false };
      this.results.set(id, result);
    }
    if (text.trim() === "" || (!result.found && result.emptyInARow >= EMPTY_FILES_ALLOWED)) {
      return [];
    }
    const symbols = await this.askServer(uri, id);
    if (symbols.length > 0) {
      result.found = true;
    } else {
      result.emptyInARow++;
    }
    return symbols;
  }

  silentLanguages(): string[] {
    return [...this.results.values()].filter(({ found, emptyInARow }) => !found && emptyInARow > 0).map(({ name }) => name);
  }

  private async openAndAsk(uri: vscode.Uri, languageId: string): Promise<FileSymbol[]> {
    const document = await vscode.workspace.openTextDocument(uri);
    let starting = this.started.get(languageId);
    if (!starting) {
      starting = this.startServer(document);
      this.started.set(languageId, starting);
    }
    await starting;
    return fileSymbols(document);
  }

  /** Opening a file starts its language's extension, but doesn't wait for it. */
  private async startServer(document: vscode.TextDocument): Promise<void> {
    const extensions = vscode.extensions.all.filter((extension) =>
      (extension.packageJSON as { activationEvents?: string[] }).activationEvents?.includes(`onLanguage:${document.languageId}`),
    );
    await Promise.allSettled(extensions.map((extension) => extension.activate()));
    for (let i = 0; extensions.length > 0 && i < RETRIES && !this.token.isCancellationRequested; i++) {
      if ((await fileSymbols(document)).length > 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }

  /** Empty if there's no server, or it takes too long. */
  private async askServer(uri: vscode.Uri, languageId: string): Promise<FileSymbol[]> {
    let timer: NodeJS.Timeout | undefined;
    let listener: vscode.Disposable | undefined;
    const giveUp = new Promise<FileSymbol[]>((resolve) => {
      timer = setTimeout(() => resolve([]), SERVER_TIMEOUT_MS);
      listener = this.token.onCancellationRequested(() => resolve([]));
    });
    try {
      return await Promise.race([this.openAndAsk(uri, languageId), giveUp]);
    } finally {
      clearTimeout(timer);
      listener?.dispose();
    }
  }
}

/** The languages the editor knows, by file extension without its dot. */
function codeLanguages(): Map<string, Language> {
  const languages = new Map<string, Language>();
  const names = new Map<string, string>();
  const contributed = vscode.extensions.all.flatMap(
    (extension) =>
      (extension.packageJSON as { contributes?: { languages?: { id: string; aliases?: string[]; extensions?: string[] }[] } }).contributes
        ?.languages ?? [],
  );
  for (const { id, aliases } of contributed) {
    if (aliases?.[0] && !names.has(id)) {
      names.set(id, aliases[0]);
    }
  }
  for (const { id, extensions = [] } of contributed) {
    for (const extension of extensions) {
      const key = extension.slice(1).toLowerCase();
      if (!NOT_CODE.has(id) && /^[\w+#-]+$/.test(key) && !languages.has(key)) {
        languages.set(key, { id, name: names.get(id) ?? id });
      }
    }
  }
  return languages;
}

function extensionOf(uri: vscode.Uri): string {
  return uri.path.slice(uri.path.lastIndexOf(".") + 1).toLowerCase();
}

/** What's in the editor if it's open there, as that may not be saved. Undefined if it's too big. */
async function readText(uri: vscode.Uri): Promise<string | undefined> {
  const open = vscode.workspace.textDocuments.find((document) => document.uri.toString() === uri.toString());
  if (open) {
    return open.getText();
  }
  const { size } = await vscode.workspace.fs.stat(uri);
  return size > MAX_FILE_SIZE ? undefined : new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
}
