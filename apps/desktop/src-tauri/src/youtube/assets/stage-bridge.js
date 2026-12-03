(() => {
  const host = (window.location.hostname || "").toLowerCase();
  const isWatchHost =
    host === "www.youtube.com" ||
    host === "youtube.com" ||
    host === "m.youtube.com";
  if (!isWatchHost || window.location.pathname.startsWith("/robots.txt")) {
    return;
  }

  const TITLE_PREFIX = "__QUIRE_YT__:";

  // Parse and strip initial `#quire_init=...` fragment before YouTube's router runs
  let desiredAutoplay = true;
  let desiredRate = 1;
  let pendingStartSec = null;
  let initialCueSettled = false;
  let pointerInteracted = false;
  let seq = 0;
  let ticker = null;
  let boundVideo = null;
  let lastKnownDuration = 0;
  let lastKnownTime = 0;
  let lastError = null;
  const queuedCmds = [];

  try {
    const rawHash = window.location.hash || "";
    if (rawHash.startsWith("#quire_init=")) {
      const params = new URLSearchParams(rawHash.slice(1));
      const rawInit = params.get("quire_init") || "";
      const initParams = new URLSearchParams(rawInit);
      if (initParams.get("autoplay") === "0") {
        desiredAutoplay = false;
      }
      const startVal = Number(initParams.get("start"));
      if (Number.isFinite(startVal) && startVal > 0.5) {
        pendingStartSec = startVal;
      }
      const rateVal = Number(initParams.get("rate"));
      if (Number.isFinite(rateVal) && rateVal >= 0.25 && rateVal <= 4) {
        desiredRate = rateVal;
      }
      window.history.replaceState(
        null,
        "",
        window.location.pathname + window.location.search,
      );
    }
  } catch {
    // Ignore history/hash errors on restricted transitional documents
  }

  const STAGE_CSS = `
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      width: 100vw !important;
      height: 100vh !important;
      overflow: hidden !important;
      background: #000 !important;
    }
    #masthead-container,
    ytd-masthead,
    #guide,
    tp-yt-app-drawer,
    #secondary,
    #below,
    #comments,
    #related,
    #chat,
    #panels,
    #merch-shelf,
    #ticket-shelf,
    ytd-miniplayer,
    ytd-mealbar-promo-renderer,
    ytd-engagement-panel-section-list-renderer,
    .ytp-AutonavOverlay,
    .ytp-ce-element,
    .ytp-cards-teaser,
    .ytp-cards-button,
    .ytp-paid-content-overlay,
    .ytp-FullerscreenEduButton,
    .ytp-miniplayer-button,
    .ytp-size-button,
    .ytp-youtube-button {
      display: none !important;
    }
    ytd-app,
    #content,
    #page-manager,
    ytd-watch-flexy,
    #full-bleed-container,
    #columns,
    #primary,
    #primary-inner,
    #player,
    #player-container-outer,
    #player-container-inner,
    #player-container,
    ytd-player,
    #ytd-player {
      transform: none !important;
      contain: none !important;
      filter: none !important;
      margin: 0 !important;
      padding: 0 !important;
      min-width: 0 !important;
      max-width: none !important;
      background: #000 !important;
    }
    #movie_player,
    .html5-video-player {
      position: fixed !important;
      inset: 0 !important;
      width: 100vw !important;
      height: 100vh !important;
      max-width: 100vw !important;
      max-height: 100vh !important;
      z-index: 2147483640 !important;
      background: #000 !important;
    }
    #movie_player .html5-video-container,
    .html5-video-player .html5-video-container {
      width: 100% !important;
      height: 100% !important;
    }
    #movie_player video.html5-main-video,
    .html5-video-player video {
      width: 100% !important;
      height: 100% !important;
      left: 0 !important;
      top: 0 !important;
      object-fit: contain !important;
    }
    yt-player-error-message-renderer:not([hidden]),
    ytd-player-error-message-renderer:not([hidden]) {
      position: fixed !important;
      inset: 0 !important;
      width: 100vw !important;
      height: 100vh !important;
      max-width: 100vw !important;
      max-height: 100vh !important;
      box-sizing: border-box !important;
      z-index: 2147483641 !important;
      background: #0b0c0f !important;
    }
  `;

  const injectStageStyle = () => {
    if (document.getElementById("quire-yt-stage-style")) return true;
    const root = document.head || document.documentElement;
    if (!root) return false;
    const style = document.createElement("style");
    style.id = "quire-yt-stage-style";
    style.textContent = STAGE_CSS;
    root.appendChild(style);
    return true;
  };

  if (!injectStageStyle()) {
    document.addEventListener("DOMContentLoaded", injectStageStyle, { once: true });
  }

  window.addEventListener(
    "pointerdown",
    () => {
      pointerInteracted = true;
      initialCueSettled = true;
    },
    { capture: true, passive: true },
  );

  // Route Sign-In links to Quire's dedicated YouTube Sign-In window and external links to macOS browser
  const findClickedAnchor = (ev) => {
    if (typeof ev.composedPath === "function") {
      for (const node of ev.composedPath()) {
        if (node instanceof HTMLAnchorElement && node.hasAttribute("href")) {
          return node;
        }
      }
    }
    const target = ev.target;
    return target instanceof Element ? target.closest("a[href]") : null;
  };

  document.addEventListener(
    "click",
    (ev) => {
      const anchor = findClickedAnchor(ev);
      if (!anchor) return;
      const href = anchor.getAttribute("href") || "";
      if (!href || href.startsWith("#") || href.startsWith("javascript:")) return;
      ev.preventDefault();
      ev.stopPropagation();
      try {
        const resolved = new URL(href, window.location.href);
        const h = resolved.hostname.toLowerCase();
        const p = resolved.pathname.toLowerCase();
        if (
          h === "accounts.google.com" ||
          h === "accounts.youtube.com" ||
          p.includes("servicelogin") ||
          p.includes("accountchooser") ||
          p.includes("interactivelogin") ||
          p.startsWith("/signin") ||
          p.startsWith("/v3/signin")
        ) {
          emitTelemetry("signin_requested");
          return;
        }
        if (resolved.protocol === "https:" || resolved.protocol === "http:") {
          emitTelemetry("open_external", { url: resolved.href });
        }
      } catch {
        // ignore malformed href
      }
    },
    true,
  );

  const currentVideoId = () => {
    try {
      const u = new URL(window.location.href);
      const v = u.searchParams.get("v");
      if (v && v.length === 11) return v;
      const mp = getMoviePlayer();
      if (mp && typeof mp.getVideoData === "function") {
        const data = mp.getVideoData();
        if (data && typeof data.video_id === "string" && data.video_id.length === 11) {
          return data.video_id;
        }
      }
    } catch {
      // ignore
    }
    return null;
  };

  const getMoviePlayer = () => document.getElementById("movie_player");

  const getVideoEl = () =>
    document.querySelector("#movie_player video.html5-main-video") ||
    document.querySelector("video.html5-main-video") ||
    document.querySelector("video");

  const isAdShowing = () => {
    const mp = getMoviePlayer();
    return Boolean(
      mp &&
        (mp.classList.contains("ad-showing") ||
          mp.classList.contains("ad-interrupting")),
    );
  };

  const emitTelemetry = (eventName, extra = {}) => {
    const mp = getMoviePlayer();
    const video = getVideoEl();
    const ad = isAdShowing();
    let playing = false;
    let ended = false;
    let rate = desiredRate;

    if (mp && typeof mp.getPlayerState === "function") {
      const st = Number(mp.getPlayerState());
      playing = st === 1;
      ended = st === 0;
    } else if (video) {
      playing = !video.paused && !video.ended;
      ended = Boolean(video.ended);
    }

    if (!ad) {
      if (mp && typeof mp.getCurrentTime === "function") {
        const t = Number(mp.getCurrentTime());
        if (Number.isFinite(t) && t >= 0) lastKnownTime = t;
      } else if (video && Number.isFinite(video.currentTime)) {
        lastKnownTime = video.currentTime;
      }

      if (mp && typeof mp.getDuration === "function") {
        const d = Number(mp.getDuration());
        if (Number.isFinite(d) && d > 0) lastKnownDuration = d;
      } else if (video && Number.isFinite(video.duration) && video.duration > 0) {
        lastKnownDuration = video.duration;
      }
    }

    if (mp && typeof mp.getPlaybackRate === "function") {
      const r = Number(mp.getPlaybackRate());
      if (Number.isFinite(r) && r > 0) rate = r;
    } else if (video && Number.isFinite(video.playbackRate) && video.playbackRate > 0) {
      rate = video.playbackRate;
    }

    const payload = {
      seq: ++seq,
      event: eventName,
      videoId: currentVideoId(),
      playing,
      ended,
      currentTime: ad ? undefined : lastKnownTime,
      duration: ad ? undefined : lastKnownDuration,
      playbackRate: rate,
      adShowing: ad,
      error: lastError,
      ...extra,
    };

    try {
      document.title = TITLE_PREFIX + JSON.stringify(payload);
    } catch {
      // ignore
    }
  };

  const startTicker = () => {
    if (ticker !== null) return;
    ticker = window.setInterval(() => {
      const video = getVideoEl();
      if (!video || video.paused) return;
      emitTelemetry("time");
    }, 250);
  };

  const stopTicker = () => {
    if (ticker !== null) {
      window.clearInterval(ticker);
      ticker = null;
    }
  };

  const applyPendingSetup = () => {
    const mp = getMoviePlayer();
    const video = getVideoEl();
    if (!mp && !video) return;

    if (mp && typeof mp.setAutonavState === "function") {
      try {
        mp.setAutonavState(1);
      } catch {
        // ignore
      }
    }

    if (!isAdShowing() && pendingStartSec !== null) {
      const target = pendingStartSec;
      if (mp && typeof mp.seekTo === "function") {
        pendingStartSec = null;
        mp.seekTo(target, true);
      } else if (video && video.readyState >= 1) {
        pendingStartSec = null;
        video.currentTime = target;
      }
    }

    if (Number.isFinite(desiredRate) && desiredRate > 0) {
      if (mp && typeof mp.setPlaybackRate === "function") {
        try {
          mp.setPlaybackRate(desiredRate);
        } catch {
          // ignore
        }
      }
      if (video && Math.abs(video.playbackRate - desiredRate) > 0.01) {
        video.playbackRate = desiredRate;
      }
    }

    if (!initialCueSettled && !pointerInteracted && !desiredAutoplay) {
      if (mp && typeof mp.pauseVideo === "function") {
        mp.pauseVideo();
        initialCueSettled = true;
      } else if (video && !video.paused) {
        video.pause();
        initialCueSettled = true;
      }
    } else if (!initialCueSettled && desiredAutoplay && !isAdShowing()) {
      if (mp && typeof mp.playVideo === "function") {
        mp.playVideo();
        initialCueSettled = true;
      } else if (video && video.paused && video.readyState >= 2) {
        video.play().catch(() => {});
        initialCueSettled = true;
      }
    }

    while (queuedCmds.length > 0) {
      const next = queuedCmds.shift();
      executeCommand(next, false);
    }
  };

  const inspectPlayabilityError = () => {
    const errRenderer = document.querySelector(
      "yt-player-error-message-renderer #reason, ytd-player-error-message-renderer #reason, .ytp-error-content-wrap-reason",
    );
    if (errRenderer) {
      const txt = (errRenderer.textContent || "").trim();
      if (txt && txt !== lastError) {
        lastError = txt;
        emitTelemetry("error", { error: txt });
      }
    }
  };

  const bindVideoElement = () => {
    injectStageStyle();
    inspectPlayabilityError();
    const video = getVideoEl();
    if (!video || video === boundVideo) {
      if (video) applyPendingSetup();
      return;
    }
    boundVideo = video;

    const onReady = () => {
      lastError = null;
      applyPendingSetup();
      emitTelemetry("ready");
    };
    const onPlay = () => {
      if (!initialCueSettled && !pointerInteracted && !desiredAutoplay) {
        applyPendingSetup();
        return;
      }
      lastError = null;
      applyPendingSetup();
      startTicker();
      emitTelemetry("state");
    };
    const onPause = () => {
      stopTicker();
      emitTelemetry("state");
    };
    const onEnded = () => {
      stopTicker();
      emitTelemetry("state", { playing: false, ended: true });
    };
    const onSeeked = () => {
      emitTelemetry("seeked");
    };
    const onRateChange = () => {
      if (video.playbackRate > 0) {
        desiredRate = video.playbackRate;
      }
      emitTelemetry("rate");
    };
    const onDurationChange = () => {
      applyPendingSetup();
      emitTelemetry("duration");
    };

    video.addEventListener("loadedmetadata", onReady);
    video.addEventListener("canplay", onReady);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("ended", onEnded);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("ratechange", onRateChange);
    video.addEventListener("durationchange", onDurationChange);

    if (video.readyState >= 1) {
      onReady();
    }
    if (!video.paused) {
      startTicker();
      emitTelemetry("state");
    }
  };

  const executeCommand = (msg, allowQueue = true) => {
    if (!msg || typeof msg.cmd !== "string") return;
    const mp = getMoviePlayer();
    const video = getVideoEl();

    if (msg.cmd === "load" && typeof msg.videoId === "string") {
      lastError = null;
      lastKnownDuration = 0;
      const startSec =
        typeof msg.startSec === "number" && Number.isFinite(msg.startSec) && msg.startSec > 0
          ? msg.startSec
          : 0;
      lastKnownTime = startSec;
      desiredAutoplay = msg.autoplay !== false;
      initialCueSettled = false;
      pointerInteracted = false;
      if (typeof msg.playbackRate === "number" && msg.playbackRate > 0) {
        desiredRate = msg.playbackRate;
      }

      if (currentVideoId() === msg.videoId && (mp || video)) {
        if (startSec > 0.5) {
          executeCommand({ cmd: "seek", value: startSec }, true);
        }
        if (desiredAutoplay) {
          executeCommand({ cmd: "play" }, true);
        }
        return;
      }

      if (
        mp &&
        typeof mp.loadVideoById === "function" &&
        typeof mp.cueVideoById === "function"
      ) {
        pendingStartSec = null;
        initialCueSettled = true;
        if (desiredAutoplay) {
          mp.loadVideoById({ videoId: msg.videoId, startSeconds: startSec });
        } else {
          mp.cueVideoById({ videoId: msg.videoId, startSeconds: startSec });
        }
        if (typeof mp.setPlaybackRate === "function") {
          try {
            mp.setPlaybackRate(desiredRate);
          } catch {
            // ignore
          }
        }
        emitTelemetry("loading", { videoId: msg.videoId, currentTime: startSec, duration: 0 });
        return;
      }

      const init = new URLSearchParams();
      init.set("autoplay", desiredAutoplay ? "1" : "0");
      if (startSec > 0.5) init.set("start", String(startSec));
      if (desiredRate !== 1) init.set("rate", String(desiredRate));
      window.location.replace(
        `https://www.youtube.com/watch?v=${encodeURIComponent(msg.videoId)}#quire_init=${encodeURIComponent(init.toString())}`,
      );
      return;
    }

    if (msg.cmd === "play") {
      desiredAutoplay = true;
      initialCueSettled = true;
      if (mp && typeof mp.playVideo === "function") {
        mp.playVideo();
      } else if (video) {
        video.play().catch(() => {});
      } else if (allowQueue) {
        queuedCmds.push(msg);
      }
      return;
    }

    if (msg.cmd === "pause") {
      desiredAutoplay = false;
      initialCueSettled = true;
      for (let i = queuedCmds.length - 1; i >= 0; i -= 1) {
        if (queuedCmds[i].cmd === "play") queuedCmds.splice(i, 1);
      }
      if (mp && typeof mp.pauseVideo === "function") {
        mp.pauseVideo();
      }
      if (video && !video.paused) {
        video.pause();
      }
      return;
    }

    if (msg.cmd === "seek" && typeof msg.value === "number" && Number.isFinite(msg.value)) {
      const target = Math.max(0, msg.value);
      lastKnownTime = target;
      if (mp && typeof mp.seekTo === "function" && !isAdShowing()) {
        pendingStartSec = null;
        mp.seekTo(target, true);
        emitTelemetry("seeked", { currentTime: target });
      } else if (video && video.readyState >= 1 && !isAdShowing()) {
        pendingStartSec = null;
        video.currentTime = target;
        emitTelemetry("seeked", { currentTime: target });
      } else {
        pendingStartSec = target;
      }
      return;
    }

    if (msg.cmd === "rate" && typeof msg.value === "number" && Number.isFinite(msg.value)) {
      desiredRate = Math.max(0.25, Math.min(4, msg.value));
      if (mp && typeof mp.setPlaybackRate === "function") {
        try {
          mp.setPlaybackRate(desiredRate);
        } catch {
          // ignore
        }
      }
      if (video) {
        video.playbackRate = desiredRate;
      }
      emitTelemetry("rate", { playbackRate: desiredRate });
      return;
    }

    if (msg.cmd === "stop") {
      desiredAutoplay = false;
      initialCueSettled = true;
      queuedCmds.length = 0;
      stopTicker();
      if (mp && typeof mp.pauseVideo === "function") {
        mp.pauseVideo();
      }
      if (video && !video.paused) {
        video.pause();
      }
    }
  };

  window.__quireYtCmd = (msg) => executeCommand(msg, true);

  const observer = new MutationObserver(() => {
    bindVideoElement();
  });

  const startObserver = () => {
    injectStageStyle();
    bindVideoElement();
    if (document.documentElement) {
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }
  };

  if (document.documentElement) {
    startObserver();
  } else {
    window.addEventListener("DOMContentLoaded", startObserver, { once: true });
  }
})();
