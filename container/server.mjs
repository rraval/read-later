// Minimal HTTP server (no deps) that turns a page into an EPUB with percollate.
// POST /convert {"url": "..."}       -> 200 application/epub+zip, X-Filename header.
// POST /convert-mhtml <raw .mhtml>   -> same, for a Chrome single-file capture.
// Status codes tell the Worker how to treat a failure: 400 bad/blocked request,
// 422 unconvertible input (permanent, drop it), 500 transient (retry).
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { extensionForMime, parseMhtml, rewriteReferences } from "./mhtml.mjs";

const execFileP = promisify(execFile);
const PORT = 8080;
const CONVERT_TIMEOUT_MS = 120000;

// Defense-in-depth copy of the Worker's isAllowedTarget (src/index.js): the
// container is only reachable via the Worker, but this guarantees it never
// fetches a private/loopback/link-local address even if called directly. Kept in
// sync by hand — the container image can't import from src/.
function isAllowedTarget(urlString) {
  let u;
  try {
    u = new URL(urlString);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return false;

  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const oct = v4.slice(1).map(Number);
    if (oct.some((n) => n > 255)) return false;
    const [a, b] = oct;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 192 && b === 168) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    return true;
  }
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return false;
    if (host.startsWith("fc") || host.startsWith("fd")) return false;
    if (host.startsWith("fe80")) return false;
    return true;
  }
  return true;
}

// Run percollate in a fresh temp dir and return the EPUB it writes there.
// `prepare(dir)` returns the input arguments (a URL, or a local file it wrote).
async function percollate(prepare) {
  const dir = await mkdtemp(join(tmpdir(), "epub-"));
  try {
    // No -o: percollate names the file after the article title, which we reuse
    // as the Drive filename. --no-sandbox is required to run Chromium as root.
    await execFileP("percollate", ["epub", "--no-sandbox", ...(await prepare(dir))], {
      cwd: dir,
      timeout: CONVERT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    const epubs = (await readdir(dir)).filter((f) => f.toLowerCase().endsWith(".epub"));
    if (epubs.length === 0) throw new Error("percollate produced no .epub");
    const filename = epubs[0];
    const bytes = await readFile(join(dir, filename));
    return { filename, bytes };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function convertUrl(url) {
  return percollate(() => [url]);
}

// percollate reads the extracted HTML from a local file, but its EPUB step
// fetches every image over HTTP (node-fetch can't read file paths), so the
// capture's images are served from memory on an ephemeral localhost port for
// the duration of the run. Images the capture doesn't contain keep their
// original remote URLs and are fetched best-effort, exactly like the URL flow.
async function convertMhtml(input) {
  const { rootHtml, rootLocation, assets } = parseMhtml(input);

  // Lookup is by exact registered path only: request URLs never touch the
  // filesystem.
  const served = new Map();
  const images = createServer((req, res) => {
    const asset = served.get(req.url);
    if (!asset) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": asset.mime, "content-length": asset.bytes.length });
    res.end(asset.bytes);
  });
  await new Promise((done) => images.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${images.address().port}`;

  try {
    const replacements = assets.map((asset, i) => {
      const path = `/${i}${extensionForMime(asset.mime)}`;
      served.set(path, asset);
      return { from: asset.location, to: origin + path };
    });
    return await percollate(async (dir) => {
      const file = join(dir, "index.html");
      await writeFile(file, rewriteReferences(rootHtml, replacements));
      // --url makes the original page the base URL (relative links, byline).
      return isAllowedTarget(rootLocation) ? ["--url", rootLocation, file] : [file];
    });
  } finally {
    images.close();
  }
}

// Run a conversion and write its outcome as the HTTP response.
async function respond(res, conversion) {
  try {
    const { filename, bytes } = await conversion;
    res.writeHead(200, {
      "content-type": "application/epub+zip",
      "x-filename": encodeURIComponent(filename),
      "content-length": bytes.length,
    });
    res.end(bytes);
  } catch (err) {
    console.error(err);
    // A timeout / killed process may be transient (huge page, OOM) -> 500 so
    // the queue retries. Anything else (unreadable page, no EPUB produced) is
    // permanent for this input -> 422 so the queue drops it after logging.
    const transient = err && (err.killed || err.signal || err.code === "ETIMEDOUT");
    res.writeHead(transient ? 500 : 422, { "content-type": "text/plain" });
    res.end(String((err && err.message) || err));
  }
}

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200).end("ok");
    return;
  }
  if (req.method === "POST" && req.url === "/convert") {
    let url;
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      url = JSON.parse(body || "{}").url;
    } catch {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("invalid JSON body");
      return;
    }
    if (!isAllowedTarget(url)) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("invalid or disallowed url");
      return;
    }
    await respond(res, convertUrl(url));
    return;
  }
  if (req.method === "POST" && req.url === "/convert-mhtml") {
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      return; // upload aborted: nobody left to answer
    }
    await respond(res, convertMhtml(Buffer.concat(chunks)));
    return;
  }
  res.writeHead(404).end("not found");
});

server.listen(PORT, () => console.log(`percollate container listening on :${PORT}`));
