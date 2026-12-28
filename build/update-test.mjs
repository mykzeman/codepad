// Installs Codepad, offers it an update, and checks that it says so, installs
// it and starts again. Windows only, and not as administrator, since Codepad
// doesn't update itself then. Needs playwright.
//
// The update is the same installer under a higher version number, served from
// this computer. The installed copy is changed to look for updates here, and
// the update puts that file back, which shows that it was really installed.
//
// Usage: node update-test.mjs <CodepadUserSetup.exe> <screenshot folder>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [setup, screenshotDir] = process.argv.slice(2).map((path) => resolve(path));
mkdirSync(screenshotDir, { recursive: true });

// Started on behalf of another user, these can still point at the first one's.
const home = userInfo().homedir;
const local = join(home, "AppData", "Local");
const temp = join(local, "Temp");
mkdirSync(temp, { recursive: true });
Object.assign(process.env, {
  USERNAME: userInfo().username,
  USERPROFILE: home,
  APPDATA: join(home, "AppData", "Roaming"),
  LOCALAPPDATA: local,
  TEMP: temp,
  TMP: temp,
});
delete process.env.NODE_OPTIONS;
const { _electron } = await import("playwright");

const step = (text) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);
const processes = () => [
  ...execFileSync("tasklist", ["/FI", "IMAGENAME eq Codepad.exe", "/FO", "CSV", "/NH"], { encoding: "utf8" }).matchAll(/^"Codepad\.exe","(\d+)"/gim),
].map((match) => match[1]);

step(`Installing Codepad for ${home}`);
execFileSync(setup, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/MERGETASKS=!runcode"], { timeout: 600_000 });
const folder = join(local, "Programs", "Codepad");
const productFile = join(folder, "resources", "app", "product.json");
const product = JSON.parse(readFileSync(productFile, "utf8"));
// VSCodium's own feed would replace Codepad with VSCodium.
assert.match(product.updateUrl, /^https:\/\/raw\.githubusercontent\.com\/mykzeman\/codepad\//);
assert.match(product.downloadUrl, /^https:\/\/github\.com\/mykzeman\/codepad\//);
const { version } = JSON.parse(readFileSync(join(folder, "resources", "app", "package.json"), "utf8"));
const newer = version.replace(/^(\d+\.\d+\.)(\d+).*/, (_, start, patch) => `${start}${Number(patch) + 1}`);

const server = createServer((request, response) => {
  step(`Codepad asked for ${request.url}`);
  if (request.url === "/setup.exe") {
    response.setHeader("Content-Length", statSync(setup).size);
    createReadStream(setup).pipe(response);
    return;
  }
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(request.url === "/stable/win32/x64/user/latest.json" ? {
    url: `http://127.0.0.1:${server.address().port}/setup.exe`,
    name: newer,
    version: createHash("sha1").update(newer).digest("hex"),
    productVersion: `${newer}.0`,
    timestamp: String(Date.now()),
    sha256hash: createHash("sha256").update(readFileSync(setup)).digest("hex"),
  } : {}));
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
writeFileSync(productFile, JSON.stringify({ ...product, updateUrl: `http://127.0.0.1:${server.address().port}` }));

step(`Starting Codepad ${version}, with ${newer} on offer`);
let before = [];
const app = await _electron.launch({ executablePath: join(folder, "Codepad.exe"), args: ["--disable-gpu"], timeout: 120_000 });
try {
  const window = await app.firstWindow({ timeout: 120_000 });
  try {
    const notice = window.locator(".notification-list-item", { hasText: "A new version of Codepad is ready" });
    await notice.waitFor({ timeout: 480_000 });
    step("Codepad says that there is an update");
    await window.screenshot({ path: join(screenshotDir, "update.png") });
    before = processes();
    assert.ok(before.length > 0);
    const closed = app.waitForEvent("close", { timeout: 60_000 });
    await notice.getByRole("button", { name: "Restart Now" }).click();
    await closed;
  } catch (error) {
    await window.screenshot({ path: join(screenshotDir, "failed.png") }).catch(() => {});
    throw error;
  }

  step("Codepad closed to update");
  const installed = () => {
    try {
      return JSON.parse(readFileSync(productFile, "utf8")).updateUrl === product.updateUrl;
    } catch {
      return false; // halfway through being replaced
    }
  };
  const restarted = () => processes().some((id) => !before.includes(id));
  const end = Date.now() + 300_000;
  while (!(installed() && restarted()) && Date.now() < end) {
    await sleep(1000);
  }
  assert.ok(installed(), "the update wasn't installed");
  assert.ok(restarted(), "Codepad didn't start again");
  step("Codepad told about the update, installed it and started again.");
} finally {
  // Whatever is left running would keep this from ending.
  try {
    execFileSync("taskkill", ["/F", "/IM", "Codepad.exe"], { stdio: "ignore" });
  } catch {
    // Nothing was.
  }
  server.close();
}
process.exit(0);
