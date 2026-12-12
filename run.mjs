// Real Apple WebKit check: the deployed site in iOS Simulator Safari and in macOS Safari, driven by
// harness.js through proxy.mjs, with a screen recording and section stills per device. Runs on a
// macOS host (.github/workflows/check.yml). `--playwright chromium|webkit` runs the same
// harness locally, to debug the harness itself — it is not a Safari result.
//
// The Simulator runs iOS's own WebKit and JavaScriptCore, so what it answers is rendering, API and
// media behaviour: errors, a video that never paints, a pin that jumps, layout at each phone size.
// It runs on the Mac's CPU and GPU, so its frame times are not an iPhone's and are not a verdict.
//
// Usage: node run.mjs --target <origin> [--ios "iPhone SE,iPhone 17 Pro Max,iPad Air"]
//        [--safari] [--playwright chromium|webkit] [--out out] [--stills first|all|none]
//        [--routes /a/,/b/]   the pages to open, in that order (default: the home page)
//        [--theme day]   open every page in day mode and press the day / night switch there and back
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { startProxy, ROUTES } from "./proxy.mjs";

const a = process.argv.slice(2);
const arg = (n, d) => (a.includes(n) ? a[a.indexOf(n) + 1] : d);
const TARGET = arg("--target", "").replace(/\/+$/, "");
if (!TARGET) { console.error("run.mjs: --target <origin> is required"); process.exit(2); }
const OUT = arg("--out", "out");
const IOS = (arg("--ios", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const SAFARI = a.includes("--safari");
const PW = arg("--playwright", null);
const STILLS = arg("--stills", "first");
// The home page unless a run names its own pages.
const ASKED = (arg("--routes", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const RUN_ROUTES = ASKED.length ? ASKED.map((r) => (r.startsWith("/") ? r : "/" + r)) : ROUTES;
const THEME = arg("--theme", "") === "day" ? "day" : null;
const PAGE_TIMEOUT = Number(arg("--timeout", 420)) * 1000;
const PORT = 8123;

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", ...opts });
const shAsync = (cmd, args) => new Promise((r) => execFile(cmd, args, { timeout: 60000 }, (e, so, se) => r({ e, so, se })));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const firstLine = (s) => String(s).trim().split(/\r?\n/)[0];
const slugOf = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

async function withProxy(label, shotCmd, stills, openFn, closeFn) {
  const dir = path.join(OUT, slugOf(label));
  await mkdir(dir, { recursive: true });
  const proxy = await startProxy({ target: TARGET, port: PORT, outDir: dir, shotCmd, routes: RUN_ROUTES, plan: THEME ? { stills, theme: THEME } : { stills } });
  console.log(`\n== ${label}  (${TARGET} via ${proxy.url})`);
  const t0 = Date.now();
  let timedOut = false;
  try {
    await openFn(proxy.url + RUN_ROUTES[0]);
    await Promise.race([proxy.done, sleep(PAGE_TIMEOUT).then(() => { timedOut = true; })]);
  } finally {
    await closeFn?.();
    await proxy.close();
  }
  const secs = Math.round((Date.now() - t0) / 1000);
  console.log(`   ${timedOut ? "TIMED OUT" : "done"} in ${secs}s`);
  await writeFile(path.join(dir, "_run.json"), JSON.stringify({ label, target: TARGET, secs, timedOut }, null, 1));
  return dir;
}

// ---- iOS Simulator -------------------------------------------------------------------------------
function pickDevices(wanted) {
  const list = JSON.parse(sh("xcrun", ["simctl", "list", "devices", "available", "-j"]));
  const runtimes = Object.keys(list.devices).filter((k) => /iOS/.test(k)).sort((x, y) => {
    const v = (s) => s.match(/iOS-(\d+)-(\d+)/)?.slice(1).map(Number) ?? [0, 0];
    const [a1, a2] = v(x); const [b1, b2] = v(y);
    return b1 - a1 || b2 - a2;
  });
  const out = [];
  for (const w of wanted) {
    const re = new RegExp(w.replace(/[()]/g, "\\$&"), "i");
    let hit = null;
    for (const rt of runtimes) {
      // Prefer the highest-numbered model among those matching, inside the newest runtime.
      const m = list.devices[rt].filter((d) => re.test(d.name)).sort((p, q) => q.name.localeCompare(p.name, "en", { numeric: true }));
      if (m.length) { hit = { ...m[0], runtime: rt.split(".").pop() }; break; }
    }
    if (!hit) hit = createDevice(re, runtimes[0]);
    if (hit) out.push(hit); else console.log(`   no simulator matches "${w}"`);
  }
  return out;
}

/** A model the image ships a device type for but no device (Xcode 26: no iPhone SE preinstalled). */
function createDevice(re, runtime) {
  if (!runtime) return null;
  const types = JSON.parse(sh("xcrun", ["simctl", "list", "devicetypes", "-j"])).devicetypes
    .filter((t) => re.test(t.name))
    .sort((p, q) => q.name.localeCompare(p.name, "en", { numeric: true }));
  for (const t of types) {
    try {
      const udid = sh("xcrun", ["simctl", "create", t.name, t.identifier, runtime]).trim();
      console.log(`   created ${t.name} on ${runtime.split(".").pop()} (${udid})`);
      return { name: t.name, udid, runtime: runtime.split(".").pop() };
    } catch (e) {
      console.log(`   cannot create ${t.name} on ${runtime}: ${firstLine(e.stderr || e.message)}`);
    }
  }
  return null;
}

/** Simulator and screen recordings are hundreds of MB; the artifact keeps a 1080p-bounded HEVC copy. */
async function shrink(file) {
  const out = file.replace(/\.(mp4|mov)$/, "-small.mp4");
  const r = await shAsync("avconvert", ["--source", file, "--output", out, "--preset", "PresetHEVC1920x1080", "--replace"]);
  if (r.e) { console.log(`   avconvert failed, keeping ${path.basename(file)}: ${firstLine(r.se || r.e.message)}`); return; }
  await shAsync("rm", ["-f", file]);
}

async function runIos(dev, stills, record) {
  const label = `${dev.name} ${dev.runtime}`;
  console.log(`\nbooting ${label} (${dev.udid})`);
  try { sh("xcrun", ["simctl", "boot", dev.udid]); } catch {}
  sh("xcrun", ["simctl", "bootstatus", dev.udid, "-b"], { timeout: 300000 });
  await sleep(4000);
  let rec = null;
  const dir = path.join(OUT, slugOf(label));
  await mkdir(dir, { recursive: true });
  return withProxy(
    label,
    ["xcrun", "simctl", "io", dev.udid, "screenshot", "--type=png", "{file}"],
    stills,
    async (url) => {
      if (record) rec = spawn("xcrun", ["simctl", "io", dev.udid, "recordVideo", "--codec=hevc", "--force", path.join(dir, "_screen.mp4")], { stdio: "ignore" });
      await sleep(1500);
      // A just-booted device can still time out on openurl (NSPOSIXErrorDomain 60 on the iPad).
      for (let attempt = 1; ; attempt++) {
        const r = await shAsync("xcrun", ["simctl", "openurl", dev.udid, url]);
        if (!r.e) break;
        if (attempt === 5) throw new Error(`openurl failed 5 times: ${firstLine(r.se || r.e.message)}`);
        console.log(`   openurl attempt ${attempt} failed (${firstLine(r.se || r.e.message)}), retrying`);
        await sleep(8000);
      }
    },
    async () => {
      if (rec) { rec.kill("SIGINT"); await new Promise((r) => rec.once("exit", r)); await shrink(path.join(dir, "_screen.mp4")); }
      await shAsync("xcrun", ["simctl", "shutdown", dev.udid]);
    },
  );
}

// ---- macOS Safari --------------------------------------------------------------------------------
async function runSafari(stills) {
  const ver = (() => { try { return sh("defaults", ["read", "/Applications/Safari.app/Contents/Info", "CFBundleShortVersionString"]).trim(); } catch { return "?"; } })();
  // The runner image ships with Reduce Motion on, and Safari then serves the reduced-motion site
  // (the first run measured exactly that). Turn it off for this user and say whether it took.
  for (const [domain, key] of [["com.apple.universalaccess", "reduceMotion"], ["com.apple.Accessibility", "ReduceMotionEnabled"]]) {
    const w = await shAsync("defaults", ["write", domain, key, "-bool", "false"]);
    const rd = await shAsync("defaults", ["read", domain, key]);
    console.log(`   ${domain} ${key}: ${w.e ? "write failed (" + String(w.se).trim() + ")" : "written"}, reads ${String(rd.so || rd.se).trim()}`);
  }
  await shAsync("killall", ["cfprefsd"]);
  const label = `macOS Safari ${ver}`;
  const dir = path.join(OUT, slugOf(label));
  await mkdir(dir, { recursive: true });
  let rec = null;
  return withProxy(
    label,
    ["screencapture", "-x", "-t", "png", "{file}"],
    stills,
    async (url) => {
      rec = spawn("screencapture", ["-v", "-C", "-k", path.join(dir, "_screen.mov")], { stdio: ["pipe", "ignore", "ignore"] });
      await sleep(1000);
      sh("open", ["-a", "Safari", url]);
      await sleep(2500);
      // Full-screen-ish: a 1440-wide window, the desktop breakpoint the design is judged at.
      await shAsync("osascript", ["-e", 'tell application "Safari" to set bounds of front window to {0, 25, 1440, 900}']);
    },
    async () => {
      if (rec) { try { rec.stdin.write("q"); } catch {} rec.kill("SIGINT"); await Promise.race([new Promise((r) => rec.once("exit", r)), sleep(5000)]); await shrink(path.join(dir, "_screen.mov")); }
      await shAsync("osascript", ["-e", 'tell application "Safari" to quit']);
    },
  );
}

// ---- Playwright (local harness debugging) -------------------------------------------------------
async function runPlaywright(engine) {
  const pw = await import("@playwright/test");
  // chromium-mobile: the Android profile — a phone viewport, touch, and 6x CPU through CDP.
  const mobile = engine === "chromium-mobile";
  const name = mobile ? "chromium" : engine;
  const browser = await pw[name].launch(name === "chromium" ? { channel: "chrome" } : {});
  const ctx = engine === "webkit"
    ? await browser.newContext({ ...pw.devices["iPhone 13"] })
    : mobile
      ? await browser.newContext({ ...pw.devices["Pixel 7"] })
      : await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  if (mobile) await (await ctx.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: 6 });
  page.on("console", (m) => { if (m.type() === "error") console.log("   console:", m.text().slice(0, 200)); });
  return withProxy(`playwright ${engine}`, null, "none", (url) => page.goto(url), () => browser.close());
}

// ---- summary -------------------------------------------------------------------------------------
async function summarise(dir) {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json") && !f.startsWith("_"));
  const lines = [];
  for (const f of files.sort()) {
    const r = JSON.parse(await readFile(path.join(dir, f), "utf8"));
    if (r.crashed) { lines.push(`  ${r.route}  HARNESS CRASHED: ${r.crashed}`); continue; }
    const ph = (n) => r.phases?.[n];
    const fmt = (p) => p ? `${p.avgFps}fps p95 ${p.p95ms}ms max ${p.maxMs}ms <45:${p.windowsUnder45} play≤${p.peakPlaying}${p.framesMultiPlaying ? "(" + p.framesMultiPlaying + "f)" : ""}` : "-";
    // A <source> whose src was taken away on purpose (videoSlot, the intro layer) fires `error` on load().
    const errs = (r.errors || []).filter((e) => e.kind !== "console.warn" && !(e.kind === "resource" && /^source\s*$/.test(e.msg)));
    const d = r.domBottom || r.domTop || {};
    lines.push(`  ${r.route.padEnd(24)} down ${fmt(ph("down"))} | up ${fmt(ph("up"))}${ph("intro") ? ` | intro ${fmt(ph("intro"))}` : ""}${ph("flip") ? ` | flip ${fmt(ph("flip"))}` : ""}`);
    if (errs.length) lines.push(`      errors ${errs.length}: ${errs.slice(0, 4).map((e) => e.kind + " " + e.msg.slice(0, 140)).join(" || ")}`);
    if (d.brokenImages?.length) lines.push(`      broken images: ${d.brokenImages.join(", ")}`);
    if (d.zeroSections?.length) lines.push(`      zero-height: ${d.zeroSections.join(", ")}`);
    if (d.horizontalOverflow > 0) lines.push(`      horizontal overflow ${d.horizontalOverflow}px`);
    const vErr = (d.videos || []).filter((v) => v.error);
    if (vErr.length) lines.push(`      video errors: ${vErr.map((v) => v.src + " code " + v.error).join(", ")}`);
    if (r.marks?.length) lines.push(`      ${JSON.stringify(r.marks)}`);
    if (r.theme) {
      const th = r.theme;
      const s = (x) => (x ? `${x.theme} ${x.ground} stored=${x.stored}` : "-");
      // Opened in day, pressed to night, pressed back to day. A browser without color-mix() is not
      // offered the switch (tokens.css): no button there is the designed state, not a failure.
      const none = !th.button && !th.colorMix;
      const ok = th.button && th.boot?.theme === "day" && th.boot?.ground === "rgb(255, 255, 255)" && th.first?.theme === "night" && th.first?.ground === "rgb(0, 0, 0)" && th.second?.theme === "day" && th.second?.ground === "rgb(255, 255, 255)";
      lines.push(`      theme ${none ? "n/a (no color-mix(), no switch)" : ok ? "OK" : "FAILED"}: boot ${s(th.boot)} → ${s(th.first)} → ${s(th.second)} | button=${th.button} viewTransitions=${th.viewTransitions} colorMix=${th.colorMix}${ph("theme") ? " | switch " + fmt(ph("theme")) : ""}`);
    }
    if (r.fonts && !r.fonts.inter) lines.push(`      FONT: Manrope not loaded — ${JSON.stringify(r.fonts.faces)}`);
    const picks = [...new Set((r.media || []).filter((m) => m.ev === "loadedmetadata").map((m) => m.src))];
    if (picks.length) lines.push(`      videos: ${picks.join(", ")}`);
    const fails = (r.media || []).filter((m) => m.ev === "error" || m.err);
    if (fails.length) lines.push(`      media errors: ${fails.map((m) => m.src + " " + m.ev + " " + m.err).join(", ")}`);
    if (r.multiPlaying?.length) lines.push(`      >1 playing: ${JSON.stringify(r.multiPlaying)}`);
    // A scrub clip that never arrived, or whose playhead did not travel, is the failure this line is for.
    // Under reduced motion the engine fetches no clip on purpose: nothing to judge there.
    for (const [id, sc] of Object.entries(r.scrub || {})) {
      // Ten samples a second: a short screen crosses the act in under three seconds each way (an iPhone SE
      // was seen at 19 positions from end to end), so the count only has to show it was not two jumps.
      const travelled = sc.clip && sc.dur && sc.to - sc.from > sc.dur * 0.5 && sc.positions >= 10;
      const verdict = r.env?.reduced ? "n/a (reduced motion: no clip by design)" : travelled && sc.shown ? "OK" : "FAILED";
      lines.push(`      scrub ${id} ${verdict}: ${sc.clip ?? "no clip"}${sc.dur ? ` ${sc.dur}s` : ""}, playhead ${sc.from ?? "-"}–${sc.to ?? "-"} s at ${sc.positions} positions, shown=${sc.shown}, ready=${sc.ready}${sc.error ? `, error ${sc.error}` : ""} (${sc.file} / ${sc.fileMobile})`);
    }
    if (r.env && f === files[0]) lines.unshift(`  ${r.env.ua}\n  ${r.env.w}x${r.env.h} @${r.env.dpr} coarse=${r.env.coarse} lenis=${r.env.lenis} reduced=${r.env.reduced}`);
  }
  // Byte ranges (P19): every video request the proxy saw, by what came back for a Range.
  try {
    const log = JSON.parse(await readFile(path.join(dir, "_media-requests.json"), "utf8"));
    const ranged = log.filter((m) => m.range);
    const by = {};
    for (const m of ranged) by[m.status] = (by[m.status] || 0) + 1;
    lines.push(`  video requests ${log.length}, with Range ${ranged.length}: ${Object.entries(by).map(([s, n]) => `${n}x ${s}`).join(", ") || "none"}`);
  } catch {}
  const text = lines.join("\n");
  await writeFile(path.join(dir, "_summary.txt"), text + "\n");
  console.log(text);
}

await mkdir(OUT, { recursive: true });
// One device failing must not take the others down with it; each is summarised as soon as it ends.
let failed = 0;
const step = async (label, fn) => {
  try {
    const dir = await fn();
    console.log(`\n-- ${dir}`);
    await summarise(dir);
  } catch (e) {
    failed++;
    console.log(`\n!! ${label} failed: ${firstLine(e.stack || e)}`);
  }
};
if (a.includes("--summarise")) {
  // Re-read reports already on disk (a downloaded artifact): --summarise <dir-with-device-dirs>
  const root = arg("--summarise");
  for (const d of await readdir(root)) { console.log(`\n-- ${d}`); await summarise(path.join(root, d)).catch((e) => console.log(`   ${e.message}`)); }
  process.exit(0);
}
if (PW) await step(`playwright ${PW}`, () => runPlaywright(PW));
if (IOS.length) {
  const devs = pickDevices(IOS);
  for (let i = 0; i < devs.length; i++) {
    await step(devs[i].name, () => runIos(devs[i], STILLS === "all" || (STILLS === "first" && i === 0), i === 0));
  }
}
if (SAFARI) await step("macOS Safari", () => runSafari(STILLS !== "none"));
console.log(`\nroutes: ${RUN_ROUTES.join(" ")}`);
process.exit(failed ? 1 : 0);
