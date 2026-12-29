import { downloadFilename, isCourseSubtitleUrl, isMediaUrl, isPlatformUrl, parseHttpUrl, responseSize, sanitizeName, signatureTime } from "./media.js";
import { applySnapshot, emptyState, sortedMedia, upsertMedia } from "./state.js";
import { readCourseSubtitles } from "./course-subtitles.js";
import {
  XIDIAN_FID,
  extractLiveId,
  extractSourceOrigin,
  extractWorkDetailId,
  fetchCoursePlaylistInPage,
  fetchLessonPageInPage,
  fetchLessonSubtitlesInPage,
  parseCourseLessons,
  parsePlaylistResponseText,
  parsePlayVideoHtml,
  parseSubtitleResponseText
} from "./course-playlist.js";
import {
  BATCH_STORAGE_KEY,
  buildCourseManifest,
  buildLessonFileNames,
  encodeTextDataUrl,
  extractCourseExportPrefs,
  mergeCourseManifests,
  streamFileSuffix,
  streamRoleKey,
  summarizeBatch
} from "./course-batch.js";
import { createProgressStore } from "./watch-progress.js";

const storageKey = (tabId) => `tab:${tabId}`;
const supportedUrl = (url) => isPlatformUrl(url) || isMediaUrl(url);
const PLAYER_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const PLAYER_SESSION_LIMIT = 30;
const PLATFORM_FETCH_TIMEOUT_MS = 12_000;
function timeoutSignal(ms = PLATFORM_FETCH_TIMEOUT_MS) {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
}
function createTaggedError(message, reason = "") {
  const error = /** @type {Error & { reason?: string }} */ (new Error(message));
  if (reason) error.reason = reason;
  return error;
}

export function createController(api, { fetch: fetchImpl = globalThis.fetch } = {}) {
  const queues = new Map();
  const playerQueues = new Map();
  let batchQueue = Promise.resolve();
  const closedTabs = new Set();
  const pendingSubtitles = new Map();
  const progressStore = createProgressStore(api.storage.local);

  function enqueuePlayer(id, task) {
    const previous = playerQueues.get(id) || Promise.resolve();
    const operation = previous.catch(() => {}).then(task);
    const pending = operation.finally(() => { if (playerQueues.get(id) === pending) playerQueues.delete(id); });
    playerQueues.set(id, pending);
    return pending;
  }

  function enqueueBatch(task) {
    const operation = batchQueue.catch(() => {}).then(task);
    const pending = operation.finally(() => { if (batchQueue === pending) batchQueue = Promise.resolve(); });
    batchQueue = pending;
    return pending;
  }

  function enqueue(tabId, task) {
    if (!Number.isInteger(tabId) || tabId < 0) return Promise.reject(new Error("找不到当前标签页。"));
    const previous = queues.get(tabId) || Promise.resolve();
    const operation = previous.catch(() => {}).then(task);
    const pending = operation.finally(() => { if (queues.get(tabId) === pending) queues.delete(tabId); });
    queues.set(tabId, pending);
    return pending;
  }

  async function read(tabId) {
    return (await api.storage.session.get(storageKey(tabId)))[storageKey(tabId)] || emptyState(tabId);
  }

  async function save(state) {
    if (closedTabs.has(state.tabId)) return;
    await api.storage.session.set({ [storageKey(state.tabId)]: state });
    try {
      await api.action.setBadgeText({ tabId: state.tabId, text: state.media.length ? String(state.media.length) : "" });
      await api.action.setBadgeBackgroundColor({ tabId: state.tabId, color: "#3669ae" });
    } catch { /* A tab may close between the state update and the badge update. */ }
  }

  async function tabFor(tabId) {
    const tab = await api.tabs.get(tabId);
    if (!supportedUrl(tab.url)) throw new Error("请先打开西电智课的课程回放页面。" );
    return tab;
  }

  async function options() {
    return { saveAs: !!(await api.storage.local.get({ saveAs: false })).saveAs };
  }

  async function downloadItem(media) {
    if (!Number.isInteger(media.downloadId)) return null;
    try {
      const [item] = await api.downloads.search({ id: media.downloadId });
      if (!item) return null;
      return {
        id: item.id, state: item.state, paused: item.paused, canResume: item.canResume,
        bytesReceived: item.bytesReceived, totalBytes: item.totalBytes, error: item.error,
        exists: item.exists
      };
    } catch { return null; }
  }

  async function view(tabId) {
    let tab;
    try { tab = await tabFor(tabId); } catch {
      return { ok: true, supported: false, media: [], courseTitle: "", options: await options() };
    }
    const state = await enqueue(tabId, () => read(tabId));
    const media = await Promise.all(sortedMedia(state).map(async (item, index) => ({
      ...item,
      label: item.label || `画面 ${index + 1}`,
      filename: downloadFilename(state.titleOverride || state.courseTitle, item, index),
      download: await downloadItem(item)
    })));
    const liveId = state.liveId || extractLiveId(tab.url) || media.map((item) => extractLiveId(item.frameUrl)).find(Boolean) || "";
    const sourceOrigin = state.sourceOrigin || extractSourceOrigin(tab.url) || media.map((item) => extractSourceOrigin(item.frameUrl)).find(Boolean) || "";
    return {
      ok: true, supported: true, tabId, pageTitle: tab.title || "", updatedAt: state.updatedAt,
      liveId, sourceOrigin,
      courseTitle: state.titleOverride || state.courseTitle || "课程录播", media, options: await options()
    };
  }

  async function scan(tabId) {
    const tab = await tabFor(tabId);
    if (isMediaUrl(tab.url)) {
      await enqueue(tabId, async () => {
        const state = await read(tabId);
        upsertMedia(state, { url: tab.url, frameId: 0, source: "dom" });
        await save(state);
      });
    }
    try {
      await api.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["content.js"] });
    } catch {
      const result = await view(tabId);
      if (result.media.length) return { ...result, notice: "已显示捕获到的视频；页面加载完成后可以重新识别。" };
      return { ...result, notice: "页面尚未就绪，请刷新回放页面后重新识别。" };
    }
    return view(tabId);
  }

  async function snapshot(message, sender) {
    if (!sender.tab || !supportedUrl(sender.url) || closedTabs.has(sender.tab.id)) throw new Error("页面来源无效。" );
    const payload = message.snapshot;
    if (!payload || !supportedUrl(payload.url)) throw new Error("页面数据无效。" );
    return enqueue(sender.tab.id, async () => {
      const state = await read(sender.tab.id);
      applySnapshot(state, payload, { frameId: sender.frameId ?? 0, documentId: sender.documentId, url: sender.url });
      await save(state);
      return { ok: true };
    });
  }

  async function startDownload(state, media, index, settings) {
    if (!isMediaUrl(media.url)) throw new Error("视频地址无效，请重新识别。" );
    const current = await downloadItem(media);
    if (current?.state === "in_progress") return { id: current.id, existing: true };
    const id = await api.downloads.download({
      url: media.url,
      filename: downloadFilename(state.titleOverride || state.courseTitle, media, index),
      conflictAction: "uniquify",
      saveAs: settings.saveAs
    });
    if (!Number.isInteger(id)) throw new Error("下载未开始，请重试。" );
    media.downloadId = id;
    media.downloadError = "";
    return { id, existing: false };
  }

  async function download(tabId, keys) {
    await tabFor(tabId);
    const settings = await options();
    let started = 0;
    let failed = 0;
    await enqueue(tabId, async () => {
      const state = await read(tabId);
      const items = sortedMedia(state);
      const selected = items.filter((item) => keys === null || keys.includes(item.key));
      if (keys && selected.length !== new Set(keys).size) throw new Error("所选画面已更新，请重新确认下载清单。");
      if (!selected.length) throw new Error("还没有识别到视频，请先播放回放再重新识别。" );
      for (const item of selected) {
        try {
          const result = await startDownload(state, item, items.indexOf(item), settings);
          if (!result.existing) started += 1;
        } catch {
          item.downloadError = "下载未开始。若取消了保存窗口，可直接重试；否则请刷新回放后重新识别。";
          failed += 1;
        }
      }
      await save(state);
    });
    return { ...(await view(tabId)), started, failed };
  }

  async function edit(tabId, operation) {
    await tabFor(tabId);
    await enqueue(tabId, async () => {
      const state = await read(tabId);
      await operation(state);
      await save(state);
    });
    return view(tabId);
  }

  async function pruneStalePlayers(now = Date.now()) {
    try {
      const entries = await api.storage.session.get(null);
      const players = Object.entries(entries)
        .filter(([key]) => key.startsWith("player:"))
        .sort((a, b) => (Number(b[1]?.createdAt) || 0) - (Number(a[1]?.createdAt) || 0));
      const staleKeys = [];
      players.forEach(([key, entry], index) => {
        const createdAt = Number(entry?.createdAt) || 0;
        if (index >= PLAYER_SESSION_LIMIT || (createdAt > 0 && now - createdAt > PLAYER_SESSION_TTL_MS)) {
          staleKeys.push(key);
        }
      });
      if (staleKeys.length) await api.storage.session.remove(staleKeys);
    } catch { /* Ignore cleanup errors. */ }
  }

  async function openPlayer(tabId) {
    const current = await view(tabId);
    if (!current.supported || current.media.length < 1) throw new Error("还没有识别到视频，请先播放回放并重新识别。");
    await pruneStalePlayers();
    const id = crypto.randomUUID();
    const key = `player:${id}`;
    const payload = {
      sourceTabId: tabId,
      liveId: current.liveId || "",
      currentLiveId: current.liveId || "",
      sourceOrigin: current.sourceOrigin || "",
      courseTitle: current.courseTitle,
      lessonTitle: "",
      media: current.media,
      createdAt: Date.now()
    };
    await api.storage.session.set({ [key]: payload });
    try {
      const tab = await api.tabs.create({ url: `${api.runtime.getURL("player.html")}?id=${id}` });
      await updatePlayer(id, (latest) => ({ ...latest, playerTabId: tab?.id }), { allowMissing: true });
    } catch {
      await api.storage.session.remove(key);
      throw new Error("无法打开同步播放器，请重试。");
    }
    return { ok: true };
  }

  async function readPlayer(id) {
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error("播放器地址无效，请从扩展面板重新打开。");
    const key = `player:${id}`;
    const payload = (await api.storage.session.get(key))[key];
    if (!payload) throw new Error("本次播放记录已清除，请回到回放页面重新打开同步播放。");
    return payload;
  }

  async function updatePlayer(id, updater, { allowMissing = false } = {}) {
    return enqueuePlayer(id, async () => {
      const key = `player:${id}`;
      const latest = (await api.storage.session.get(key))[key];
      if (!latest) {
        if (allowMissing) return null;
        throw new Error("本次播放记录已清除，请回到回放页面重新打开同步播放。");
      }
      const next = updater(latest);
      if (next) await api.storage.session.set({ [key]: next });
      return next || latest;
    });
  }

  async function runPlatformTask(tabId, sourceOrigin, injectedFunc, args, fallbackTask) {
    if (Number.isInteger(tabId) && tabId >= 0) {
      try {
        const tab = await tabFor(tabId);
        if (isPlatformUrl(tab.url)) {
          const [injection] = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: injectedFunc, args });
          if (injection?.result) return injection.result;
        }
      } catch { /* Fall through to direct fetch when the source tab is unavailable. */ }
    }
    if (sourceOrigin && isPlatformUrl(sourceOrigin) && typeof fetchImpl === "function") {
      try {
        return await fallbackTask(sourceOrigin, fetchImpl);
      } catch {
        return { ok: false, reason: "network", error: "网络连接失败或学校服务暂时不可用，请检查网络后重试。" };
      }
    }
    return { ok: false, reason: "missing", error: "原回放页面已关闭，请重新打开西电智课回放页。" };
  }

  async function fetchPlaylist(tabId, sourceOrigin, liveId) {
    return runPlatformTask(tabId, sourceOrigin, fetchCoursePlaylistInPage, [liveId, XIDIAN_FID], async (origin, doFetch) => {
      const body = new URLSearchParams({ liveId: String(liveId), fid: XIDIAN_FID });
      const signal = timeoutSignal();
      const response = await doFetch(`${origin}/xidianpj/live/listSignleCourse`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
        body: body.toString(),
        ...(signal ? { signal } : {})
      });
      if (!response.ok) return { ok: false, error: `课程目录请求失败（HTTP ${response.status}）。` };
      return parsePlaylistResponseText(await response.text());
    });
  }

  async function fetchLessonHtml(tabId, sourceOrigin, liveId) {
    return runPlatformTask(tabId, sourceOrigin, fetchLessonPageInPage, [liveId], async (origin, doFetch) => {
      const signal = timeoutSignal();
      const response = await doFetch(`${origin}/xidianpj/frontLive/playVideo2Keda?liveId=${encodeURIComponent(liveId)}`, {
        credentials: "include",
        ...(signal ? { signal } : {})
      });
      if (response.status === 401 || response.status === 403 || /passport2\.chaoxing\.com|ids\.xidian\.edu\.cn/i.test(response.url || "")) {
        return { ok: false, reason: "login", error: "西电智课登录已过期，请重新登录后更新视频源。" };
      }
      if (!response.ok) return { ok: false, reason: "network", error: `学校服务暂时不可用（HTTP ${response.status}），请检查网络后重试。` };
      return { ok: true, html: await response.text() };
    });
  }

  async function fetchLessonSubtitles(tabId, sourceOrigin, liveId) {
    const cacheKey = `${tabId}|${sourceOrigin}|${liveId}`;
    const inflight = pendingSubtitles.get(cacheKey);
    if (inflight) return inflight;
    const task = runPlatformTask(tabId, sourceOrigin, fetchLessonSubtitlesInPage, [liveId], async (origin, doFetch) => {
      const pageSignal = timeoutSignal();
      const pageResponse = await doFetch(`${origin}/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=${encodeURIComponent(liveId)}`, {
        credentials: "include",
        ...(pageSignal ? { signal: pageSignal } : {})
      });
      if (!pageResponse.ok) return { failed: true };
      const html = await pageResponse.text();
      if (html.includes("请先登录")) return { failed: true };
      const workDetailId = extractWorkDetailId(html);
      if (!workDetailId) return { failed: false };
      const subSignal = timeoutSignal();
      const subResponse = await doFetch(`${origin}/xidianpj/smartSupervisor/getVideoSubtitles2Vtt?workDetailId=${encodeURIComponent(workDetailId)}`, {
        credentials: "include",
        ...(subSignal ? { signal: subSignal } : {})
      });
      if (!subResponse.ok) return { failed: true };
      return parseSubtitleResponseText(await subResponse.text());
    }).finally(() => {
      if (pendingSubtitles.get(cacheKey) === task) pendingSubtitles.delete(cacheKey);
    });
    pendingSubtitles.set(cacheKey, task);
    return task;
  }

  async function getPlaylist(message) {
    const fromPlayer = message.id !== undefined;
    const payload = fromPlayer ? await readPlayer(message.id) : await view(message.tabId);
    const liveId = String(payload.currentLiveId || payload.liveId || "");
    const sourceOrigin = payload.sourceOrigin || "";
    const sourceTabId = fromPlayer ? payload.sourceTabId : payload.tabId;
    const [progress, prefs] = await Promise.all([progressStore.getAll(), progressStore.getPrefs()]);
    if (!liveId) {
      return { ok: true, supported: false, courseKey: "", courseTitle: payload.courseTitle || "", currentLiveId: "", lessons: [], progress, prefs };
    }
    const raw = await fetchPlaylist(sourceTabId, sourceOrigin, liveId);
    if (!raw?.ok) throw new Error(raw?.error || "获取课程目录失败，请确认原回放页已登录后重试。");
    const parsed = parseCourseLessons(raw.items);
    const currentLesson = parsed.lessons.find((lesson) => lesson.liveId === liveId);
    const courseTitle = parsed.courseTitle || payload.courseTitle || "课程录播";
    if (fromPlayer) {
      await updatePlayer(message.id, (latest) => {
        const latestLiveId = String(latest.currentLiveId || latest.liveId || "");
        const latestLesson = parsed.lessons.find((lesson) => lesson.liveId === latestLiveId);
        return {
          ...latest,
          courseKey: parsed.courseKey,
          courseTitle: parsed.courseTitle || latest.courseTitle || "课程录播",
          lessonTitle: latestLesson?.title || latest.lessonTitle || "",
          lessons: parsed.lessons
        };
      }, { allowMissing: true });
    }
    return {
      ok: true,
      supported: true,
      courseKey: parsed.courseKey,
      courseTitle,
      lessonTitle: currentLesson?.title || "",
      currentLiveId: liveId,
      sourceOrigin,
      lessons: parsed.lessons,
      progress,
      prefs
    };
  }

  async function readBatch() {
    return (await api.storage.session.get(BATCH_STORAGE_KEY))[BATCH_STORAGE_KEY] || null;
  }

  async function saveBatch(batch) {
    if (!batch) {
      await api.storage.session.remove(BATCH_STORAGE_KEY);
      return;
    }
    batch.updatedAt = Date.now();
    await api.storage.session.set({ [BATCH_STORAGE_KEY]: batch });
  }

  function formatBatch(batch) {
    if (!batch) return null;
    return {
      ...batch,
      summary: summarizeBatch(batch)
    };
  }

  async function writeCourseManifest(batch) {
    const current = buildCourseManifest(batch);
    if (!current.lessons.length) return false;
    const historyKey = `courseManifest:${batch.courseKey || batch.courseTitle || "default"}`;
    let manifest = current;
    try {
      const stored = (await api.storage.local.get(historyKey))[historyKey];
      if (stored && stored.courseTitle === current.courseTitle) {
        manifest = mergeCourseManifests(stored, current);
      }
      await api.storage.local.set({ [historyKey]: manifest });
    } catch { /* Fall back to current batch manifest if local storage fails. */ }
    const url = encodeTextDataUrl("application/json", JSON.stringify(manifest, null, 2) + "\n");
    const id = await api.downloads.download({
      url,
      filename: batch.manifestFilename,
      conflictAction: "overwrite",
      saveAs: false
    });
    if (Number.isInteger(id)) {
      batch.manifestWritten = true;
      batch.manifestDownloadId = id;
      return true;
    }
    return false;
  }

  async function syncLessonDownloads(item) {
    let anyInProgress = false;
    let videoFailed = false;
    let videoFailReason = "";
    let videoForbid = false;
    for (const dl of item.downloads || []) {
      if (dl.kind !== "video" || !Number.isInteger(dl.downloadId)) continue;
      try {
        const [found] = await api.downloads.search({ id: dl.downloadId });
        if (!found) {
          if (dl.state !== "complete") {
            dl.state = "interrupted";
            dl.error = "NOT_FOUND";
          }
        } else {
          dl.state = found.state;
          dl.paused = !!found.paused;
          dl.canResume = !!found.canResume;
          dl.bytesReceived = Number(found.bytesReceived) || 0;
          if (Number(found.totalBytes) > 0) dl.totalBytes = Number(found.totalBytes);
          dl.error = found.error || "";
        }
      } catch { /* Keep previous state on transient search failure. */ }

      if (dl.state === "in_progress") {
        anyInProgress = true;
      } else if (dl.state === "interrupted") {
        videoFailed = true;
        if (dl.error === "SERVER_FORBIDDEN" || dl.error === "SERVER_UNAUTHORIZED") videoForbid = true;
        videoFailReason = dl.error === "USER_CANCELED"
          ? "下载已在浏览器中被取消。"
          : videoForbid
            ? "视频链接签名已过期或无权限（403）。"
            : `下载中断（${dl.error || "网络异常"}）。`;
      }
    }
    return { anyInProgress, videoFailed, videoFailReason, videoForbid };
  }

  async function advanceBatchCore() {
    const batch = await readBatch();
    if (!batch || batch.state !== "running") return batch;

    // Recover any lesson left in "resolving" by a service-worker termination mid-fetch.
    let recovered = false;
    for (const item of batch.items) {
      if (item.status === "resolving") {
        item.status = "queued";
        item.error = "";
        recovered = true;
      }
    }
    if (recovered) await saveBatch(batch);

    for (let guard = 0; guard < batch.items.length + 2; guard += 1) {
      const active = batch.items.find((item) => item.status === "downloading");
      if (active) {
        const synced = await syncLessonDownloads(active);
        if (synced.videoFailed) {
          if (synced.anyInProgress) {
            for (const dl of active.downloads || []) {
              if (dl.kind === "video" && Number.isInteger(dl.downloadId) && dl.state === "in_progress") {
                try { await api.downloads.cancel(dl.downloadId); } catch { /* Ignore cleanup failure. */ }
                dl.state = "interrupted";
                dl.paused = false;
                dl.error = "USER_CANCELED";
              }
            }
          }
          active.status = "failed";
          active.error = synced.videoFailReason || "视频下载中断。";
          await saveBatch(batch);
        } else if (synced.anyInProgress) {
          await saveBatch(batch);
          return batch;
        } else {
          active.status = "complete";
          active.error = "";
          await saveBatch(batch);
        }
      }

      const next = batch.items.find((item) => item.status === "queued");
      if (!next) {
        batch.state = "completed";
        batch.finishedAt = Date.now();
        batch.error = "";
        if (!batch.manifestWritten) {
          try { await writeCourseManifest(batch); } catch { /* Non-fatal if manifest download fails. */ }
        }
        await saveBatch(batch);
        return batch;
      }

      next.status = "resolving";
      next.error = "";
      await saveBatch(batch);

      const raw = await fetchLessonHtml(batch.sourceTabId, batch.sourceOrigin, next.liveId);
      if (!raw?.ok) {
        if (raw?.reason === "login") {
          next.status = "queued";
          batch.state = "paused";
          batch.error = "西电智课登录已过期，请刷新原回放页重新登录后点击“继续队列”。";
          await saveBatch(batch);
          return batch;
        }
        next.status = "failed";
        next.error = raw?.error || "读取课次视频信息失败。";
        await saveBatch(batch);
        continue;
      }

      const parsed = parsePlayVideoHtml(raw.html, next.liveId);
      if (!parsed.ok) {
        if (parsed.reason === "login") {
          next.status = "queued";
          batch.state = "paused";
          batch.error = "西电智课登录已过期，请刷新原回放页重新登录后点击“继续队列”。";
          await saveBatch(batch);
          return batch;
        }
        if (parsed.reason === "generating" || parsed.reason === "missing") {
          next.status = "skipped";
          next.error = parsed.error || "该课次暂无可用视频。";
        } else {
          next.status = "failed";
          next.error = parsed.error || "解析课次视频失败。";
        }
        await saveBatch(batch);
        continue;
      }

      let subtitleText = "";
      if (batch.includeSubtitles) {
        try {
          const sub = await fetchLessonSubtitles(batch.sourceTabId, batch.sourceOrigin, next.liveId);
          if (sub?.text) subtitleText = sub.text;
        } catch { /* Subtitle absence is non-fatal. */ }
      }

      const downloads = [];
      let startError = "";
      for (let i = 0; i < parsed.media.length; i += 1) {
        const media = parsed.media[i];
        const suffix = streamFileSuffix(media, i, parsed.media.length);
        const relativeFile = `${next.lessonPrefix}_${suffix}.mp4`;
        const filename = `${batch.courseDir}/${relativeFile}`;
        try {
          const id = await api.downloads.download({
            url: media.url,
            filename,
            conflictAction: "overwrite",
            saveAs: false
          });
          if (!Number.isInteger(id)) throw new Error("下载未开始");
          downloads.push({
            kind: "video",
            role: streamRoleKey(media),
            label: media.label || suffix,
            relativeFile,
            filename,
            downloadId: id,
            state: "in_progress",
            paused: false,
            canResume: false,
            bytesReceived: 0,
            totalBytes: 0,
            error: ""
          });
        } catch {
          startError = `启动「${media.label || suffix}」下载失败。`;
          break;
        }
      }

      if (startError) {
        for (const started of downloads) {
          if (Number.isInteger(started.downloadId)) {
            try { await api.downloads.cancel(started.downloadId); } catch { /* Ignore cleanup failure. */ }
          }
        }
        next.downloads = [];
        next.status = "failed";
        next.error = startError;
        await saveBatch(batch);
        continue;
      }

      if (subtitleText) {
        const subRelative = `${next.lessonPrefix}.vtt`;
        const subFilename = `${batch.courseDir}/${subRelative}`;
        try {
          const subId = await api.downloads.download({
            url: encodeTextDataUrl("text/vtt", subtitleText),
            filename: subFilename,
            conflictAction: "overwrite",
            saveAs: false
          });
          if (Number.isInteger(subId)) {
            downloads.push({
              kind: "subtitle",
              role: "",
              label: "字幕",
              relativeFile: subRelative,
              filename: subFilename,
              downloadId: subId,
              state: "complete",
              paused: false,
              canResume: false,
              bytesReceived: 0,
              totalBytes: 0,
              error: ""
            });
          }
        } catch { /* Ignore subtitle save error. */ }
      }

      next.downloads = downloads;
      next.status = "downloading";
      await saveBatch(batch);
      return batch;
    }

    return batch;
  }

  async function startCourseBatch(message) {
    const rawIds = Array.isArray(message.liveIds) ? message.liveIds.map(String) : [];
    const wantedSet = new Set(rawIds.filter((id) => /^\d{1,20}$/.test(id)));
    if (!wantedSet.size) throw new Error("请先勾选要下载的课次。");

    const playlist = await getPlaylist(message);
    if (!playlist.supported || !playlist.lessons.length) {
      throw new Error("当前页面尚未读取到课程目录，请先打开一节回放并重新识别。");
    }

    const selected = playlist.lessons.filter((lesson) => lesson.available && wantedSet.has(lesson.liveId));
    if (!selected.length) throw new Error("所选课次当前不可下载。");

    const batch = await enqueueBatch(async () => {
      const existing = await readBatch();
      if (existing && (existing.state === "running" || existing.state === "paused")) {
        throw new Error("已有整门课下载任务正在进行，请先完成或取消当前队列。");
      }

      const tabState = Number.isInteger(message.tabId) ? await enqueue(message.tabId, () => read(message.tabId)) : null;
      const requestedTitle = typeof message.courseTitle === "string" ? message.courseTitle.trim() : "";
      const explicitTitle = requestedTitle && requestedTitle !== "课程录播" ? requestedTitle : "";
      const customTitle = explicitTitle || tabState?.titleOverride || playlist.courseTitle || requestedTitle || "课程录播";
      const safeTitle = sanitizeName(customTitle, "课程录播", 60);
      const totalCourseLessons = playlist.lessons.length;

      const items = selected.map((lesson) => {
        const names = buildLessonFileNames({
          courseTitle: safeTitle,
          index: lesson.index,
          totalLessons: totalCourseLessons,
          title: lesson.title
        });
        return {
          liveId: lesson.liveId,
          index: lesson.index,
          seq: names.seq,
          title: lesson.title,
          lessonSlug: names.lessonSlug,
          lessonPrefix: names.lessonPrefix,
          outputStem: names.outputStem,
          date: lesson.date || "",
          shortDate: lesson.shortDate || "",
          weekday: lesson.weekday || "",
          timeRange: lesson.timeRange || "",
          duration: lesson.duration || 0,
          status: "queued",
          error: "",
          downloads: []
        };
      });

      const created = {
        id: crypto.randomUUID(),
        courseKey: playlist.courseKey || "",
        courseTitle: safeTitle,
        courseDir: `西电智课/${safeTitle}`,
        manifestFilename: `西电智课/${safeTitle}/course-manifest.json`,
        sourceTabId: message.tabId,
        sourceOrigin: playlist.sourceOrigin || "",
        includeSubtitles: message.includeSubtitles !== false,
        totalCourseLessons,
        preferences: extractCourseExportPrefs(playlist.prefs, playlist.courseKey),
        state: "running",
        error: "",
        manifestWritten: false,
        manifestDownloadId: null,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        finishedAt: 0,
        items
      };
      await saveBatch(created);
      return advanceBatchCore();
    });

    return { ok: true, batch: formatBatch(batch) };
  }

  async function getCourseBatch() {
    const batch = await enqueueBatch(async () => {
      const existing = await readBatch();
      if (!existing) return null;
      if (existing.state === "running") return advanceBatchCore();
      const active = existing.items.find((item) => item.status === "downloading");
      if (active) {
        await syncLessonDownloads(active);
        await saveBatch(existing);
      }
      return existing;
    });
    return { ok: true, batch: formatBatch(batch) };
  }

  async function controlCourseBatch(action) {
    if (!["pause", "resume", "cancel", "retry_failed", "clear", "export_manifest"].includes(action)) {
      throw new Error("批量下载操作无效。");
    }
    const batch = await enqueueBatch(async () => {
      const current = await readBatch();
      if (!current) {
        if (action === "clear") return null;
        throw new Error("当前没有整门课下载任务。");
      }

      if (action === "pause") {
        if (current.state === "running") {
          current.state = "paused";
          const active = current.items.find((item) => item.status === "downloading");
          for (const dl of active?.downloads || []) {
            if (dl.kind === "video" && Number.isInteger(dl.downloadId) && dl.state === "in_progress") {
              try {
                await api.downloads.pause(dl.downloadId);
                dl.paused = true;
              } catch { /* May have just finished. */ }
            }
          }
          await saveBatch(current);
        }
        return current;
      }

      if (action === "resume") {
        if (current.state === "paused") {
          current.state = "running";
          current.error = "";
          const active = current.items.find((item) => item.status === "downloading");
          if (active) {
            await syncLessonDownloads(active);
            let mustRestartLesson = false;
            for (const dl of active.downloads || []) {
              if (dl.kind !== "video" || !Number.isInteger(dl.downloadId)) continue;
              if (dl.paused || (dl.state === "interrupted" && dl.canResume)) {
                try {
                  await api.downloads.resume(dl.downloadId);
                  dl.paused = false;
                  dl.state = "in_progress";
                } catch {
                  mustRestartLesson = true;
                }
              } else if (dl.state === "interrupted" && !dl.canResume) {
                mustRestartLesson = true;
              }
            }
            if (mustRestartLesson) {
              for (const dl of active.downloads || []) {
                if (dl.kind === "video" && Number.isInteger(dl.downloadId) && dl.state === "in_progress") {
                  try { await api.downloads.cancel(dl.downloadId); } catch { /* Ignore cleanup failure. */ }
                }
              }
              active.downloads = [];
              active.status = "queued";
              active.error = "";
            }
          }
          await saveBatch(current);
          return advanceBatchCore();
        }
        return current;
      }

      if (action === "cancel") {
        for (const item of current.items) {
          if (item.status === "downloading" || item.status === "resolving") {
            for (const dl of item.downloads || []) {
              if (dl.kind === "video" && Number.isInteger(dl.downloadId) && dl.state === "in_progress") {
                try { await api.downloads.cancel(dl.downloadId); } catch { /* Ignore cleanup failure. */ }
              }
            }
            item.status = "canceled";
          } else if (item.status === "queued") {
            item.status = "canceled";
          }
        }
        current.state = "canceled";
        current.error = "";
        current.finishedAt = Date.now();
        if (!current.manifestWritten && current.items.some((item) => item.status === "complete")) {
          try { await writeCourseManifest(current); } catch { /* Ignore manifest write failure. */ }
        }
        await saveBatch(current);
        return current;
      }

      if (action === "retry_failed") {
        let resetCount = 0;
        for (const item of current.items) {
          if (item.status === "failed" || item.status === "canceled" || item.status === "resolving") {
            item.status = "queued";
            item.error = "";
            item.downloads = [];
            resetCount += 1;
          }
        }
        if (!resetCount) throw new Error("没有需要重试的课次。");
        current.state = "running";
        current.error = "";
        current.manifestWritten = false;
        current.finishedAt = 0;
        await saveBatch(current);
        return advanceBatchCore();
      }

      if (action === "export_manifest") {
        const wrote = await writeCourseManifest(current);
        if (!wrote) throw new Error("暂无已下载完成的课次可导出清单。");
        await saveBatch(current);
        return current;
      }

      if (action === "clear") {
        if (current.state === "running" || current.state === "paused") {
          throw new Error("请先取消正在进行的下载任务。");
        }
        await saveBatch(null);
        return null;
      }

      return current;
    });

    return { ok: true, batch: formatBatch(batch) };
  }

  async function downloadChanged(delta) {
    if (!delta || !Number.isInteger(delta.id)) return;
    if (!delta.state && !delta.paused) return;
    await enqueueBatch(async () => {
      const current = await readBatch();
      if (!current) return;
      const matched = current.items.some((item) => (item.downloads || []).some((dl) => dl.downloadId === delta.id));
      if (!matched) return;
      if (current.state === "running") {
        await advanceBatchCore();
      } else {
        const active = current.items.find((item) => item.status === "downloading");
        if (active) {
          await syncLessonDownloads(active);
          await saveBatch(current);
        }
      }
    });
  }

  async function loadLesson(id, liveId, { preserveLabels = false } = {}) {
    const targetId = String(liveId || "");
    if (!/^\d{1,20}$/.test(targetId)) throw createTaggedError("课次编号无效。", "invalid");
    const payload = await readPlayer(id);
    const raw = await fetchLessonHtml(payload.sourceTabId, payload.sourceOrigin, targetId);
    if (!raw?.ok) throw createTaggedError(raw?.error || "加载课次视频失败，请重试。", raw?.reason || "network");
    const parsed = parsePlayVideoHtml(raw.html, targetId);
    if (!parsed.ok) throw createTaggedError(parsed.error, parsed.reason);
    const updated = await updatePlayer(id, (latest) => {
      // Do not clobber a newer lesson switch if a background auto-refresh finishes late.
      if (preserveLabels && latest.currentLiveId && latest.currentLiveId !== targetId) return null;
      const lesson = latest.lessons?.find((item) => item.liveId === targetId);
      const lessonTitle = lesson?.title || (preserveLabels ? latest.lessonTitle || "" : "");
      const media = preserveLabels
        ? parsed.media.map((item) => {
          const existing = latest.media?.find((old) => old.key === item.key);
          return existing?.label ? { ...item, label: existing.label } : item;
        })
        : parsed.media;
      return {
        ...latest,
        currentLiveId: targetId,
        lessonTitle,
        media
      };
    });
    if (preserveLabels && updated.currentLiveId && updated.currentLiveId !== targetId) {
      return {
        ok: true,
        courseKey: updated.courseKey || "",
        courseTitle: updated.courseTitle,
        lessonTitle: updated.lessonTitle || "",
        currentLiveId: updated.currentLiveId,
        media: updated.media
      };
    }
    return {
      ok: true,
      courseKey: updated.courseKey || "",
      courseTitle: updated.courseTitle,
      lessonTitle: updated.lessonTitle || "",
      currentLiveId: targetId,
      media: updated.media
    };
  }

  function maxSignature(items = []) {
    return items.reduce((max, item) => Math.max(max, signatureTime(item?.url)), 0);
  }

  async function playerData(id, refresh, auto = false) {
    let payload = await readPlayer(id);
    let notice = "";
    if (refresh) {
      const currentLiveId = payload.currentLiveId || payload.liveId || "";
      const previousSig = maxSignature(payload.media);
      const latest = currentLiveId && currentLiveId !== payload.liveId ? null : await view(payload.sourceTabId);
      const sameLesson = !currentLiveId || latest?.liveId === currentLiveId;
      const hasFresherSig = !!(latest?.supported && sameLesson && latest.media.length >= 1 && maxSignature(latest.media) > previousSig);
      const hasMoreStreams = !auto && !!(latest?.supported && sameLesson && latest.media.length > payload.media.length);
      const latestHasFresher = hasFresherSig || hasMoreStreams;

      if (latestHasFresher) {
        payload = await updatePlayer(id, (current) => ({
          ...current,
          courseTitle: latest.courseTitle,
          media: latest.media,
          liveId: latest.liveId || current.liveId,
          currentLiveId: latest.liveId || current.currentLiveId,
          sourceOrigin: latest.sourceOrigin || current.sourceOrigin
        }));
      } else if (currentLiveId) {
        try {
          const refreshed = await loadLesson(id, currentLiveId, { preserveLabels: true });
          return {
            ok: true,
            courseKey: refreshed.courseKey || "",
            courseTitle: refreshed.courseTitle,
            lessonTitle: refreshed.lessonTitle || "",
            currentLiveId,
            media: refreshed.media,
            prefs: await progressStore.getPrefs(),
            notice: ""
          };
        } catch (error) {
          if (auto) throw error;
          if (latest?.supported && sameLesson && latest.media.length >= 1) {
            payload = await updatePlayer(id, (current) => ({ ...current, courseTitle: latest.courseTitle, media: latest.media }));
          } else {
            notice = error?.message || "原回放页已关闭或尚未识别到可用视频，当前保留上次的视频源。";
          }
        }
      } else if (latest?.supported && sameLesson && latest.media.length >= 1) {
        payload = await updatePlayer(id, (current) => ({ ...current, courseTitle: latest.courseTitle, media: latest.media }));
      } else {
        if (auto) throw createTaggedError("原回放页已关闭，无法自动续签视频源。请重新打开原回放页面并重新识别。", "missing");
        notice = "原回放页已关闭或尚未识别到可用视频，当前保留上次的视频源。";
      }
    }
    return {
      ok: true,
      courseKey: payload.courseKey || "",
      courseTitle: payload.courseTitle,
      lessonTitle: payload.lessonTitle || "",
      currentLiveId: payload.currentLiveId || payload.liveId || "",
      media: payload.media,
      prefs: await progressStore.getPrefs(),
      notice
    };
  }

  async function subtitles(message) {
    const source = message.id !== undefined ? await readPlayer(message.id) : await enqueue(message.tabId, () => read(message.tabId));
    const tabId = source.sourceTabId ?? source.tabId;
    const item = source.media.find((media) => media.key === message.key);
    if (!item) throw new Error("找不到这个画面的字幕，请重新识别回放。");
    if (item.liveId) {
      const fetched = await fetchLessonSubtitles(tabId, source.sourceOrigin || "", item.liveId);
      if (fetched?.text) return { ok: true, text: fetched.text };
      if (fetched?.failed) throw new Error("读取课程字幕失败，请确认原回放页已登录后重试，或导入本地字幕。");
      throw new Error("这个画面没有可用的课程字幕，可以导入 SRT 或 VTT 文件。");
    }
    const target = item.documentId ? { tabId, documentIds: [item.documentId] } : { tabId, frameIds: [item.frameId ?? 0] };
    let result;
    try {
      await tabFor(tabId);
      const state = source.sourceTabId !== undefined ? await enqueue(tabId, () => read(tabId)) : source;
      const frame = state.frames[item.frameId ?? 0];
      const observedUrl = (frame?.documentId || "") === (item.documentId || "") ? frame?.subtitleUrl : "";
      const [injection] = await api.scripting.executeScript({ target, func: readCourseSubtitles, args: [item.key, item.frameUrl || "", observedUrl || ""] });
      result = injection?.result;
    } catch { /* The source tab or iframe may have closed. */ }
    if (!result || result.stale) {
      const fallbackLiveId = source.currentLiveId || source.liveId || "";
      if (message.id !== undefined && fallbackLiveId && source.sourceOrigin) {
        const fetched = await fetchLessonSubtitles(tabId, source.sourceOrigin, fallbackLiveId);
        if (fetched?.text) return { ok: true, text: fetched.text };
        if (fetched?.failed) throw new Error("读取课程字幕失败，请确认原回放页已登录后重试，或导入本地字幕。");
        throw new Error("这个画面没有可用的课程字幕，可以导入 SRT 或 VTT 文件。");
      }
      throw new Error("请打开对应课次的原回放页，重新识别后读取课程字幕，或导入本地字幕。");
    }
    if (result.text || result.cues?.length) return { ok: true, ...result };
    if (result.failed) throw new Error("读取课程字幕失败，请确认原回放页已登录后重试，或导入本地字幕。");
    throw new Error("这个画面没有可用的课程字幕，可以导入 SRT 或 VTT 文件。");
  }

  async function dispatch(message, sender = {}) {
    if (sender.id !== api.runtime.id) throw new Error("请求来源无效。" );
    if (message?.type === "PAGE_SNAPSHOT") return snapshot(message, sender);
    if (!sender.url?.startsWith(api.runtime.getURL(""))) throw new Error("请通过扩展面板操作。" );
    const tabId = message?.tabId;
    switch (message?.type) {
      case "OPEN_PLAYER": return openPlayer(tabId);
      case "GET_PLAYER": return playerData(message.id, !!message.refresh, !!message.auto);
      case "GET_PLAYLIST": return getPlaylist(message);
      case "LOAD_LESSON": return loadLesson(message.id, message.liveId);
      case "START_COURSE_BATCH": return startCourseBatch(message);
      case "GET_COURSE_BATCH": return getCourseBatch();
      case "CONTROL_COURSE_BATCH": return controlCourseBatch(message.action);
      case "SAVE_PROGRESS": {
        const record = await progressStore.save({
          liveId: message.liveId,
          courseKey: message.courseKey || "",
          time: Number(message.time) || 0,
          duration: Number(message.duration) || 0,
          ended: !!message.ended
        });
        return { ok: true, record };
      }
      case "TOGGLE_WATCHED": {
        const record = await progressStore.toggleWatched(message.liveId, message.courseKey || "");
        return { ok: true, record };
      }
      case "GET_PROGRESS":
        return { ok: true, progress: await progressStore.getAll(), prefs: await progressStore.getPrefs() };
      case "SET_PLAYER_PREFS": {
        const patch = {};
        for (const field of ["autoPlayNext", "rate", "volume", "captionsEnabled", "audio", "offset", "courseKey"]) {
          if (Object.prototype.hasOwnProperty.call(message, field)) patch[field] = message[field];
        }
        return { ok: true, prefs: await progressStore.setPrefs(patch) };
      }
      case "GET_SUBTITLES": return subtitles(message);
      case "GET_STATE": return view(tabId);
      case "SCAN_TAB": return scan(tabId);
      case "SET_TITLE": return edit(tabId, (state) => { state.titleOverride = sanitizeName(message.value, "课程录播", 60); });
      case "RENAME_MEDIA": return edit(tabId, (state) => {
        const media = state.media.find((item) => item.key === message.key);
        if (!media) throw new Error("画面已更新，请重新识别。" );
        media.label = sanitizeName(message.value, "画面", 32);
      });
      case "SET_OPTIONS":
        await api.storage.local.set({ saveAs: !!message.saveAs });
        return { ok: true };
      case "DOWNLOAD_MEDIA": return download(tabId, [message.key]);
      case "DOWNLOAD_SELECTED":
        if (!Array.isArray(message.keys) || !message.keys.length || !message.keys.every(key => typeof key === "string")) throw new Error("请先勾选要下载的画面。");
        return download(tabId, message.keys);
      case "DOWNLOAD_ALL": return download(tabId, null);
      case "CONTROL_DOWNLOAD": return edit(tabId, async (state) => {
        const media = state.media.find((item) => item.key === message.key);
        if (!Number.isInteger(media?.downloadId)) throw new Error("找不到下载任务。" );
        if (!["pause", "resume", "cancel"].includes(message.action)) throw new Error("下载操作无效。" );
        await api.downloads[message.action](media.downloadId);
      });
      default: throw new Error("不支持的操作。" );
    }
  }

  async function recordResponse(details) {
    if (details.tabId < 0 || closedTabs.has(details.tabId) || ![200, 206].includes(details.statusCode)) return;
    const subtitle = details.method === "GET" && isCourseSubtitleUrl(details.url);
    if (!subtitle && !isMediaUrl(details.url)) return;
    const contentType = details.responseHeaders?.find((header) => header.name.toLowerCase() === "content-type")?.value || "";
    if (!subtitle && contentType && !/^(?:video\/(?:mp4|x-mp4)|application\/(?:octet-stream|mp4)|binary\/octet-stream)(?:;|$)/i.test(contentType.trim())) return;
    // Do not collect a matching video embedded on an unrelated website.
    try { await tabFor(details.tabId); } catch { return; }
    await enqueue(details.tabId, async () => {
      const state = await read(details.tabId);
      const frame = state.frames[details.frameId];
      if (frame?.documentId && details.documentId && frame.documentId !== details.documentId) return;
      if (subtitle) {
        const lesson = parseHttpUrl(frame?.url)?.searchParams.get("workDetailId");
        if (lesson && parseHttpUrl(details.url)?.searchParams.get("workDetailId") !== lesson) return;
        const nextDocumentId = details.documentId || frame?.documentId;
        if (frame?.subtitleUrl === details.url && frame?.documentId === nextDocumentId) return;
        state.frames[details.frameId] = { ...frame, documentId: nextDocumentId, subtitleUrl: details.url };
        await save(state);
        return;
      }
      const changed = upsertMedia(state, {
        url: details.url, frameId: details.frameId ?? 0, documentId: details.documentId,
        frameUrl: frame?.url, size: responseSize(details.responseHeaders), source: "network"
      }, details.timeStamp || Date.now());
      if (changed) await save(state);
    });
  }

  async function tabUpdated(tabId, changeInfo) {
    if (changeInfo.status === "loading" || changeInfo.url) {
      await enqueue(tabId, async () => {
        const existing = (await api.storage.session.get(storageKey(tabId)))[storageKey(tabId)];
        if (!existing) return;
        if (changeInfo.status !== "loading" && changeInfo.url) {
          const prevUrl = existing.frames?.[0]?.url || "";
          if (prevUrl && prevUrl.split("#")[0] === changeInfo.url.split("#")[0]) return;
        }
        await save(emptyState(tabId));
      });
    }
  }

  async function tabRemoved(tabId) {
    closedTabs.add(tabId);
    await enqueue(tabId, () => api.storage.session.remove(storageKey(tabId)));
    const entries = await api.storage.session.get(null);
    for (const [key, entry] of Object.entries(entries)) {
      if (key.startsWith("player:") && entry?.playerTabId === tabId) await api.storage.session.remove(key);
    }
  }

  return { dispatch, recordResponse, tabUpdated, tabRemoved, downloadChanged };
}
