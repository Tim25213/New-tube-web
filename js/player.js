// Ad-free playback: asks YouTube for the raw streams (app clients that need no
// extra tokens), builds a DASH manifest and plays it with Shaka through your Worker.
// Falls back to a single 360p file, then to YouTube's embed player.
import { yt, proxied, sponsorSegments, LS, workerUrl, workerVersion, verAtLeast, statsPing, auth } from "./api.js?v=10";

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// iPhone/iPad/Mac Safari play HLS natively: the most reliable player there.
export const nativeHls = (() => {
  try { return !!document.createElement("video").canPlayType("application/vnd.apple.mpegurl"); } catch (_) { return false; }
})();
const appleDevice = /iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent || "");

// YouTube sometimes answers "Sign in to confirm you're not a bot" to the Worker. When that
// happens, ask again as your signed-in account, then with a fresh visitor id (often a
// different Cloudflare address), before giving up on that client.
export async function getPlayerResponse(id, order = ["vr", "ios"]) {
  const errors = [];
  const isBot = (st) => /LOGIN_REQUIRED|not a bot|confirm you/i.test(`${st.status || ""} ${st.reason || ""}`);
  for (const client of order) {
    const tries = [{ label: "" }];
    if (auth.signedIn) tries.push({ label: " (account)", withAuth: true });
    tries.push({ label: " (retry)", fresh: true }, { label: " (retry 2)", fresh: true });
    for (let i = 0; i < tries.length; i++) {
      const t = tries[i];
      try {
        const body = {
          videoId: id, contentCheckOk: true, racyCheckOk: true,
          playbackContext: { contentPlaybackContext: { html5Preference: "HTML5_PREF_WANTS" } },
        };
        if (t.fresh) body.visitorData = "";
        const pr = await yt("player", body, { client, withAuth: !!t.withAuth });
        const st = pr.playabilityStatus || {};
        if (st.status === "OK" && pr.streamingData) {
          if (t.fresh && pr.responseContext && pr.responseContext.visitorData) LS.set("visitor", pr.responseContext.visitorData);
          return { pr, client: client + t.label, errors };
        }
        errors.push(`${client}${t.label}: ${st.status || "?"} ${st.reason || ""}`.trim());
        if (!errors.pr) errors.pr = pr;
        if (!isBot(st)) break; // a real problem with the video, retrying won't help
      } catch (e) {
        errors.push(`${client}${t.label}: ${e.message}`);
        if (!t.withAuth) break;
      }
    }
  }
  return { pr: errors.pr || null, client: null, errors };
}

// Record a watch on your YouTube account (Worker 1.2+), so recommendations keep updating.
export async function reportWatch(id, seconds, dur, wv) {
  if (!auth.signedIn || !verAtLeast(wv, "1.2.0")) return null;
  try {
    const tp = await yt("player", { videoId: id, contentCheckOk: true, racyCheckOk: true }, { client: "tv", withAuth: true });
    const pt = tp && tp.playbackTracking;
    const base = pt && pt.videostatsPlaybackUrl && pt.videostatsPlaybackUrl.baseUrl;
    if (!base) return false;
    const cpn = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_"[b & 63]).join("");
    const u = new URL(base); u.searchParams.set("ver", "2"); u.searchParams.set("cpn", cpn);
    const ok = await statsPing(u.toString());
    const wt = pt.videostatsWatchtimeUrl && pt.videostatsWatchtimeUrl.baseUrl;
    if (wt) {
      const w = new URL(wt); const t = String(Math.floor(seconds || 10));
      const len = String(dur || Number((tp.videoDetails || {}).lengthSeconds) || 0);
      for (const [k, v] of [["ver", "2"], ["cpn", cpn], ["st", "0"], ["et", t], ["cmt", t], ["len", len]]) w.searchParams.set(k, v);
      statsPing(w.toString()).catch(() => {});
    }
    return ok;
  } catch (e) { console.warn("history", e); return false; }
}

// For now NewTube always uses YouTube's own player. Set this to false to bring back the ad-free player.
export const YOUTUBE_ONLY = true;

export function buildMpd(sd, durationSec) {
  const fmts = (sd.adaptiveFormats || []).filter((f) => f.url && f.initRange && f.indexRange && !f.drmFamilies);
  if (!fmts.length) return "";
  const audioDefault = fmts.find((f) => f.audioTrack && f.audioTrack.audioIsDefault);
  const groups = new Map();
  for (const f of fmts) {
    const m = /^(\w+)\/(\w+);\s*codecs="([^"]+)"/.exec(f.mimeType || "");
    if (!m) continue;
    const [, kind, container, codecs] = m;
    if (kind === "audio" && audioDefault && f.audioTrack && f.audioTrack.id !== audioDefault.audioTrack.id) continue;
    if (/drc/i.test(f.xtags || "") || f.isDrc) continue;
    const family = codecs.split(".")[0];
    if (appleDevice && !["avc1", "mp4a"].includes(family)) continue;
    const key = `${kind}/${container}/${family}`;
    if (!groups.has(key)) groups.set(key, { kind, mime: `${kind}/${container}`, list: [] });
    groups.get(key).list.push({ ...f, codecs });
  }
  const dur = durationSec || Number(fmts[0].approxDurationMs || 0) / 1000;
  let i = 0;
  const sets = [...groups.values()].map((g) => {
    const reps = g.list.map((f) => {
      const attrs = g.kind === "video"
        ? `width="${f.width || 0}" height="${f.height || 0}" frameRate="${f.fps || 30}"`
        : `audioSamplingRate="${f.audioSampleRate || 44100}"`;
      const ch = g.kind === "audio"
        ? `<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="${f.audioChannels || 2}"/>`
        : "";
      return `<Representation id="${f.itag}" codecs="${xml(f.codecs)}" bandwidth="${f.bitrate || f.averageBitrate || 100000}" ${attrs}>${ch}` +
        `<BaseURL>${xml(proxied(f.url))}</BaseURL>` +
        `<SegmentBase indexRange="${f.indexRange.start}-${f.indexRange.end}"><Initialization range="${f.initRange.start}-${f.initRange.end}"/></SegmentBase>` +
        `</Representation>`;
    }).join("");
    return `<AdaptationSet id="${i++}" mimeType="${g.mime}" subsegmentAlignment="true" startWithSAP="1">${reps}</AdaptationSet>`;
  }).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" minBufferTime="PT1.5S" mediaPresentationDuration="PT${dur.toFixed(3)}S"><Period>${sets}</Period></MPD>`;
}

export async function mountPlayer(box, id, meta, { onSkip, onMode } = {}) {
  box.innerHTML = "";
  const video = document.createElement("video");
  video.setAttribute("playsinline", "");
  video.controls = true;
  video.autoplay = true;
  video.poster = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  box.appendChild(video);

  const ctl = {
    video, mode: "loading", shaka: null, pr: null, errors: [],
    qualities() {
      if (this.mode === "hls") return [1080, 720, 480, 360];
      if (!this.shaka) return [];
      const hs = [...new Set(this.shaka.getVariantTracks().map((t) => t.height).filter(Boolean))];
      return hs.sort((a, b) => b - a);
    },
    currentHeight() {
      if (this.mode !== "dash") return video.videoHeight || 0;
      const t = this.shaka && this.shaka.getVariantTracks().find((t) => t.active);
      return t ? t.height : 0;
    },
    setQuality(h) {
      if (this.mode === "hls" && this._hlsUrl) {
        LS.set("quality", h);
        const at = video.currentTime, playing = !video.paused;
        video.src = this._hlsSrc(this._hlsUrl);
        video.addEventListener("loadedmetadata", () => { try { video.currentTime = at; } catch (_) {} if (playing) video.play().catch(() => {}); }, { once: true });
        return;
      }
      if (!this.shaka) return;
      if (h === "auto") { this.shaka.configure({ abr: { enabled: true } }); LS.set("quality", "auto"); return; }
      this.shaka.configure({ abr: { enabled: false } });
      const t = this.shaka.getVariantTracks().filter((t) => t.height === h).sort((a, b) => b.bandwidth - a.bandwidth)[0];
      if (t) this.shaka.selectVariantTrack(t, true);
      LS.set("quality", h);
    },
    destroy() {
      try { savePos(); } catch (_) {}
      clearInterval(this._iv);
      clearInterval(this._wd);
      clearTimeout(this._rt);
      if (this.shaka) this.shaka.destroy();
      video.removeAttribute("src");
      try { video.load(); } catch (_) {}
      box.innerHTML = "";
    },
  };

  const posKey = "pos." + id;
  const savePos = () => {
    if (!video.duration || ctl.mode === "embed") return;
    const t = video.currentTime;
    if (t > 10 && t < video.duration - 15) LS.set(posKey, Math.floor(t));
    else if (t >= video.duration - 15) LS.del(posKey);
  };
  ctl._iv = setInterval(savePos, 5000);
  const start = LS.get(posKey, 0) || 0;

  const embed = (why, at = start) => {
    ctl.mode = "embed";
    clearInterval(ctl._wd);
    if (ctl.shaka) { try { ctl.shaka.destroy(); } catch (_) {} ctl.shaka = null; }
    try { video.pause(); } catch (_) {}
    // YouTube's player refuses to load without a referrer (error 153), and this site hides
    // referrers by default, so this one frame is allowed to send just the site address.
    const origin = encodeURIComponent(location.origin);
    box.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1&playsinline=1&rel=0&enablejsapi=0&origin=${origin}&widget_referrer=${origin}&start=${Math.floor(at || 0)}" referrerpolicy="strict-origin-when-cross-origin" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen title="Video player"></iframe>`;
    onMode && onMode("embed", why);
  };

  if (YOUTUBE_ONLY) {
    embed("youtube-only", start);
    // Still save it to your YouTube history after 15 seconds, so recommendations keep updating.
    ctl._rt = setTimeout(async () => { ctl.historyOk = await reportWatch(id, 15, 0, await workerVersion()); }, 15000);
    return ctl;
  }

  // Order of players: native HLS (Apple, needs Worker 1.1+) -> Shaka DASH -> 360p file -> YouTube embed.
  const wv = await workerVersion();
  ctl.workerVersion = wv;
  const useHls = nativeHls && verAtLeast(wv, "1.1.0");
  const first = await getPlayerResponse(id, useHls ? ["ios", "vr"] : ["vr", "ios"]);
  const pr = first.pr;
  ctl.pr = pr; ctl.errors = first.errors;
  if (!pr || !pr.streamingData || (pr.videoDetails && pr.videoDetails.isLive)) {
    embed(pr && pr.videoDetails && pr.videoDetails.isLive ? "live" : ctl.errors.join(" | ") || "no streams");
    return ctl;
  }
  const dur = Number((pr.videoDetails && pr.videoDetails.lengthSeconds) || 0);

  const resetVideo = async () => {
    if (ctl.shaka) { try { await ctl.shaka.destroy(); } catch (_) {} ctl.shaka = null; }
    video.onerror = null;
    video.removeAttribute("src");
    try { video.load(); } catch (_) {}
  };
  const seekWhenReady = (at) => { if (at) video.addEventListener("loadedmetadata", () => { try { video.currentTime = at; } catch (_) {} }, { once: true }); };

  // Worker 1.3+ lists the sharpest version first (so it starts in HD) and can cap the quality.
  ctl._hlsSrc = (url) => {
    const q = LS.get("quality", "auto");
    return workerUrl() + "/hls?u=" + encodeURIComponent(url) + (q !== "auto" ? "&max=" + Number(q) : "");
  };
  const playHls = async (url, at) => {
    await resetVideo();
    ctl.mode = "hls";
    ctl._hlsUrl = url;
    video.onerror = () => recover("hls error " + ((video.error && video.error.code) || ""));
    video.src = ctl._hlsSrc(url);
    seekWhenReady(at);
    video.play().catch(() => {});
    onMode && onMode("hls");
  };

  const progressive = async (sd, at) => {
    const f = (sd.formats || []).filter((f) => f.url).sort((a, b) => (b.height || 0) - (a.height || 0))[0];
    if (!f) throw new Error("no progressive stream");
    await resetVideo();
    ctl.mode = "progressive";
    video.onerror = () => recover("progressive stream failed");
    video.src = proxied(f.url);
    seekWhenReady(at);
    video.play().catch(() => {});
    onMode && onMode("progressive");
  };

  const playDash = async (sd, at) => {
    const mpd = buildMpd(sd, dur);
    const shaka = window.shaka;
    if (!mpd || !shaka || !shaka.Player.isBrowserSupported()) return progressive(sd, at);
    try {
      shaka.polyfill.installAll();
      await resetVideo();
      const p = new shaka.Player();
      await p.attach(video);
      ctl.shaka = p;
      p.configure({
        preferredVideoCodecs: ["avc1", "vp09", "av01"],
        preferredAudioCodecs: ["mp4a", "opus"],
        streaming: { bufferingGoal: 30, rebufferingGoal: 1.5, retryParameters: { maxAttempts: 4, baseDelay: 500, timeout: 20000 } },
        abr: { enabled: true, defaultBandwidthEstimate: 2500000 },
      });
      p.addEventListener("error", (ev) => {
        console.warn("shaka", ev.detail);
        if (p === ctl.shaka && ev.detail && ev.detail.severity === 2) recover("stream error " + ((ev.detail && ev.detail.code) || ""));
      });
      const uri = "data:application/dash+xml;base64," + btoa(unescape(encodeURIComponent(mpd)));
      await p.load(uri, at || null, "application/dash+xml");
      ctl.mode = "dash";
      const q = LS.get("quality", "auto");
      if (q !== "auto") ctl.setQuality(q);
      video.play().catch(() => {});
      onMode && onMode("dash");
    } catch (e) {
      console.warn("dash failed", e);
      return progressive(sd, at);
    }
  };

  // Steps to try, in order. If one fails or freezes, the next one picks up at the same spot.
  const steps = [];
  if (useHls && pr.streamingData.hlsManifestUrl) steps.push({ name: "hls", run: (at) => playHls(pr.streamingData.hlsManifestUrl, at) });
  steps.push({ name: "dash", run: async (at) => {
    let sd = pr.streamingData;
    if (step > 0 || ctl.errors.length) {
      // Fresh addresses from the VR app client (its streams don't get cut off).
      const fresh = await getPlayerResponse(id, ["vr", "ios"]).catch(() => null);
      if (fresh && fresh.pr && fresh.pr.streamingData) sd = fresh.pr.streamingData;
    }
    ctl._sd = sd;
    return playDash(sd, at);
  } });
  steps.push({ name: "360p", run: (at) => progressive(ctl._sd || pr.streamingData, at) });
  let step = -1, recovering = false;
  const next = async (at, why) => {
    step++;
    if (why) ctl.errors.push(`${steps[step - 1] ? steps[step - 1].name : "?"} failed at ${Math.floor(at || 0)}s: ${why}`);
    if (step >= steps.length) return embed("stalled: " + why, at);
    if (step > 0) onMode && onMode("recovering");
    try { await steps[step].run(at); } catch (e) { return next(at, e.message); }
  };
  const recover = async (why) => {
    if (recovering || ctl.mode === "embed") return;
    recovering = true;
    const at = video.currentTime > 1 ? video.currentTime : start;
    await next(at, why);
    recovering = false;
  };

  // After 10 seconds of real playback, record the watch on your YouTube account (Worker 1.2+).
  let reported = false;
  const report = async () => {
    if (reported) return;
    reported = true;
    ctl.historyOk = await reportWatch(id, video.currentTime || 10, dur, wv);
  };
  let played = 0;
  video.addEventListener("timeupdate", () => { if (!video.paused && ++played > 40) report(); });

  // Watchdog: playing, but the time hasn't moved for 8 seconds = stuck.
  let lastT = -1, stuck = 0;
  ctl._wd = setInterval(() => {
    if (ctl.mode === "embed" || ctl.mode === "loading" || video.paused || video.ended || video.seeking || recovering) { stuck = 0; lastT = video.currentTime; return; }
    stuck = Math.abs(video.currentTime - lastT) < 0.05 ? stuck + 1 : 0;
    lastT = video.currentTime;
    if (stuck >= 8) { stuck = 0; recover("stuck buffering"); }
    if (video.currentTime > 4 && video.videoWidth === 0 && ctl.mode !== "embed" && !ctl._blackChecked) { ctl._blackChecked = true; recover("no picture"); }
  }, 1000);

  await next(start);

  // Lock-screen / headset controls
  if ("mediaSession" in navigator && meta) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: meta.title || "", artist: meta.channel || "",
        artwork: [{ src: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, sizes: "480x360", type: "image/jpeg" }],
      });
      navigator.mediaSession.setActionHandler("seekbackward", () => { video.currentTime -= 10; });
      navigator.mediaSession.setActionHandler("seekforward", () => { video.currentTime += 10; });
    } catch (_) {}
  }

  // SponsorBlock
  if (LS.get("settings", {}).sponsorblock !== false) {
    sponsorSegments(id).then((segs) => {
      if (!segs.length) return;
      const done = new Set();
      video.addEventListener("timeupdate", () => {
        const t = video.currentTime;
        for (const s of segs) {
          const [a, b] = s.segment;
          if (t >= a && t < b - 0.3 && !done.has(s.UUID)) {
            done.add(s.UUID);
            video.currentTime = b;
            onSkip && onSkip(s.category);
          }
        }
      });
    });
  }
  return ctl;
}
