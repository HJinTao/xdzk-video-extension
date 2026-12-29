(() => {
  const params = new URLSearchParams(location.search);
  const unsupported = params.has("unsupported");
  const empty = params.has("empty");
  const single = params.has("single");
  const failed = params.has("failed");
  const playerDemo = location.pathname.endsWith("/player.html");
  const demoVideo = "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4";
  let failedPlayerSource = playerDemo && failed;
  const lessons = [
    { liveId: "12771541", index: 1, title: "第 1 周 周一 第 1-2 节", shortDate: "09-07", timeRange: "08:30–10:05", duration: 5700, available: true },
    { liveId: "12771542", index: 2, title: "第 1 周 周三 第 1-2 节", shortDate: "09-09", timeRange: "08:30–10:05", duration: 5700, available: true },
    { liveId: "12771543", index: 3, title: "第 2 周 周一 第 1-2 节", shortDate: "09-14", timeRange: "08:30–10:05", duration: 5700, available: true },
    { liveId: "12771544", index: 4, title: "第 2 周 周三 第 1-2 节", shortDate: "09-16", timeRange: "08:30–10:05", duration: 5700, available: true },
    { liveId: "12771545", index: 5, title: "第 3 周 周一 第 1-2 节", shortDate: "09-21", timeRange: "08:30–10:05", duration: 5700, available: false }
  ];
  const progress = {
    "12771541": { liveId: "12771541", courseKey: "code:CS101", time: 5700, duration: 5700, ratio: 1, status: "watched", manual: false, updatedAt: Date.now() - 86400000 },
    "12771542": { liveId: "12771542", courseKey: "code:CS101", time: 2380, duration: 5700, ratio: 0.42, status: "watching", manual: false, updatedAt: Date.now() - 3600000 }
  };
  const prefs = { autoPlayNext: true, rate: 1, volume: 1, captionsEnabled: true, audio: null, courses: {} };
  let currentLiveId = "12771543";
  let mockBatch = failed ? {
    id: "demo-batch",
    courseKey: "code:CS101",
    courseTitle: "数据库系统",
    courseDir: "西电智课/数据库系统",
    state: "completed",
    error: "",
    items: [
      { liveId: "12771541", index: 1, seq: "01", title: lessons[0].title, status: "complete", downloads: [{ kind: "video", state: "complete", bytesReceived: 791215769, totalBytes: 791215769 }] },
      { liveId: "12771542", index: 2, seq: "02", title: lessons[1].title, status: "failed", error: "下载链接已过期，请刷新回放页后重试", downloads: [{ kind: "video", state: "interrupted", error: "SERVER_FORBIDDEN", bytesReceived: 185000000, totalBytes: 980000000 }] },
      { liveId: "12771543", index: 3, seq: "03", title: lessons[2].title, status: "skipped", error: "该课次暂无可下载回放", downloads: [] },
      { liveId: "12771544", index: 4, seq: "04", title: lessons[3].title, status: "canceled", error: "队列已停止", downloads: [] }
    ],
    summary: { active: false, state: "completed", total: 4, completed: 1, failed: 1, skipped: 1, queued: 0, activeLessonTitle: "", activeSeq: "", bytesReceived: 976215769, totalBytes: 1771215769 }
  } : params.has("batch") ? {
    id: "demo-batch",
    courseKey: "code:CS101",
    courseTitle: "数据库系统",
    courseDir: "西电智课/数据库系统",
    state: "running",
    error: "",
    items: [
      { liveId: "12771541", index: 1, seq: "01", title: lessons[0].title, status: "complete", downloads: [{ kind: "video", state: "complete", bytesReceived: 791215769, totalBytes: 791215769 }] },
      { liveId: "12771542", index: 2, seq: "02", title: lessons[1].title, status: "downloading", downloads: [{ kind: "video", state: "in_progress", bytesReceived: 380000000, totalBytes: 980000000 }] },
      { liveId: "12771543", index: 3, seq: "03", title: lessons[2].title, status: "queued", downloads: [] },
      { liveId: "12771544", index: 4, seq: "04", title: lessons[3].title, status: "queued", downloads: [] }
    ],
    summary: { active: true, state: "running", total: 4, completed: 1, failed: 0, skipped: 0, queued: 2, activeLessonTitle: lessons[1].title, activeSeq: "02", bytesReceived: 1171215769, totalBytes: 1771215769 }
  } : null;

  const makeMedia = (liveId) => {
    const indices = single ? [0] : [0, 1];
    return indices.map((index) => {
      const camera = `CloudIPC-demo-${liveId}-${index ? "b" : "a"}`;
      const brokenUrl = `/__expired_demo__.mp4#${liveId}-${index}`;
      return {
        key: camera,
        camera,
        label: single ? "课件画面" : (index ? "课件画面" : "教室画面"),
        width: 1920,
        height: 1080,
        duration: 3000,
        size: index ? 462123456 : 791215769,
        url: playerDemo
          ? (failedPlayerSource ? brokenUrl : `${demoVideo}#${liveId}-${index}`)
          : `https://kdlbptvideo.xidian.edu.cn/vod/demo/20260911/${camera}/1789109401000-1789112400000.mp4?auth_key=1700000000-0-0-demo`,
        ...(failed && !playerDemo && index === 0 ? {
          download: { id: 99, state: "interrupted", paused: false, canResume: false, error: "SERVER_FORBIDDEN", bytesReceived: 210000000, totalBytes: 791215769 }
        } : {})
      };
    });
  };
  const state = {
    ok: true, supported: !unsupported, courseTitle: "数据库系统", liveId: currentLiveId, currentLiveId,
    lessonTitle: lessons[2].title, options: { saveAs: false },
    media: empty ? [] : makeMedia(currentLiveId)
  };
  window.chrome = {
    tabs: { async query() { return [{ id: 1 }]; }, async create() {} },
    runtime: {
      async sendMessage(message) {
        if (message.type === "GET_PLAYER") {
          if (message.refresh && failedPlayerSource) {
            if (message.auto) {
              return { ok: false, reason: "login", error: "西电智课登录已过期，请重新登录或手动重试。" };
            }
            failedPlayerSource = false;
          }
          state.media = empty ? [] : makeMedia(currentLiveId);
          return structuredClone({ ...state, prefs });
        }
        if (message.type === "GET_SUBTITLES") return { ok: true, text: "WEBVTT\n\n00:00.000 --> 00:02.000\n一朵花正在风中摇曳。\n\n00:02.000 --> 00:05.000\n镜头对准了花瓣。" };
        if (message.type === "GET_PLAYLIST") {
          return structuredClone({ ok: true, supported: true, courseKey: "code:CS101", courseTitle: state.courseTitle, currentLiveId, lessons, progress, prefs });
        }
        if (message.type === "GET_COURSE_BATCH") {
          return structuredClone({ ok: true, batch: mockBatch });
        }
        if (message.type === "START_COURSE_BATCH") {
          const picked = lessons.filter((item) => item.available && message.liveIds?.includes(item.liveId));
          mockBatch = {
            id: "demo-batch",
            courseKey: "code:CS101",
            courseTitle: message.courseTitle || state.courseTitle,
            courseDir: `西电智课/${message.courseTitle || state.courseTitle}`,
            state: "running",
            error: "",
            items: picked.map((item, idx) => ({
              liveId: item.liveId,
              index: item.index,
              seq: String(item.index).padStart(2, "0"),
              title: item.title,
              status: idx === 0 ? "downloading" : "queued",
              downloads: idx === 0 ? [{ kind: "video", state: "in_progress", bytesReceived: 320000000, totalBytes: 850000000 }] : []
            })),
            summary: { active: true, state: "running", total: picked.length, completed: 0, failed: 0, skipped: 0, queued: Math.max(0, picked.length - 1), activeLessonTitle: picked[0]?.title || "", activeSeq: picked[0] ? String(picked[0].index).padStart(2, "0") : "01", bytesReceived: 320000000, totalBytes: 850000000 }
          };
          return structuredClone({ ok: true, batch: mockBatch });
        }
        if (message.type === "CONTROL_COURSE_BATCH") {
          if (mockBatch) {
            if (message.action === "pause") mockBatch.state = "paused";
            else if (message.action === "resume") mockBatch.state = "running";
            else if (message.action === "cancel") mockBatch.state = "canceled";
            else if (message.action === "retry_failed") {
              let activated = false;
              for (const item of mockBatch.items) {
                if (item.status === "failed" || item.status === "canceled") {
                  item.error = "";
                  if (!activated) {
                    item.status = "downloading";
                    item.downloads = [{ kind: "video", state: "in_progress", bytesReceived: 240000000, totalBytes: 980000000 }];
                    activated = true;
                  } else {
                    item.status = "queued";
                    item.downloads = [];
                  }
                }
              }
              const completed = mockBatch.items.filter((i) => i.status === "complete").length;
              const skipped = mockBatch.items.filter((i) => i.status === "skipped").length;
              const queued = mockBatch.items.filter((i) => i.status === "queued").length;
              const active = mockBatch.items.find((i) => i.status === "downloading");
              mockBatch.state = "running";
              mockBatch.summary = {
                active: true,
                state: "running",
                total: mockBatch.items.length,
                completed,
                failed: 0,
                skipped,
                queued,
                activeLessonTitle: active?.title || "",
                activeSeq: active?.seq || "",
                bytesReceived: 1031215769,
                totalBytes: 1771215769
              };
            } else if (message.action === "clear") mockBatch = null;
          }
          return structuredClone({ ok: true, batch: mockBatch });
        }
        if (message.type === "LOAD_LESSON") {
          failedPlayerSource = false;
          currentLiveId = message.liveId;
          state.currentLiveId = currentLiveId;
          state.media = makeMedia(currentLiveId);
          const found = lessons.find((item) => item.liveId === currentLiveId);
          return structuredClone({ ok: true, courseTitle: state.courseTitle, lessonTitle: found?.title || "", currentLiveId, media: state.media });
        }
        if (message.type === "SAVE_PROGRESS") {
          const ratio = message.ended ? 1 : message.duration > 0 ? Math.min(1, message.time / message.duration) : 0;
          const prev = progress[message.liveId];
          const status = message.ended || prev?.status === "watched" ? "watched" : message.time >= 5 ? "watching" : "unwatched";
          progress[message.liveId] = { liveId: message.liveId, courseKey: message.courseKey || "code:CS101", time: message.time, duration: message.duration, ratio, status, manual: false, updatedAt: Date.now() };
          return structuredClone({ ok: true, record: progress[message.liveId] });
        }
        if (message.type === "TOGGLE_WATCHED") {
          const prev = progress[message.liveId];
          const watched = prev?.status !== "watched";
          progress[message.liveId] = { liveId: message.liveId, courseKey: message.courseKey || "code:CS101", time: watched ? (prev?.duration || 0) : 0, duration: prev?.duration || 0, ratio: watched ? 1 : 0, status: watched ? "watched" : "unwatched", manual: true, updatedAt: Date.now() };
          return structuredClone({ ok: true, record: progress[message.liveId] });
        }
        if (message.type === "SET_PLAYER_PREFS") {
          if (typeof message.autoPlayNext === "boolean") prefs.autoPlayNext = message.autoPlayNext;
          if (Number.isFinite(Number(message.rate))) prefs.rate = Number(message.rate);
          if (Number.isFinite(Number(message.volume))) prefs.volume = Number(message.volume);
          if (typeof message.captionsEnabled === "boolean") prefs.captionsEnabled = message.captionsEnabled;
          if (message.audio !== undefined) prefs.audio = message.audio;
          if (message.courseKey && (message.audio !== undefined || message.offset !== undefined)) {
            prefs.courses[message.courseKey] = { ...(prefs.courses[message.courseKey] || {}), ...(message.audio !== undefined ? { audio: message.audio } : {}), ...(message.offset === null ? {} : message.offset !== undefined ? { offset: Number(message.offset) } : {}) };
            if (message.offset === null) delete prefs.courses[message.courseKey].offset;
          }
          return structuredClone({ ok: true, prefs });
        }
        if (message.type === "OPEN_PLAYER") {
          const playerParams = new URLSearchParams({ id: "demo" });
          if (single) playerParams.set("single", "1");
          if (failed) playerParams.set("failed", "1");
          window.open(`/player.html?${playerParams}`, "_blank");
          return { ok: true };
        }
        if (message.type === "SET_OPTIONS") state.options.saveAs = message.saveAs;
        if (message.type === "SET_TITLE") state.courseTitle = message.value;
        if (message.type === "RENAME_MEDIA") state.media.find((item) => item.key === message.key).label = message.value;
        let started = 0;
        if (["DOWNLOAD_ALL", "DOWNLOAD_MEDIA", "DOWNLOAD_SELECTED"].includes(message.type)) {
          for (const media of state.media) if (message.type === "DOWNLOAD_ALL" || media.key === message.key || message.keys?.includes(media.key)) {
            if (media.download?.state === "in_progress") continue;
            media.download = { id: 1, state: "in_progress", paused: false, bytesReceived: Math.round(media.size * .37), totalBytes: media.size };
            started++;
          }
        }
        if (message.type === "CONTROL_DOWNLOAD") {
          const download = state.media.find((item) => item.key === message.key).download;
          download.paused = message.action === "pause";
        }
        return structuredClone({ ...state, started, failed: 0 });
      }
    }
  };
  if (params.has("course")) {
    window.addEventListener("DOMContentLoaded", () => {
      const openCourseTab = () => {
        const ws = document.getElementById("workspace");
        if (ws && !ws.hidden) {
          document.getElementById("tab-course")?.click();
          return true;
        }
        return false;
      };
      if (!openCourseTab()) {
        const ws = document.getElementById("workspace");
        if (ws && typeof MutationObserver !== "undefined") {
          const obs = new MutationObserver(() => {
            if (openCourseTab()) obs.disconnect();
          });
          obs.observe(ws, { attributes: true, attributeFilter: ["hidden"] });
        }
        setTimeout(openCourseTab, 60);
      }
    });
  }
})();
