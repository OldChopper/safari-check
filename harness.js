// In-page probe for real Apple WebKit (iOS Simulator Safari, macOS Safari), where Playwright cannot
// reach. proxy.mjs injects this as the first script of every HTML page it serves, so the error
// handlers are in place before the site's own code runs. It drives the page itself — no WebDriver:
// waits out the intro, scrolls the whole route down and back up at a steady speed, photographs
// section tops, then posts one JSON report to the proxy and follows the proxy's `next` route.
//
// Scroll input matches the platform: a coarse pointer scrolls the window directly (touch keeps
// native scrolling, Lenis is off there), a fine pointer dispatches wheel events so Lenis does the
// smoothing exactly as it does for a trackpad.
//
// The frame probe reads the rAF timestamp argument, never performance.now(), and keeps DOM queries
// out of the per-frame path (both invent dropped frames).
(() => {
  if (window.__qa) return;
  const T0 = performance.now();
  const now = () => Math.round(performance.now() - T0);
  const Q = (window.__qa = { errors: [], phase: "load", multi: [] });
  let multiPending = false;

  const record = (kind, msg) => {
    if (Q.errors.length < 200) Q.errors.push({ kind, t: now(), msg: String(msg).slice(0, 600) });
  };
  addEventListener(
    "error",
    (e) => {
      const el = e.target;
      if (el && el !== window && el.tagName) {
        record("resource", `${el.tagName.toLowerCase()} ${el.currentSrc || el.src || el.href || ""}`);
      } else {
        record("error", `${e.message} @${(e.filename || "").split("/").pop()}:${e.lineno}:${e.colno}`);
      }
    },
    true,
  );
  addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    record("rejection", (r && (r.stack || r.message)) || r);
  });
  for (const k of ["error", "warn"]) {
    const orig = console[k];
    console[k] = function (...a) {
      record(
        "console." + k,
        a.map((x) => { try { return typeof x === "string" ? x : (x && x.stack) || JSON.stringify(x); } catch { return String(x); } }).join(" "),
      );
      return orig.apply(this, a);
    };
  }

  // Which file each <video> actually took, and what failed on the way: media events do not bubble,
  // but a capture listener on window sees them all.
  Q.media = [];
  const onMedia = (e) => {
    const v = e.target;
    if (!v || v.tagName !== "VIDEO" || Q.media.length >= 80) return;
    Q.media.push({ t: now(), ev: e.type, src: (v.currentSrc || "").split("/").slice(-2).join("/"), err: v.error ? v.error.code : 0 });
  };
  for (const ev of ["loadstart", "loadedmetadata", "canplay", "playing", "error", "stalled", "abort", "emptied"]) addEventListener(ev, onMedia, true);

  // ---- frame probe -------------------------------------------------------------------------------
  const F = { dt: [], y: [], ph: [], playing: [] };
  const PHASES = [];
  const phaseId = (name) => { let i = PHASES.indexOf(name); if (i < 0) { PHASES.push(name); i = PHASES.length - 1; } return i; };
  let cur = phaseId("load");
  let vids = [];
  let last = 0;
  const tick = (t) => {
    if (last) {
      let playing = 0;
      for (let i = 0; i < vids.length; i++) if (!vids[i].paused && !vids[i].ended) playing++;
      // Which ones, the first few times more than one runs — named outside the frame.
      if (playing > 1 && Q.multi.length < 6 && !multiPending) {
        multiPending = true;
        const at = { y: Math.round(window.scrollY), phase: Q.phase };
        setTimeout(() => {
          multiPending = false;
          at.playing = vids.filter((v) => !v.paused && !v.ended).map((v) => (v.currentSrc || "").split("/").slice(-2).join("/") + " op=" + getComputedStyle(v).opacity);
          Q.multi.push(at);
        }, 0);
      }
      F.dt.push(Math.round((t - last) * 10) / 10);
      F.y.push(Math.round(window.scrollY));
      F.ph.push(cur);
      F.playing.push(playing);
    }
    last = t;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  const setPhase = (name) => { Q.phase = name; cur = phaseId(name); };
  const startDom = () => {
    vids = Array.from(document.querySelectorAll("video"));
    new MutationObserver(() => { vids = Array.from(document.querySelectorAll("video")); })
      .observe(document.documentElement, { childList: true, subtree: true });
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startDom, { once: true });
  else startDom();

  // ---- scrub acts ---------------------------------------------------------------------------------
  // A scroll-scrubbed clip (the orbit, version 7's project film) is never "playing", so the counters
  // above say nothing about it. What matters there is whether the clip arrived at all, which file it
  // was (a portrait screen has an upright one), and whether its playhead follows the scroll: the set
  // of positions it was seen at during the whole route, sampled ten times a second.
  Q.scrub = {};
  setInterval(() => {
    document.querySelectorAll('[data-sc-act="scrub"]').forEach((act) => {
      const v = act.querySelector("video[data-sc-scrub]");
      if (!v) return;
      const id = act.id || act.getAttribute("data-section") || "scrub";
      const s = Q.scrub[id] || (Q.scrub[id] = { seen: {}, tMin: null, tMax: null, ready: 0, shown: false });
      s.file = (v.getAttribute("data-sc-src") || "").split("/").pop();
      s.fileMobile = (v.getAttribute("data-sc-src-mobile") || "").split("/").pop();
      s.ready = Math.max(s.ready, v.readyState);
      s.error = v.error ? v.error.code : 0;
      if (v.videoWidth) { s.w = v.videoWidth; s.h = v.videoHeight; s.dur = Math.round((v.duration || 0) * 100) / 100; }
      if (Number(getComputedStyle(v).opacity) > 0.5) s.shown = true;
      if (v.readyState >= 2) {
        const t = Math.round(v.currentTime * 10) / 10;
        s.seen[t] = 1;
        s.tMin = s.tMin === null ? t : Math.min(s.tMin, t);
        s.tMax = s.tMax === null ? t : Math.max(s.tMax, t);
      }
    });
  }, 100);

  // ---- helpers -----------------------------------------------------------------------------------
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  const coarse = matchMedia("(pointer: coarse)").matches;
  const maxY = () => Math.max(0, document.documentElement.scrollHeight - innerHeight);
  const plan = { speed: 1600, shots: true, flip: true };
  const route = location.pathname;
  const slug = route === "/" ? "home" : route.replace(/^\/|\/$/g, "").replace(/\//g, "-");

  const shot = async (name) => {
    if (!plan.shots) return;
    try { await fetch(`/__qa/shot?name=${encodeURIComponent(slug + "-" + name)}`, { method: "POST" }); } catch {}
  };

  /** Steady scroll to `target`, time-based so a slow frame does not slow the scroll down. */
  const scrollTo = async (target, phase) => {
    setPhase(phase);
    const lenis = window.__yz && window.__yz.lenis;
    const from = window.scrollY;
    const dist = target - from;
    if (!dist) return;
    const dur = (Math.abs(dist) / plan.speed) * 1000;
    const start = performance.now();
    if (!coarse && lenis) {
      // Wheel input: Lenis turns deltas into its own eased scroll, as for a trackpad.
      let sent = 0;
      while (performance.now() - start < dur + 4000) {
        const want = Math.min(1, (performance.now() - start) / dur) * dist;
        const delta = want - sent;
        if (Math.abs(delta) >= 1) {
          window.dispatchEvent(new WheelEvent("wheel", { deltaY: delta / 0.9, deltaMode: 0, bubbles: true, cancelable: true }));
          sent = want;
        }
        await frame();
        if (sent === dist && Math.abs(window.scrollY - target) < 2) break;
      }
    } else {
      while (true) {
        const k = Math.min(1, (performance.now() - start) / dur);
        window.scrollTo(0, Math.round(from + dist * k));
        await frame();
        if (k >= 1) break;
      }
    }
    await wait(600);
  };

  const analyse = (phaseName) => {
    const p = PHASES.indexOf(phaseName);
    const idx = [];
    for (let i = 0; i < F.ph.length; i++) if (F.ph[i] === p) idx.push(i);
    if (!idx.length) return null;
    const dts = idx.map((i) => F.dt[i]);
    const total = dts.reduce((a, b) => a + b, 0);
    // 200 ms sliding windows, the usual arithmetic.
    const times = []; let acc = 0; for (const d of dts) times.push((acc += d));
    let low = 0; let worst = { fps: Infinity, y: 0 };
    for (let i = 0; i < times.length; i++) {
      if (total - times[i] < 200) break;
      let j = i; while (j < times.length && times[j] - times[i] < 200) j++;
      const fps = ((j - i) / 200) * 1000;
      if (fps < 45) low++;
      if (fps < worst.fps) worst = { fps: Math.round(fps * 10) / 10, y: F.y[idx[i]] };
    }
    // `at`: ms into the phase, so a long frame in the intro can be placed against its beats.
    const long = [];
    for (let k = 0; k < idx.length && long.length < 20; k++) {
      if (F.dt[idx[k]] > 50) long.push({ ms: F.dt[idx[k]], y: F.y[idx[k]], at: Math.round(times[k]) });
    }
    const sorted = [...dts].sort((a, b) => a - b);
    return {
      frames: dts.length,
      ms: Math.round(total),
      avgFps: Math.round((dts.length / total) * 10000) / 10,
      p95ms: sorted[Math.floor(sorted.length * 0.95)] || 0,
      maxMs: sorted[sorted.length - 1] || 0,
      windowsUnder45: low,
      worst: worst.fps === Infinity ? null : worst,
      over50ms: long,
      peakPlaying: Math.max(0, ...idx.map((i) => F.playing[i])),
      framesMultiPlaying: idx.filter((i) => F.playing[i] > 1).length,
    };
  };

  const snapshotDom = () => {
    const videos = Array.from(document.querySelectorAll("video")).map((v) => ({
      src: (v.currentSrc || v.getAttribute("src") || v.getAttribute("data-sc-src") || "").split("/").slice(-2).join("/"),
      paused: v.paused, readyState: v.readyState, networkState: v.networkState,
      t: Math.round(v.currentTime * 100) / 100, error: v.error ? v.error.code : 0,
      opacity: getComputedStyle(v).opacity,
    }));
    const brokenImages = Array.from(document.images)
      .filter((i) => i.complete && i.naturalWidth === 0 && (i.currentSrc || i.src))
      .map((i) => (i.currentSrc || i.src).split("/").slice(-2).join("/"));
    const zeroSections = Array.from(document.querySelectorAll("main section, [data-intro], [data-sc-act]"))
      .filter((s) => s.getBoundingClientRect().height < 2)
      .map((s) => s.className.toString().slice(0, 60) || s.tagName);
    return {
      videos, brokenImages, zeroSections,
      horizontalOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      scrollHeight: document.documentElement.scrollHeight,
      stagePoster: Array.from(document.querySelectorAll(".sc-stage__poster")).map((p) => getComputedStyle(p).opacity + "/" + getComputedStyle(p).visibility),
    };
  };

  const run = async () => {
    try {
      const r = await fetch("/__qa/plan");
      if (r.ok) Object.assign(plan, await r.json());
    } catch {}
    await wait(800);
    const env = {
      ua: navigator.userAgent, dpr: devicePixelRatio, w: innerWidth, h: innerHeight,
      coarse, lenis: !!(window.__yz && window.__yz.lenis),
      reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
    };
    const report = { route, env, phases: {}, marks: [] };

    // Intro: measured as it plays, photographed mid-way and after landing.
    if (document.documentElement.hasAttribute("data-intro")) {
      setPhase("intro");
      const start = performance.now();
      let shotMid = false;
      while (document.documentElement.hasAttribute("data-intro") && performance.now() - start < 20000) {
        if (!shotMid && performance.now() - start > 2500) { shotMid = true; await shot("00-intro"); }
        await wait(100);
      }
      report.marks.push({ introMs: Math.round(performance.now() - start), introStuck: document.documentElement.hasAttribute("data-intro") });
    }
    setPhase("settle");
    await wait(1200);
    await shot("01-top");
    report.domTop = snapshotDom();

    // The day / night switch (plan.theme). The proxy opened the page in day mode; here the switch is
    // pressed as a visitor presses it — to night and back — with a still in the middle of the change
    // and one after each, and the frames of the change measured as their own phase. The rest of the
    // route is then scrolled and photographed in day mode.
    if (plan.theme) {
      const root = document.documentElement;
      const state = () => {
        let stored = null;
        try { stored = localStorage.getItem("yz_theme"); } catch {}
        return { theme: root.getAttribute("data-theme") || "night", ground: getComputedStyle(root).backgroundColor, ink: getComputedStyle(root).color, stored };
      };
      const button = Array.from(document.querySelectorAll(".theme-toggle")).find((b) => b.getClientRects().length);
      const theme = {
        asked: plan.theme,
        boot: state(),
        button: !!button,
        viewTransitions: typeof document.startViewTransition === "function",
        colorMix: !!(window.CSS && CSS.supports("color", "color-mix(in lab, red, red)")),
      };
      if (button) {
        setPhase("theme");
        button.click();
        await wait(350);
        await shot("01a-switch-mid");
        await wait(1500);
        theme.first = state();
        await shot("01b-switched");
        button.click();
        await wait(1800);
        theme.second = state();
        await shot("01c-back");
        // The rest of the route is photographed in the mode that was asked for, whatever the page
        // opened in (a page that did not open in it is already a FAILED line in the summary).
        if (state().theme !== plan.theme) {
          button.click();
          await wait(1800);
        }
        setPhase("settle");
      }
      report.theme = theme;
    }

    await scrollTo(maxY(), "down");
    report.domBottom = snapshotDom();
    await shot("02-bottom");
    await scrollTo(0, "up");

    // Stills at each section's top — the rendering check, separate from the measured pass.
    if (plan.shots && plan.stills !== false) {
      setPhase("stills");
      const tops = Array.from(document.querySelectorAll("main > section, main > div > section, [data-sc-act], footer"))
        .map((s) => Math.round(s.getBoundingClientRect().top + window.scrollY))
        .filter((y, i, a) => y > 0 && a.indexOf(y) === i)
        .sort((a, b) => a - b)
        .slice(0, 12);
      let n = 3;
      for (const y of tops) {
        const lenis = window.__yz && window.__yz.lenis;
        if (lenis) lenis.scrollTo(Math.min(y, maxY()), { immediate: true, force: true });
        else window.scrollTo(0, Math.min(y, maxY()));
        await wait(1100);
        await shot(String(n++).padStart(2, "0") + "-y" + Math.round(window.scrollY));
      }
      const lenis = window.__yz && window.__yz.lenis;
      if (lenis) lenis.scrollTo(0, { immediate: true, force: true }); else window.scrollTo(0, 0);
      await wait(800);
    }

    // Client-side route change from the projects index: the Flip transition, measured.
    if (plan.flip && route === "/projects/") {
      const link = document.querySelector('main a[href^="/projects/"]:not([href="/projects/"])');
      if (link) {
        link.scrollIntoView({ block: "center" });
        await wait(900);
        setPhase("flip");
        link.click();
        await wait(700);
        await shot("90-flip-mid");
        await wait(2300);
        await shot("91-flip-end");
        report.flipLandedOn = location.pathname;
      }
    }

    for (const p of PHASES) { const a = analyse(p); if (a) report.phases[p] = a; }
    report.errors = Q.errors;
    report.media = Q.media;
    try {
      report.fonts = {
        inter: document.fonts.check('16px "Manrope"'),
        faces: Array.from(document.fonts).map((f) => f.family.replace(/"/g, "") + ":" + f.status),
      };
    } catch (e) { report.fonts = { error: String(e) }; }
    report.multiPlaying = Q.multi;
    report.scrub = Object.fromEntries(Object.entries(Q.scrub).map(([id, s]) => [id, {
      file: s.file, fileMobile: s.fileMobile, clip: s.w ? `${s.w}x${s.h}` : null, dur: s.dur || null,
      ready: s.ready, error: s.error || 0, shown: s.shown, from: s.tMin, to: s.tMax, positions: Object.keys(s.seen).length,
    }]));
    let next = null;
    try {
      const res = await fetch(`/__qa/report?slug=${encodeURIComponent(slug)}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(report),
      });
      next = (await res.json()).next;
    } catch (e) { record("harness", e); }
    if (next) location.href = next;
  };

  const begin = () => setTimeout(() => run().catch((e) => {
    record("harness", e && e.stack || e);
    fetch(`/__qa/report?slug=${encodeURIComponent(slug)}`, { method: "POST", body: JSON.stringify({ route, crashed: String(e), errors: Q.errors }) });
  }), 300);
  if (document.readyState === "complete") begin(); else addEventListener("load", begin, { once: true });
})();
