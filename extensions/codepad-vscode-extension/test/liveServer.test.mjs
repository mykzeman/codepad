import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/liveServer.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
const { LiveServer, withClient } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

const base = mkdtempSync(join(tmpdir(), "codepad-live-"));
const root = join(base, "site");
mkdirSync(join(root, "sub folder"), { recursive: true });
writeFileSync(join(base, "secret.txt"), "outside");
writeFileSync(join(root, ".env"), "PASSWORD=1");
writeFileSync(join(root, "index.html"), "<!DOCTYPE html><p>saved</p>");
writeFileSync(join(root, "style.css"), "p { color: red }");
writeFileSync(join(root, "sub folder", "index.html"), "<p>sub</p>");

const open = new Map();
let frozen = 0;
const server = new LiveServer(root, (path) => open.get(path), () => frozen++);
await server.start();
test.after(() => server.dispose());

// Not fetch(), which can't set the Host header.
function send(path, { headers = {}, method = "GET" } = {}) {
  const { host, port } = server.address;
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, method, headers: { Host: `${host}:${port}`, ...headers } }, resolve).on("error", reject).end();
  });
}
async function get(path, options) {
  const response = await send(path, options);
  response.setEncoding("utf8");
  let body = "";
  for await (const chunk of response) {
    body += chunk;
  }
  return { status: response.statusCode, headers: response.headers, body };
}
/** Listens like a page does. next() gives the following message, or undefined if there's none. */
async function listen(revision) {
  const response = await send(`/__codepad/events?v=${revision}`);
  response.setEncoding("utf8");
  let text = "";
  response.on("data", (chunk) => (text += chunk));
  let seen = 0;
  const next = async () => {
    for (let tries = 0; tries < 15; tries++) {
      const messages = [...text.matchAll(/^data: (.*)$/gm)];
      if (messages.length > seen) {
        return JSON.parse(messages[seen++][1]);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return undefined;
  };
  return { next, close: () => response.destroy() };
}
const revisionIn = (html) => /client\.js\?v=(\d+)/.exec(html)[1];

test("shows unsaved text, and tells the page when it changes", async () => {
  const page = await get("/index.html");
  assert.match(page.body, /^<!DOCTYPE html><script[^>]*><\/script><p>saved<\/p>$/);
  await get("/style.css");
  const events = await listen(revisionIn(page.body));
  assert.equal(await events.next(), undefined, "nothing has changed yet");

  open.set(join(root, "index.html"), "<p>typed é</p>");
  await server.fileChanged(join(root, "index.html"));
  assert.deepEqual(await events.next(), {});
  const typed = await get("/index.html");
  assert.match(typed.body, /typed é/);
  assert.equal(typed.headers["content-type"], "text/html; charset=utf-8");

  // Saving what's already shown.
  writeFileSync(join(root, "index.html"), "<p>typed é</p>");
  open.clear();
  await server.fileChanged(join(root, "index.html"));
  assert.equal(await events.next(), undefined);

  open.set(join(root, "style.css"), "p { color: blue }");
  await server.fileChanged(join(root, "style.css"));
  assert.deepEqual(await events.next(), { stylesheet: "/style.css" });

  // The page doesn't use this one.
  await server.fileChanged(join(root, "sub folder", "index.html"));
  assert.equal(await events.next(), undefined);
  events.close();
});

test("notices a page that doesn't reload", async () => {
  const change = async () => {
    open.set(join(root, "index.html"), `<p>${Math.random()}</p>`);
    await server.fileChanged(join(root, "index.html"));
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 3100));
  await wait(); // For the check of the test before this one.
  frozen = 0;
  await change();
  await get("/index.html", { headers: { "Sec-Fetch-Dest": "document" } });
  await wait();
  assert.equal(frozen, 0);
  await change();
  await wait();
  assert.equal(frozen, 1);
  open.clear();
});

test("a page that missed a change is told when it connects", async () => {
  const events = await listen("1");
  assert.deepEqual(await events.next(), {});
  events.close();
});

test("a file that was missing shows up once it's made", async () => {
  const missing = await get("/new.html");
  assert.equal(missing.status, 404);
  const events = await listen(revisionIn(missing.body));
  writeFileSync(join(root, "new.html"), "<p>new</p>");
  await server.fileChanged(join(root, "new.html"));
  assert.deepEqual(await events.next(), {});
  assert.match((await get("/new.html")).body, /new/);
  events.close();
});

test("folders show their index.html", async () => {
  const redirect = await get("/sub%20folder?a=1");
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, "/sub%20folder/?a=1");
  assert.match((await get("/sub%20folder/")).body, /sub/);
  assert.equal(server.urlFor(join(root, "sub folder", "index.html")), `${server.origin}/sub%20folder/index.html`);
});

test("only gives out the project's own files, and only to its own pages", async () => {
  for (const path of ["/.env", "/%2eenv", "/../secret.txt", "/..%2fsecret.txt", "/sub%20folder/..%2f..%2fsecret.txt", "/%00", "/%"]) {
    const { status, body } = await get(path);
    assert.equal(status, 404, path);
    assert.doesNotMatch(body, /outside|PASSWORD/);
  }
  const { port } = server.address;
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `evil.example:${port}`]) {
    assert.equal((await get("/index.html", { headers: { Host: host } })).status, 403, host);
  }
  assert.equal((await get("/index.html", { method: "POST" })).status, 405);
});

test("doesn't follow links out of the project", { skip: process.platform === "win32" }, async () => {
  symlinkSync(join(base, "secret.txt"), join(root, "link.txt"));
  symlinkSync(join(root, ".env"), join(root, "env.txt"));
  assert.equal((await get("/link.txt")).status, 404);
  assert.equal((await get("/env.txt")).status, 404);
});

test("sends the part of a file that a player asks for", async () => {
  const part = await get("/style.css", { headers: { Range: "bytes=0-0" } });
  assert.equal(part.status, 206);
  assert.equal(part.body, "p");
});

test("the script goes where unfinished HTML can't swallow it", () => {
  const add = (html) => withClient(Buffer.from(html, "latin1"), 7).toString("latin1").replace(/<script.*?<\/script>/, "|");
  assert.equal(add("<!-- hi -->\n<!doctype html>\n<!-- unfinished"), "<!-- hi -->\n<!doctype html>|\n<!-- unfinished");
  assert.equal(add("<p>\xe9"), "|<p>\xe9");
  assert.equal(add("\xef\xbb\xbf<p>"), "\xef\xbb\xbf|<p>");
});
