import { createHash, randomBytes } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, sep } from "node:path";

const INTERNAL = "/__codepad/";
/** Bigger files are compared by date and size instead of by content. */
const MAX_HASHED_BYTES = 5_000_000;
/** How long a page may take to reload before it counts as frozen. */
const FROZEN_AFTER_MS = 3000;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".css": "text/css",
  ".csv": "text/csv",
  ".gif": "image/gif",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".htm": "text/html",
  ".html": "text/html",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript",
  ".json": "application/json",
  ".map": "application/json",
  ".md": "text/plain",
  ".mjs": "text/javascript",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".ogg": "audio/ogg",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain",
  ".wasm": "application/wasm",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webmanifest": "application/manifest+json",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "text/xml",
};

export interface LiveAddress {
  /** A name that can't be guessed, so that websites and other programs can't read the project. */
  readonly host: string;
  readonly port: number;
}

/**
 * Shows a folder's web pages to the browser, and tells the pages when a file
 * they use has changed. Files that are open in the editor are served as they
 * are there, saved or not.
 */
export class LiveServer {
  private readonly server: Server;
  private readonly pages = new Set<ServerResponse>();
  /** What the pages asked for, with the version they got. Undefined: there was no such file. */
  private readonly served = new Map<string, string | undefined>();
  /** Goes up with every change, and never repeats after a restart. */
  private revision = Date.now();
  private port = 0;
  private pageServedAt = 0;
  private frozenCheck: NodeJS.Timeout | undefined;

  constructor(
    readonly root: string,
    /** The text of a file that's open in the editor. */
    private readonly openText: (path: string) => string | undefined,
    /** The page was told to reload and didn't: probably an endless loop, which half-typed code easily has. */
    private readonly onFrozen: () => void,
    readonly host = `live-${randomBytes(8).toString("hex")}.localhost`,
  ) {
    this.server = createServer((request, response) => {
      this.answer(request, response).catch((error: unknown) => {
        console.error("Codepad: the live browser couldn't show a file", error);
        if (!response.headersSent) {
          response.writeHead(500);
        }
        response.end();
      });
    });
  }

  get origin(): string {
    return `http://${this.host}:${this.port}`;
  }

  get address(): LiveAddress {
    return { host: this.host, port: this.port };
  }

  /** Uses the given port if it's free, so that a page from before a restart works again. */
  async start(port = 0): Promise<void> {
    const listen = (wanted: number) =>
      new Promise<void>((resolve, reject) => {
        this.server.once("error", reject);
        this.server.listen(wanted, "127.0.0.1", () => {
          this.server.off("error", reject);
          resolve();
        });
      });
    await listen(port).catch((error: unknown) => {
      if (port === 0) {
        throw error;
      }
      return listen(0);
    });
    const address = this.server.address();
    this.port = typeof address === "object" && address ? address.port : 0;
  }

  dispose(): void {
    clearTimeout(this.frozenCheck);
    this.server.close();
    this.server.closeAllConnections();
  }

  contains(path: string): boolean {
    return segmentsWithin(this.root, path) !== undefined;
  }

  urlFor(path: string): string {
    const segments = segmentsWithin(this.root, path) ?? [];
    return `${this.origin}/${segments.map(encodeURIComponent).join("/")}`;
  }

  /** Call when a file may have changed. Pages only hear of it if they use the file and it's really different. */
  async fileChanged(path: string): Promise<void> {
    const key = keyOf(path);
    if (!this.served.has(key)) {
      return;
    }
    const version = await this.versionOf(path);
    if (!this.served.has(key) || this.served.get(key) === version) {
      return;
    }
    this.served.set(key, version);
    this.revision++;
    const isStylesheet = extname(path).toLowerCase() === ".css" && version !== undefined;
    const message = isStylesheet ? { stylesheet: new URL(this.urlFor(path)).pathname } : {};
    for (const page of this.pages) {
      this.send(page, message);
    }
    if (!isStylesheet) {
      this.checkReload();
    }
  }

  private checkReload(): void {
    const askedAt = performance.now();
    this.frozenCheck ??= setTimeout(() => {
      this.frozenCheck = undefined;
      if (this.pageServedAt < askedAt) {
        this.onFrozen();
      }
    }, FROZEN_AFTER_MS);
  }

  private send(page: ServerResponse, message: object): void {
    page.write(`id: ${this.revision}\ndata: ${JSON.stringify(message)}\n\n`);
  }

  private async versionOf(path: string): Promise<string | undefined> {
    const text = this.openText(path);
    if (text !== undefined) {
      return hash(Buffer.from(text));
    }
    try {
      const stats = await fs.stat(path);
      if (!stats.isFile()) {
        return undefined;
      }
      return stats.size > MAX_HASHED_BYTES ? `${stats.mtimeMs}:${stats.size}` : hash(await fs.readFile(path));
    } catch {
      return undefined;
    }
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    if (request.headers.host !== `${this.host}:${this.port}`) {
      response.writeHead(403).end();
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    const url = new URL(request.url ?? "/", this.origin);
    if (url.pathname === `${INTERNAL}client.js`) {
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(clientScript(url.searchParams.get("v") ?? ""));
    } else if (url.pathname === `${INTERNAL}events`) {
      this.connect(request, response, url);
    } else {
      await this.serveFile(request, response, url);
    }
  }

  private connect(request: IncomingMessage, response: ServerResponse, url: URL): void {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write("retry: 1000\n\n");
    this.pages.add(response);
    response.on("close", () => this.pages.delete(response));
    // Something changed between loading the page and now.
    if ((request.headers["last-event-id"] ?? url.searchParams.get("v")) !== String(this.revision)) {
      this.send(response, {});
    }
  }

  private async serveFile(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (request.headers["sec-fetch-dest"] === "document") {
      this.pageServedAt = performance.now();
    }
    // Before reading, so that a change made meanwhile isn't missed.
    const { revision } = this;
    let path = this.pathFor(url.pathname);
    if (path === undefined) {
      response.writeHead(404).end();
      return;
    }
    const isFolder = await fs.stat(path).then((stats) => stats.isDirectory(), () => false);
    if (isFolder && !url.pathname.endsWith("/")) {
      // Not url.pathname as it is: "//example.com" would lead to another site.
      response.writeHead(302, { Location: `${new URL(this.urlFor(path)).pathname}/${url.search}` }).end();
      return;
    }
    if (isFolder) {
      path = join(path, "index.html");
    }
    // A link may lead out of the project, or to a hidden file.
    const [realRoot, realPath] = await Promise.all([this.root, path].map((each) => fs.realpath(each).catch(() => undefined)));
    if (realPath !== undefined && (realRoot === undefined || !isPublic(segmentsWithin(realRoot, realPath)))) {
      response.writeHead(404).end();
      return;
    }

    const key = keyOf(path);
    const type = CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
    const text = this.openText(path);
    const stats = text === undefined ? await fs.stat(path).catch(() => undefined) : undefined;
    if (text === undefined && !stats?.isFile()) {
      this.served.set(key, undefined);
      // Loads by itself once the file exists.
      const page = `<!DOCTYPE html><title>Not found</title><p style="font: 16px sans-serif">There is no ${escapeHtml(decodeURIComponent(url.pathname))} in this project yet.</p>`;
      response.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : withClient(Buffer.from(page), revision));
      return;
    }
    if (stats && stats.size > MAX_HASHED_BYTES) {
      this.served.set(key, `${stats.mtimeMs}:${stats.size}`);
      sendBigFile(request, response, path, stats.size, type);
      return;
    }

    const content = text === undefined ? await fs.readFile(path) : Buffer.from(text);
    this.served.set(key, hash(content));
    const body = type === "text/html" ? withClient(content, revision) : content;
    const isText = /^text\/|json$|xml$/.test(type);
    sendBytes(request, response, body, isText && isUtf8(content) ? `${type}; charset=utf-8` : type);
  }

  /** The file an address stands for, unless it's outside the folder or hidden, such as .env and .git. */
  private pathFor(pathname: string): string | undefined {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return undefined;
    }
    // On Windows, "\" separates folders and ":" leads to other streams of a file.
    if (decoded.includes("\0") || (process.platform === "win32" && /[\\:]/.test(decoded))) {
      return undefined;
    }
    const path = join(this.root, decoded);
    return isPublic(segmentsWithin(this.root, path)) ? path : undefined;
  }
}

/** Windows doesn't tell capitals in file names apart. */
export function keyOf(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function segmentsWithin(root: string, path: string): string[] | undefined {
  const inside = relative(root, path);
  const segments = inside.split(sep).filter((segment) => segment !== "");
  return isAbsolute(inside) || segments[0] === ".." ? undefined : segments;
}

function isPublic(segments: readonly string[] | undefined): boolean {
  return segments?.every((segment) => !segment.startsWith(".") || segment === ".well-known") ?? false;
}

function hash(content: Buffer): string {
  return createHash("sha1").update(content).digest("hex");
}

function isUtf8(content: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(content);
    return true;
  } catch {
    return false;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);
}

/**
 * Adds the script that listens for changes. It goes first, since a comment or
 * tag that's still being typed would swallow anything after it, but after the
 * doctype, which only counts at the start.
 */
export function withClient(html: Buffer, revision: number): Buffer {
  // One character for each byte, so that text in any encoding stays as it is.
  const text = html.toString("latin1");
  const start = /^(?:\xef\xbb\xbf)?(?:\s|<!--[^]*?-->)*<!doctype[^>]*>/i.exec(text)?.[0].length ?? (text.startsWith("\xef\xbb\xbf") ? 3 : 0);
  const script = `<script src="${INTERNAL}client.js?v=${revision}"></script>`;
  return Buffer.from(text.slice(0, start) + script + text.slice(start), "latin1");
}

/** What part of a file is asked for: players need this to skip through a video. */
function rangeOf(request: IncomingMessage, size: number): { start: number; end: number } | undefined {
  const [, from = "", to = ""] = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "") ?? [];
  if (from === "" && to === "") {
    return undefined;
  }
  const start = from === "" ? Math.max(0, size - Number(to)) : Number(from);
  const end = from === "" || to === "" ? size - 1 : Math.min(Number(to), size - 1);
  return start <= end ? { start, end } : undefined;
}

function sendHead(request: IncomingMessage, response: ServerResponse, size: number, type: string): { start: number; end: number } | undefined {
  const range = rangeOf(request, size);
  response.writeHead(range ? 206 : 200, {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Content-Length": range ? range.end - range.start + 1 : size,
    ...(range && { "Content-Range": `bytes ${range.start}-${range.end}/${size}` }),
  });
  return range;
}

function sendBytes(request: IncomingMessage, response: ServerResponse, body: Buffer, type: string): void {
  const range = sendHead(request, response, body.length, type);
  response.end(request.method === "HEAD" ? undefined : range ? body.subarray(range.start, range.end + 1) : body);
}

function sendBigFile(request: IncomingMessage, response: ServerResponse, path: string, size: number, type: string): void {
  const range = sendHead(request, response, size, type);
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  const stream = createReadStream(path, range);
  stream.on("error", () => response.destroy());
  response.on("close", () => stream.destroy());
  stream.pipe(response);
}

/** Runs in the page. Stylesheets are swapped in place; for anything else the page reloads, and the browser keeps its scroll position. */
function clientScript(revision: string): string {
  return `(() => {
  document.currentScript.remove();
  const events = new EventSource(new URL('${INTERNAL}events?v=${/^\d+$/.test(revision) ? revision : ""}', location.origin));
  let count = 0;
  events.onmessage = ({ data }) => {
    const { stylesheet } = JSON.parse(data);
    const links = [...document.querySelectorAll('link[rel~="stylesheet"]')].filter((link) => {
      const url = new URL(link.href, location.href);
      return url.origin === location.origin && url.pathname === stylesheet && !link.dataset.codepadOld;
    });
    if (!stylesheet || links.length === 0) {
      location.reload();
      return;
    }
    for (const link of links) {
      const url = new URL(link.href);
      url.searchParams.set('codepad', ++count);
      const next = link.cloneNode();
      next.href = url.href;
      // Until the new one is in, so that the page doesn't flash without styles.
      link.dataset.codepadOld = 'true';
      next.onload = next.onerror = () => link.remove();
      link.after(next);
    }
  };
})();
`;
}
