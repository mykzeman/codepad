import { readFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import type { TextDocuments } from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { URI } from "vscode-uri";
import { FileModel } from "./fileModel";
import { parseKotlin } from "./parser";
import { Project } from "./project";
import { readSourceFile, type FileOptions } from "./symbols";

const SKIPPED_FOLDERS = new Set(["node_modules", "build", "out", "dist", "target", "bin"]);
/** Beyond these it's generated code or not a project, and would only slow things down. */
const MAX_FILES = 10_000;
const MAX_FILE_BYTES = 1_000_000;
const FILES_AT_ONCE = 20;
const KOTLIN_FILE = /\.kts?$/;

/** Below "src", a folder called "build" is just a package. */
const isSkipped = (folder: string, isInSource: boolean) => folder.startsWith(".") || (!isInSource && SKIPPED_FOLDERS.has(folder));

export const isScript = (uri: string) => uri.endsWith(".kts");
/** Not the old versions of files that a Git diff opens. */
export const isInProject = (uri: string) => /^(file|untitled):/.test(uri);

/** Keeps a Project up to date with the files in some folders and the documents being edited. */
export class Workspace {
  readonly project = new Project((project, uri) => this.load(project, uri));
  private readonly changed = new Set<string>();
  private readonly folders = new Set<string>();
  private isTooBig = false;
  private readonly queued = new Set<string>();
  private work: Promise<void> = Promise.resolve();

  constructor(private readonly documents: TextDocuments<TextDocument>) {}

  private load(project: Project, uri: string): FileModel | undefined {
    const file = project.get(uri);
    try {
      return file && new FileModel(project, uri, this.documents.get(uri)?.getText() ?? readFileSync(URI.parse(uri).fsPath, "utf8"), file);
    } catch {
      return undefined; // It has just been deleted.
    }
  }

  /** Resolves once everything asked for so far has been read. */
  get ready(): Promise<void> {
    return this.work;
  }

  /** Reads a folder of files that only have signatures in them. */
  addLibrary(folder: string): void {
    this.enqueue(async () => {
      await this.readAll([folder], { isLibrary: true });
      for (const file of (await readdir(folder).catch(() => [])).filter((name) => name.endsWith(".names.txt"))) {
        const names = await readFile(path.join(folder, file), "utf8");
        names.split(/\s+/).filter(Boolean).forEach((name) => this.project.foreignNames.add(name));
      }
    });
  }

  addFolders(uris: readonly string[]): void {
    const folders = uris.filter((u) => u.startsWith("file:")).map((u) => URI.parse(u).fsPath);
    folders.forEach((f) => this.folders.add(f));
    this.enqueue(() => this.readAll(folders));
  }

  removeFolders(uris: readonly string[]): void {
    uris.forEach((u) => this.folders.delete(URI.parse(u).fsPath));
    this.enqueue(async () => {
      for (const { uri, isLibrary } of [...this.project.all]) {
        if (!isLibrary && !this.documents.get(uri) && !this.isInFolders(uri)) {
          this.project.delete(uri);
        }
      }
    });
  }

  /** A document was edited. It's read again when next needed, as that's far less often than every keystroke. */
  documentChanged(uri: string): void {
    if (isInProject(uri)) {
      this.changed.add(uri);
    }
  }

  documentClosed(uri: string): void {
    this.changed.delete(uri);
    // What was typed may not have been saved.
    this.fileChanged(uri);
  }

  /** A file or folder was created, changed or deleted on disk. */
  fileChanged(uri: string): void {
    if (uri.endsWith(".java")) {
      this.project.foreignNames.add(path.basename(URI.parse(uri).fsPath, ".java"));
      return;
    }
    // Whatever happens to it before its turn comes is seen then.
    if (uri.startsWith("file:") && !this.queued.has(uri)) {
      this.queued.add(uri);
      this.enqueue(async () => {
        this.queued.delete(uri);
        await (KOTLIN_FILE.test(uri) ? this.refreshFile(uri) : this.refreshFolder(uri));
      });
    } else if (!this.documents.get(uri)) {
      this.project.delete(uri);
    }
  }

  private async refreshFile(uri: string): Promise<void> {
    if (this.project.get(uri)?.isLibrary) {
      return;
    }
    const source = this.isInFolders(uri) ? await this.readSource(uri) : undefined;
    if (this.documents.get(uri)) {
      return; // The editor knows better.
    }
    if (source === undefined) {
      this.project.delete(uri);
    } else {
      this.add(uri, source);
    }
  }

  /** When a folder appears or goes, editors may only mention the folder. */
  private async refreshFolder(uri: string): Promise<void> {
    const folder = URI.parse(uri).fsPath;
    const status = await stat(folder).catch(() => undefined);
    if (status?.isDirectory() && this.isInFolders(uri)) {
      await this.readAll([folder]);
    } else if (!status) {
      for (const file of [...this.project.all]) {
        if (file.uri.startsWith(`${uri}/`) && !this.documents.get(file.uri)) {
          this.project.delete(file.uri);
        }
      }
    }
  }

  /** Takes in edits, other than to `except`, whose own text is about to be read anyway. */
  update(except?: string): void {
    for (const uri of this.changed) {
      const document = this.documents.get(uri);
      if (document && uri !== except) {
        this.changed.delete(uri);
        if (!this.project.get(uri)?.isLibrary) {
          this.add(uri, document.getText());
        }
      }
    }
  }

  /** A file as it is now. Undefined, and forgotten, if it's gone. */
  async open(uri: string): Promise<TextDocument | undefined> {
    const document = this.documents.get(uri);
    if (document) {
      return document;
    }
    const source = await this.readSource(uri);
    if (source === undefined) {
      this.project.delete(uri);
      return undefined;
    }
    return TextDocument.create(uri, "kotlin", 0, source);
  }

  private enqueue(task: () => Promise<void>): void {
    this.work = this.work.then(task).catch((error: unknown) => console.error("Codepad: reading Kotlin files failed", error));
  }

  /** Whether everything that a file can use without importing it has been read. */
  hasAllAround(uri: string): boolean {
    return !this.isTooBig && uri.startsWith("file:") && this.isInFolders(uri);
  }

  /** Whether a file or folder is one that addFolders() would have read. */
  private isInFolders(uri: string): boolean {
    const { fsPath } = URI.parse(uri);
    return [...this.folders].some((folder) => {
      const names = path.relative(folder, fsPath).split(path.sep);
      const isInside = names[0] !== ".." && !path.isAbsolute(names[0]);
      const folders = KOTLIN_FILE.test(uri) ? names.slice(0, -1) : names;
      return isInside && folders.every((name, i) => !isSkipped(name, folders.slice(0, i).includes("src")));
    });
  }

  private add(uri: string, source: string, options?: FileOptions): void {
    const all = { isScript: isScript(uri), ...options };
    this.project.set(readSourceFile(uri, source, parseKotlin(source, all).file, all));
  }

  private async readSource(uri: string): Promise<string | undefined> {
    try {
      const { fsPath } = URI.parse(uri);
      return uri.startsWith("file:") && (await stat(fsPath)).size <= MAX_FILE_BYTES ? await readFile(fsPath, "utf8") : undefined;
    } catch {
      return undefined;
    }
  }

  private async readAll(folders: readonly string[], options?: FileOptions): Promise<void> {
    const uris: string[] = [];
    for (const folder of folders) {
      await findKotlinFiles(folder, folder.split(path.sep).includes("src"), uris, this.project.foreignNames);
    }
    this.isTooBig ||= uris.length >= MAX_FILES;
    for (let i = 0; i < uris.length; i += FILES_AT_ONCE) {
      const batch = uris.slice(i, i + FILES_AT_ONCE);
      const sources = await Promise.all(batch.map((uri) => this.readSource(uri)));
      batch.forEach((uri, j) => {
        const source = sources[j];
        // An open document may have unsaved changes, so it comes from the editor instead.
        if (source !== undefined && !this.documents.get(uri)) {
          this.add(uri, source, options);
        }
      });
    }
  }
}

/** Classes that a build has written, going by the names of their files. */
async function addGeneratedNames(folder: string, names: Set<string>): Promise<void> {
  const files = await readdir(folder, { recursive: true }).catch(() => []);
  files.filter((f) => /\.(kt|java)$/.test(f)).forEach((f) => names.add(path.basename(f).replace(/\.\w+$/, "")));
}

/** Also lists the classes in Java files. Doesn't follow links, which could go round in circles. */
async function findKotlinFiles(folder: string, isInSource: boolean, uris: string[], javaNames: Set<string>): Promise<void> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (uris.length >= MAX_FILES) {
      return;
    }
    const { name } = entry;
    const file = path.join(folder, name);
    if (entry.isFile() && KOTLIN_FILE.test(name)) {
      uris.push(URI.file(file).toString());
    } else if (entry.isFile() && name.endsWith(".java")) {
      javaNames.add(path.basename(name, ".java"));
    } else if (entry.isDirectory() && name === "build" && !isInSource) {
      await addGeneratedNames(path.join(file, "generated"), javaNames);
    } else if (entry.isDirectory() && !isSkipped(name, isInSource)) {
      await findKotlinFiles(file, isInSource || name === "src", uris, javaNames);
    }
  }
}
