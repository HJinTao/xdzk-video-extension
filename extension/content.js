(() => {
  const key = "__xdzkRecorderV1";
  if (globalThis[key]) return globalThis[key].scan();

  let timer;
  let lastPayload = "";
  let disconnected = false;
  let pageContext = location.href.split("#")[0];
  let resourceCutoff = 0;
  let cachedHeadings = [];
  let cachedPageText = "";
  let lastTextReadAt = 0;
  let hasCourseText = false;
  const videoHost = "kdlbptvideo.xidian.edu.cn";
  const pageMedia = () => {
    const media = [];
    const stripAuth = (href) => {
      try {
        const u = new URL(href);
        u.hash = "";
        for (const k of [...u.searchParams.keys()]) if (k.toLowerCase() === "auth_key") u.searchParams.delete(k);
        u.searchParams.sort();
        return u.href;
      } catch { return ""; }
    };
    const dateFolderOf = (href) => {
      try {
        const parts = new URL(href).pathname.split("/").filter(Boolean);
        return parts.find((part) => /^20\d{6}$/.test(part)) || "";
      } catch { return ""; }
    };
    const add = (value, attributes = {}) => {
      if (!value) return false;
      try {
        const url = new URL(value, location.href);
        if (!["http:", "https:"].includes(url.protocol) || url.hostname !== videoHost || !/\.mp4$/i.test(url.pathname)) return false;
        const keyStr = stripAuth(url.href);
        if (!media.some((item) => item.url === url.href || (keyStr && stripAuth(item.url) === keyStr))) {
          media.push({ url: url.href, ...attributes });
        }
        return true;
      } catch { return false; }
    };
    [...document.querySelectorAll("video")].forEach((video, videoIndex) => {
      const attributes = {
        videoIndex,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
        suggestedLabel: video.getAttribute("aria-label") || video.getAttribute("title") || ""
      };
      const added = add(video.currentSrc, attributes) || add(video.getAttribute("src"), attributes);
      if (!added) {
        video.querySelectorAll("source").forEach((source) => add(source.getAttribute("src"), attributes));
      }
    });
    const normalizeUrl = (value) => {
      if (typeof value !== "string") return "";
      const trimmed = value.trim().replace(/\\\//g, "/").replace(/&amp;/gi, "&");
      return trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
    };
    const extractBalancedObject = (text, startIndex) => {
      let depth = 0, inString = false, escaped = false;
      for (let i = startIndex; i < text.length; i += 1) {
        const ch = text[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
        } else if (ch === '"') inString = true;
        else if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) return text.slice(startIndex, i + 1);
        }
      }
      return "";
    };
    const extractInfostrMedia = () => {
      const found = [];
      for (const script of document.scripts) {
        if (script.src) continue;
        const text = script.textContent || "";
        if (!text.includes("infostr")) continue;
        let raw = "";
        for (const pattern of [/(?:var|let|const)\s+infostr\s*=\s*"((?:\\.|[^"\\])+)"/, /(?:var|let|const)\s+infostr\s*=\s*'((?:\\.|[^'\\])+)'/, /\binfostr\s*=\s*"((?:\\.|[^"\\])+)"/, /\binfostr\s*=\s*'((?:\\.|[^'\\])+)'/]) {
          const match = pattern.exec(text);
          if (match?.[1]) { raw = match[1]; break; }
        }
        if (!raw) {
          const objectStart = /\binfostr\s*=\s*(?=\{)/.exec(text);
          if (objectStart) raw = extractBalancedObject(text, objectStart.index + objectStart[0].length);
        }
        if (!raw) continue;
        const unescaped = raw.trim().replace(/&quot;/gi, '"').replace(/&#39;/gi, "'").replace(/&amp;/gi, "&");
        const attempts = [];
        try { attempts.push(decodeURIComponent(unescaped)); } catch { /* Not URI-encoded. */ }
        attempts.push(unescaped);
        if (unescaped.includes('\\"')) attempts.push(unescaped.replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
        let info = null;
        for (const candidate of attempts) {
          try {
            let parsed = JSON.parse(candidate);
            if (typeof parsed === "string") parsed = JSON.parse(parsed);
            if (parsed && typeof parsed === "object") { info = parsed; break; }
          } catch { /* Try next decoding strategy. */ }
        }
        const vp = info?.videoPath;
        if (!vp || typeof vp !== "object") continue;
        const entries = [
          { url: vp.pptVideo, suggestedLabel: "课件" },
          { url: vp.teacherTrack, suggestedLabel: "教室" },
          { url: vp.teacherFull, suggestedLabel: "教室" },
          { url: vp.studentTrack, suggestedLabel: "教室" },
          { url: vp.studentVideo, suggestedLabel: "教室" },
          { url: vp.video, suggestedLabel: "课件" }
        ];
        for (const entry of entries) {
          const normalized = normalizeUrl(entry.url);
          if (!normalized) continue;
          try {
            const url = new URL(normalized, location.href);
            if (!["http:", "https:"].includes(url.protocol) || url.hostname !== videoHost || !/\.mp4$/i.test(url.pathname)) continue;
            const keyStr = stripAuth(url.href);
            if (keyStr && !found.some((item) => item.key === keyStr)) {
              found.push({ url: url.href, key: keyStr, suggestedLabel: entry.suggestedLabel });
            }
          } catch { /* Ignore invalid URL. */ }
          if (found.length >= 2) break;
        }
        if (found.length) break;
      }
      return found;
    };
    // Also recover already requested sources when the extension was installed mid-playback
    // or when one camera element loaded dynamically without exposing infostr.
    if (media.length < 2) {
      const entries = performance.getEntriesByType("resource");
      const activeDates = new Set(media.map((item) => dateFolderOf(item.url)).filter(Boolean));
      for (let i = entries.length - 1; i >= 0 && media.length < 2; i -= 1) {
        const entry = entries[i];
        if ((entry.startTime || 0) < resourceCutoff || !entry?.name) continue;
        try {
          const url = new URL(entry.name, location.href);
          if (!["http:", "https:"].includes(url.protocol) || url.hostname !== videoHost || !/\.mp4$/i.test(url.pathname)) continue;
          const candidateDate = dateFolderOf(url.href);
          if (activeDates.size && candidateDate && !activeDates.has(candidateDate)) continue;
          const before = media.length;
          if (add(url.href) && media.length > before && candidateDate) activeDates.add(candidateDate);
        } catch { /* Ignore invalid resource URL. */ }
      }
    }
    // Recover signed sources from inline playVideo2Keda infostr when video elements have not
    // populated src yet (or when only one camera of the same lesson has started playing).
    if (media.length < 2) {
      const fromInfo = extractInfostrMedia();
      if (fromInfo.length) {
        const existingKeys = new Set(media.map((item) => stripAuth(item.url)).filter(Boolean));
        const sameLesson = !existingKeys.size || fromInfo.some((item) => existingKeys.has(item.key));
        if (sameLesson) {
          for (const item of fromInfo) {
            if (!existingKeys.has(item.key)) add(item.url, { suggestedLabel: item.suggestedLabel });
          }
        }
      }
    }
    return media.slice(0, 40);
  };

  const cleanup = () => {
    disconnected = true;
    observer.disconnect();
    clearTimeout(timer);
    document.removeEventListener("loadedmetadata", schedule, true);
    document.removeEventListener("durationchange", schedule, true);
    window.removeEventListener("popstate", schedule);
    if (globalThis[key]?.scan === scan) delete globalThis[key];
  };

  const scan = async (force = true) => {
    if (disconnected) return { ok: false };
    const currentContext = location.href.split("#")[0];
    if (pageContext !== currentContext) {
      resourceCutoff = performance.now();
      pageContext = currentContext;
      cachedHeadings = [];
      cachedPageText = "";
      lastTextReadAt = 0;
      hasCourseText = false;
    }
    const media = pageMedia();
    const now = performance.now();
    // Avoid triggering synchronous innerText layout reflows on every playback DOM mutation.
    if (force || (!hasCourseText && (lastTextReadAt === 0 || now - lastTextReadAt >= 1500))) {
      cachedHeadings = [...document.querySelectorAll("h1, h2")].slice(0, 8).map((node) => (node.textContent || "").trim());
      cachedPageText = (document.body?.innerText || document.body?.textContent || "").slice(0, 10000);
      lastTextReadAt = now;
      hasCourseText = /课程\s*[：:]/.test(cachedPageText);
    }
    const snapshot = {
      url: location.href,
      title: document.title,
      headings: cachedHeadings,
      pageText: cachedPageText,
      media,
      authoritative: media.some((item) => Number.isInteger(item.videoIndex))
    };
    // Do not repeatedly send whole snapshots on video controls / playback timers.
    const signature = JSON.stringify([snapshot.url, snapshot.title, snapshot.headings, snapshot.pageText.slice(0, 700), snapshot.media]);
    if (!force && signature === lastPayload) return { ok: true };
    try {
      const result = await chrome.runtime.sendMessage({ type: "PAGE_SNAPSHOT", snapshot });
      if (result?.ok) lastPayload = signature;
      else lastPayload = "";
      return result;
    } catch {
      lastPayload = "";
      // Only permanently stop when the extension context itself has been invalidated
      // (extension reload/unload); transient service-worker errors should allow retries.
      if (!chrome?.runtime?.id) cleanup();
      return { ok: false };
    }
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { void scan(false); }, 350);
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["src", "title", "aria-label"] });
  document.addEventListener("loadedmetadata", schedule, true);
  document.addEventListener("durationchange", schedule, true);
  window.addEventListener("popstate", schedule);
  globalThis[key] = { scan };
  return scan();
})();
