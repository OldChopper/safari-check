// Local reverse proxy in front of a deployed build, for Apple WebKit checks (run.mjs).
// Every HTML response gets harness.js as the first thing in <head>; everything else is passed
// through byte for byte, Range requests included — Safari will not play a <video> without them.
// The harness talks back on /__qa/*: `plan` (settings), `shot` (the host takes a screenshot with
// SHOT_CMD before answering, so the page waits for it), `report` (saved as JSON; the answer names the
// next route or null once the plan is done). With `plan.theme: "day"` every page is opened in day mode:
// the choice is put into localStorage ahead of the site's own boot script, as a returning visitor has it.
// Usage (standalone): node proxy.mjs --target <origin> [--port 8123]
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROUTES = ["/"];
const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "upgrade"]);

export async function startProxy({ target, port = 8123, outDir, shotCmd = null, routes = ROUTES, plan = {} }) {
  const harness = await readFile(path.join(HERE, "harness.js"), "utf8");
  await mkdir(outDir, { recursive: true });
  const seen = new Set();
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));
  let shotN = 0;
  const preset = plan.theme === "day" ? `<script>try{localStorage.setItem("yz_theme","day")}catch(e){}</script>` : "";
  const mediaLog = [];

  const body = (req) => new Promise((r) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => r(Buffer.concat(c))); });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      if (url.pathname === "/__qa/harness.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }).end(harness);
        return;
      }
      if (url.pathname === "/__qa/plan") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ shots: !!shotCmd, ...plan }));
        return;
      }
      if (url.pathname === "/__qa/shot") {
        const name = (url.searchParams.get("name") || `shot-${shotN}`).replace(/[^\w.-]+/g, "_");
        shotN++;
        if (shotCmd) {
          const file = path.join(outDir, name + ".png");
          const [cmd, ...args] = shotCmd.map((a) => a.replace("{file}", file));
          await new Promise((r) => execFile(cmd, args, { timeout: 15000 }, () => r()));
        }
        res.writeHead(204).end();
        return;
      }
      if (url.pathname === "/__qa/report") {
        const slug = (url.searchParams.get("slug") || "page").replace(/[^\w.-]+/g, "_");
        await writeFile(path.join(outDir, slug + ".json"), await body(req));
        seen.add(slug);
        const route = routes.find((r) => {
          const s = r === "/" ? "home" : r.replace(/^\/|\/$/g, "").replace(/\//g, "-");
          return !seen.has(s);
        }) ?? null;
        console.log(`  report ${slug}${route ? " → next " + route : " · plan done"}`);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ next: route }));
        if (!route) {
          await writeFile(path.join(outDir, "_media-requests.json"), JSON.stringify(mediaLog, null, 1));
          resolveDone();
        }
        return;
      }

      const headers = {};
      for (const k of ["range", "accept", "accept-language", "user-agent", "if-none-match", "if-modified-since"]) {
        if (req.headers[k]) headers[k] = req.headers[k];
      }
      // identity: the body arrives as sent, so the upstream content-length stays true when streamed.
      headers["accept-encoding"] = "identity";
      const up = await fetch(target + url.pathname + url.search, { headers, redirect: "manual" });
      const out = {};
      up.headers.forEach((v, k) => { if (!HOP.has(k) || k === "content-length") out[k] = v; });
      if (out.location) out.location = out.location.replace(target, "");
      const type = up.headers.get("content-type") || "";
      if (type.includes("text/html")) {
        const html = (await up.text()).replace(/<head([^>]*)>/i, `<head$1>${preset}<script src="/__qa/harness.js"></script>`);
        const buf = Buffer.from(html);
        out["cache-control"] = "no-store";
        out["content-length"] = String(buf.length);
        delete out.etag;
        res.writeHead(up.status, out).end(req.method === "HEAD" ? undefined : buf);
        return;
      }
      // Every video request, with what was asked and what came back: the evidence for byte ranges.
      if (/\.(mp4|webm)$/.test(url.pathname) && mediaLog.length < 400) {
        mediaLog.push({ path: url.pathname, range: req.headers.range || null, status: up.status, contentRange: up.headers.get("content-range") });
      }
      // Everything else is streamed. Buffering a whole response first held the 7.9 MB intro back
      // from Safari until the last byte had arrived, and the intro ran 19 s instead of 10.
      res.writeHead(up.status, out);
      if (req.method === "HEAD" || !up.body) { res.end(); return; }
      const stream = Readable.fromWeb(up.body);
      res.on("close", () => stream.destroy());
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    } catch (e) {
      console.error("proxy", req.url, e.message);
      if (!res.headersSent) res.writeHead(502).end(String(e));
    }
  });
  await new Promise((r) => server.listen(port, "0.0.0.0", r));
  return { url: `http://localhost:${port}`, done, close: () => new Promise((r) => server.close(r)) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const a = process.argv.slice(2);
  const arg = (n, d) => (a.includes(n) ? a[a.indexOf(n) + 1] : d);
  const p = await startProxy({
    target: arg("--target", "").replace(/\/+$/, ""),
    port: Number(arg("--port", 8123)),
    outDir: arg("--out", "out/local"),
  });
  console.log(`proxy on ${p.url}`);
}
