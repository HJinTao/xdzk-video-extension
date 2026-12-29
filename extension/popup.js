import { formatBytes, formatDuration, recordingInfo } from "./lib/media.js";
import { bindSubtitles } from "./lib/subtitles.js";
import { createLecturePlayer } from "./lib/lecture-player.js";
import { bindPlaybackSpeed } from "./lib/playback-speed.js";
import { computeWatchStatus } from "./lib/watch-progress.js";

const $ = (id) => document.getElementById(id);
const $input = (id) => /** @type {HTMLInputElement} */ (document.getElementById(id));
const $button = (id) => /** @type {HTMLButtonElement} */ (document.getElementById(id));
const $progress = (id) => /** @type {HTMLProgressElement} */ (document.getElementById(id));
const $template = (id) => /** @type {HTMLTemplateElement} */ (document.getElementById(id));
const cards = new Map();
const lessonRows = new Map();
const selectedLessonIds = new Set();
let tabId;
let state;
let poll;
let busy = false;
let batchBusy = false;
let pollInFlight = false;
let pendingRefresh = false;
let titleDirty = false;
let savingTitle;
let savingOptions;
let includeNewFiles = true;
let nextCardId = 0;
let playlistLoadedFor = "";
let playlistLoading = false;
let playlistError = "";
let activeMode = "lesson";
let courseData = null;
let courseBatch = null;
let selectionInitializedFor = "";
let pageClosed = false;

function isAlive() {
  return !pageClosed && typeof document !== "undefined" && typeof document?.getElementById === "function";
}

function padSeq(index, total) {
  const digits = Math.max(2, String(Math.max(1, Number(total) || 1)).length);
  return String(Math.max(1, Number(index) || 1)).padStart(digits, "0");
}

function updateCourseTabBadge() {
  const badge = $("course-tab-badge");
  if (!badge) return;
  if (courseBatch?.summary && (courseBatch.state === "running" || courseBatch.state === "paused")) {
    const prefix = courseBatch.state === "paused" ? "暂停 " : "";
    badge.textContent = `${prefix}${courseBatch.summary.completed}/${courseBatch.summary.total}`;
    badge.hidden = false;
    return;
  }
  const availableCount = (courseData?.lessons || []).filter((item) => item.available).length;
  if (availableCount > 0) {
    badge.textContent = `${availableCount} 节`;
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
}

function setMode(mode, focusTab = false) {
  activeMode = mode === "course" ? "course" : "lesson";
  const isCourse = activeMode === "course";
  const lessonTab = $button("tab-lesson");
  const courseTab = $button("tab-course");
  lessonTab.setAttribute("aria-selected", String(!isCourse));
  courseTab.setAttribute("aria-selected", String(isCourse));
  lessonTab.tabIndex = isCourse ? -1 : 0;
  courseTab.tabIndex = isCourse ? 0 : -1;
  $("panel-lesson").hidden = isCourse;
  $("panel-course").hidden = !isCourse;
  if (focusTab) (isCourse ? courseTab : lessonTab).focus();
  if (isCourse) {
    if (!courseData && state?.liveId) void loadCoursePlaylist(state.liveId, true);
    void refreshBatchOnly();
    renderCoursePanel();
  }
}

async function loadCoursePlaylist(liveId, force = false) {
  if (!isAlive()) return;
  const chip = $("playlist-progress");
  if (!liveId) {
    playlistLoadedFor = "";
    playlistError = "";
    courseData = null;
    if (chip) chip.hidden = true;
    updateCourseTabBadge();
    renderCoursePanel();
    return;
  }
  if (!force && playlistLoadedFor === liveId) return;
  playlistLoadedFor = liveId;
  playlistLoading = true;
  playlistError = "";
  renderCoursePanel();
  try {
    const result = await send("GET_PLAYLIST");
    if (!isAlive()) return;
    if (!result?.supported || !Array.isArray(result.lessons) || !result.lessons.length) {
      courseData = null;
      if (chip) chip.hidden = true;
    } else {
      courseData = result;
      if (!titleDirty && result.courseTitle && ($input("course-name").value === "课程录播" || !$input("course-name").value)) {
        $input("course-name").value = result.courseTitle;
        $("course-name").title = result.courseTitle;
      }
      const selectionKey = result.courseKey || result.courseTitle || liveId;
      if (selectionInitializedFor !== selectionKey) {
        selectionInitializedFor = selectionKey;
        selectedLessonIds.clear();
        for (const lesson of result.lessons) {
          if (lesson.available) selectedLessonIds.add(lesson.liveId);
        }
      }
      if (chip) {
        const available = result.lessons.filter((lesson) => lesson.available);
        const progress = result.progress || {};
        const watched = available.filter((lesson) => computeWatchStatus(progress[lesson.liveId]) === "watched").length;
        chip.textContent = `同课程 ${available.length} 节 · 已看 ${watched} 节`;
        chip.title = "点击切换到整门课批量下载";
        chip.hidden = false;
      }
    }
  } catch (error) {
    if (!isAlive()) return;
    playlistLoadedFor = "";
    playlistError = error?.message || "读取课程目录失败，请确认回放页已登录。";
    if (!courseData && chip) chip.hidden = true;
  } finally {
    playlistLoading = false;
    if (isAlive()) {
      updateCourseTabBadge();
      renderCoursePanel();
    }
  }
}

async function send(type, fields = {}) {
  const result = await chrome.runtime.sendMessage({ type, tabId, ...fields });
  if (!result?.ok) throw new Error(result?.error || "扩展暂时没有响应，请重新打开面板。");
  return result;
}

function notice(message = "", error = false) {
  $("notice").textContent = message;
  $("notice").hidden = !message;
  $("notice").classList.toggle("error", error);
}

function selectedFiles() {
  return (state?.media || []).filter(item => cards.get(item.key)?.querySelector(".file-check").checked);
}

function fileSize(item) {
  return item.size > 0 ? item.size : Math.max(0, item.download?.totalBytes || 0);
}

function updateSelection() {
  const selected = selectedFiles();
  const total = state?.media?.length || 0;
  const all = $input("select-all");
  all.checked = total > 0 && selected.length === total;
  all.indeterminate = selected.length > 0 && selected.length < total;
  all.disabled = !total;
  const bytes = selected.reduce((sum, item) => sum + fileSize(item), 0);
  const unknown = selected.filter(item => !fileSize(item)).length;
  let size = bytes ? formatBytes(bytes) : "0 B";
  if (unknown) size = bytes ? `至少 ${size}（${unknown} 项大小待获取）` : "大小待获取";
  const summary = `已选 ${selected.length} 个文件 · ${size}`;
  if ($("selection-total").textContent !== summary) $("selection-total").textContent = summary;
  $button("download-selected").disabled = busy || !selected.length;
}

function updateCourseSelection() {
  const lessons = courseData?.lessons || [];
  const available = lessons.filter((item) => item.available);
  const selected = available.filter((item) => selectedLessonIds.has(item.liveId));
  const batchLocked = courseBatch && (courseBatch.state === "running" || courseBatch.state === "paused");
  const all = $input("course-select-all");
  all.checked = available.length > 0 && selected.length === available.length;
  all.indeterminate = selected.length > 0 && selected.length < available.length;
  all.disabled = !available.length || !!batchLocked;
  $input("batch-subtitles").disabled = !!batchLocked;
  const text = available.length
    ? `已选 ${selected.length} / ${available.length} 节课`
    : "暂无可下载课次";
  if ($("course-selection-total").textContent !== text) $("course-selection-total").textContent = text;
  $button("start-course-batch").disabled = batchBusy || !!batchLocked || !selected.length;
  $("start-course-batch-label").textContent = batchLocked ? "队列正在执行中" : `批量下载所选课次（${selected.length} 节）`;
}

function formatBatchItemBadge(batchItem, lesson) {
  if (batchItem) {
    if (batchItem.status === "complete") return { text: "已完成", status: "complete" };
    if (batchItem.status === "resolving") return { text: "取源中", status: "resolving" };
    if (batchItem.status === "downloading") {
      const videos = (batchItem.downloads || []).filter((dl) => dl.kind === "video");
      const total = videos.reduce((sum, dl) => sum + (dl.totalBytes || 0), 0);
      const recv = videos.reduce((sum, dl) => sum + (dl.bytesReceived || 0), 0);
      const pct = total > 0 ? ` ${Math.min(99, Math.round(recv / total * 100))}%` : "";
      return { text: courseBatch?.state === "paused" ? `已暂停${pct}` : `下载中${pct}`, status: "downloading" };
    }
    if (batchItem.status === "queued") return { text: "排队中", status: "queued" };
    if (batchItem.status === "skipped") return { text: "无回放", status: "skipped" };
    if (batchItem.status === "failed") return { text: "失败", status: "failed" };
    if (batchItem.status === "canceled") return { text: "已取消", status: "canceled" };
  }
  if (!lesson.available) return { text: "未开课", status: "unavailable" };
  return null;
}

function renderBatchBanner() {
  const banner = $("batch-banner");
  if (!courseBatch || !Array.isArray(courseBatch.items) || !courseBatch.items.length) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  const summary = courseBatch.summary || { total: courseBatch.items.length, completed: 0, failed: 0, skipped: 0, activeLessonTitle: "", activeSeq: "" };
  const doneCount = summary.completed + summary.failed + summary.skipped;
  const total = Math.max(1, summary.total);
  const activeItem = courseBatch.items.find((item) => item.status === "downloading" || item.status === "resolving");
  let activeFraction = 0;
  let activeBytesInfo = "";
  if (activeItem?.downloads?.length) {
    const videos = activeItem.downloads.filter((dl) => dl.kind === "video");
    const totalBytes = videos.reduce((sum, dl) => sum + (dl.totalBytes || 0), 0);
    const recvBytes = videos.reduce((sum, dl) => sum + (dl.bytesReceived || 0), 0);
    if (totalBytes > 0) {
      activeFraction = Math.min(0.99, Math.max(0, recvBytes / totalBytes));
      activeBytesInfo = `${formatBytes(recvBytes)} / ${formatBytes(totalBytes)}`;
    }
  }

  const pct = courseBatch.state === "completed" ? 100 : Math.min(100, Math.round(((doneCount + activeFraction) / total) * 100));
  $progress("batch-progress").value = pct;
  $("batch-metrics").textContent = `${summary.completed} / ${summary.total} 节 · ${pct}%`;

  if (courseBatch.state === "running") {
    $("batch-title").textContent = summary.activeLessonTitle
      ? `正在下载 ${summary.activeSeq} ${summary.activeLessonTitle}`
      : "正在按序准备课次…";
    $("batch-detail").textContent = [activeBytesInfo, `保存至 下载/${courseBatch.courseDir}/`].filter(Boolean).join(" · ");
  } else if (courseBatch.state === "paused") {
    $("batch-title").textContent = "整课下载队列已暂停";
    $("batch-detail").textContent = [activeBytesInfo, `已完成 ${summary.completed} 节`].filter(Boolean).join(" · ");
  } else if (courseBatch.state === "completed") {
    $("batch-title").textContent = summary.failed
      ? `队列结束 · 成功 ${summary.completed} 节，失败 ${summary.failed} 节`
      : `全部下载完成（共 ${summary.completed} 节）`;
    $("batch-detail").textContent = `已保存至 下载/${courseBatch.courseDir}/，可点下方「复制合成命令」生成 B 站合集视频。`;
  } else {
    $("batch-title").textContent = `队列已取消 · 已完成 ${summary.completed} 节`;
    $("batch-detail").textContent = summary.completed ? `已完成的课次保留在 下载/${courseBatch.courseDir}/` : "尚未完成任何课次。";
  }

  const errorEl = $("batch-error");
  const failedItem = !courseBatch.error ? courseBatch.items.find((item) => item.status === "failed" && item.error) : null;
  const errMsg = courseBatch.error || (failedItem ? `第 ${failedItem.seq} 讲：${failedItem.error}` : "");
  errorEl.textContent = errMsg;
  errorEl.hidden = !errMsg;

  const pauseResume = $button("batch-pause-resume");
  const retryBtn = $button("batch-retry");
  const manifestBtn = $button("batch-export-manifest");
  const cancelClear = $button("batch-cancel-clear");

  const isRunning = courseBatch.state === "running";
  const isPaused = courseBatch.state === "paused";
  const hasRetryable = (courseBatch.state === "completed" || courseBatch.state === "canceled") &&
    courseBatch.items.some((item) => item.status === "failed" || item.status === "canceled");

  pauseResume.hidden = !(isRunning || isPaused);
  pauseResume.textContent = isPaused ? "继续队列" : "暂停队列";
  pauseResume.classList.toggle("primary", isPaused);
  pauseResume.disabled = batchBusy;

  retryBtn.hidden = !hasRetryable;
  retryBtn.disabled = batchBusy;

  manifestBtn.hidden = summary.completed < 1 || isRunning;
  manifestBtn.disabled = batchBusy;

  cancelClear.hidden = false;
  cancelClear.textContent = (isRunning || isPaused) ? "取消队列" : "返回重选";
  cancelClear.disabled = batchBusy;
}

function makeLessonRow(liveId) {
  const row = /** @type {HTMLElement} */ (document.importNode($template("course-lesson-template").content.firstElementChild, true));
  row.dataset.liveId = liveId;
  const check = /** @type {HTMLInputElement} */ (row.querySelector(".lesson-check"));
  check.addEventListener("change", () => {
    if (check.checked) selectedLessonIds.add(liveId);
    else selectedLessonIds.delete(liveId);
    updateCourseSelection();
  });
  return row;
}

function renderCoursePanel() {
  renderBatchBanner();
  const lessons = courseData?.lessons || [];
  const emptyEl = $("course-empty");
  const listEl = $("course-lesson-list");
  $button("refresh-course-list").disabled = playlistLoading || busy;
  $("refresh-course-label").textContent = playlistLoading ? "读取中…" : "刷新目录";

  if (!lessons.length) {
    listEl.hidden = true;
    emptyEl.hidden = false;
    if (playlistLoading) {
      $("course-empty-title").textContent = "正在读取课程目录";
      $("course-empty-desc").textContent = "请稍候，正在拉取同课程全部课次…";
    } else if (playlistError) {
      $("course-empty-title").textContent = "未能读取课程目录";
      $("course-empty-desc").textContent = playlistError;
    } else {
      $("course-empty-title").textContent = "暂未识别到课程目录";
      $("course-empty-desc").textContent = "请先在学校原回放页面播放几秒，再点右上角“刷新目录”。";
    }
    updateCourseSelection();
    return;
  }

  emptyEl.hidden = true;
  listEl.hidden = false;

  const batchMap = new Map();
  if (courseBatch && (!courseData?.courseKey || !courseBatch.courseKey || courseBatch.courseKey === courseData.courseKey)) {
    for (const item of courseBatch.items || []) batchMap.set(item.liveId, item);
  }
  const batchLocked = !!(courseBatch && (courseBatch.state === "running" || courseBatch.state === "paused"));

  const validIds = new Set(lessons.map((item) => item.liveId));
  for (const [id, row] of lessonRows) {
    if (!validIds.has(id)) {
      row.remove();
      lessonRows.delete(id);
    }
  }

  lessons.forEach((lesson, idx) => {
    let row = lessonRows.get(lesson.liveId);
    if (!row) {
      row = makeLessonRow(lesson.liveId);
      lessonRows.set(lesson.liveId, row);
    }
    const seq = padSeq(lesson.index || idx + 1, lessons.length);
    const check = /** @type {HTMLInputElement} */ (row.querySelector(".lesson-check"));
    check.checked = lesson.available && selectedLessonIds.has(lesson.liveId);
    check.disabled = !lesson.available || batchLocked;
    check.setAttribute("aria-label", `选择第 ${seq} 讲 ${lesson.title}`);
    row.classList.toggle("is-disabled", !lesson.available);

    row.querySelector(".lesson-seq").textContent = seq;
    const titleEl = /** @type {HTMLElement} */ (row.querySelector(".lesson-title"));
    titleEl.textContent = lesson.title;
    titleEl.title = lesson.title;

    const metaParts = [lesson.shortDate || lesson.date, lesson.timeRange, lesson.duration ? formatDuration(lesson.duration) : ""].filter(Boolean);
    const batchItem = batchMap.get(lesson.liveId);
    if (batchItem?.error && (batchItem.status === "failed" || batchItem.status === "skipped")) {
      metaParts.push(batchItem.error);
    }
    row.querySelector(".lesson-meta").textContent = metaParts.join(" · ") || "课程回放";

    const badge = /** @type {HTMLElement} */ (row.querySelector(".lesson-badge"));
    const badgeState = formatBatchItemBadge(batchItem, lesson);
    if (badgeState) {
      badge.hidden = false;
      badge.textContent = badgeState.text;
      badge.dataset.status = badgeState.status;
    } else if (lesson.liveId === courseData?.currentLiveId) {
      badge.hidden = false;
      badge.textContent = "当前";
      badge.dataset.status = "downloading";
    } else {
      badge.hidden = true;
      delete badge.dataset.status;
    }

    const position = listEl.children[idx];
    if (position !== row) listEl.insertBefore(row, position || null);
  });

  updateCourseSelection();
}

async function act(operation) {
  if (busy || !isAlive()) return;
  busy = true;
  $button("download-selected").disabled = true;
  $button("open-player").disabled = true;
  $button("scan").disabled = true;
  try {
    const result = await operation();
    if (isAlive() && result?.media) render(result);
    return result;
  } catch (error) {
    if (isAlive()) notice(error.message, true);
  } finally {
    busy = false;
    if (isAlive()) {
      $button("scan").disabled = false;
      updateSelection();
      $button("open-player").disabled = (state?.media?.length || 0) < 1;
      renderCoursePanel();
      if (pendingRefresh) {
        pendingRefresh = false;
        void refreshState();
      }
    }
  }
}

async function actBatch(operation) {
  if (batchBusy || !isAlive()) return;
  batchBusy = true;
  renderCoursePanel();
  try {
    const result = await operation();
    if (!isAlive()) return;
    if (result && Object.prototype.hasOwnProperty.call(result, "batch")) {
      courseBatch = result.batch;
    }
    updateCourseTabBadge();
    syncPolling();
  } catch (error) {
    if (isAlive()) notice(error.message, true);
  } finally {
    batchBusy = false;
    if (isAlive()) renderCoursePanel();
  }
}

async function persistTitle() {
  if (savingTitle) await savingTitle;
  if (!titleDirty) return;
  const value = $input("course-name").value;
  titleDirty = false;
  savingTitle = send("SET_TITLE", { value })
    .then(render)
    .catch((err) => {
      titleDirty = true;
      throw err;
    })
    .finally(() => { savingTitle = null; });
  await savingTitle;
}

function updateProgress(card, media) {
  const item = media.download;
  const status = card.querySelector(".download-status");
  const button = card.querySelector(".download-button");
  const control = card.querySelector(".control-button");
  const error = card.querySelector(".card-error");
  status.hidden = !item;
  error.hidden = true;
  button.disabled = item?.state === "in_progress";
  button.textContent = item?.state === "complete" ? "再次下载" : item?.state === "in_progress" ? "下载中…" : "下载视频";
  if (item) {
    const total = item.totalBytes > 0 ? item.totalBytes : media.size;
    const percentage = total > 0 ? Math.min(100, Math.max(0, item.bytesReceived / total * 100)) : 0;
    const progress = card.querySelector("progress");
    if (total > 0 || item.state === "complete") progress.value = item.state === "complete" ? 100 : percentage;
    else progress.removeAttribute("value");
    card.querySelector(".progress-label").textContent = item.state === "complete" ? "已保存到本地" :
      item.state === "interrupted" ? "下载已中断" : item.paused ? "已暂停" : `${item.bytesReceived ? formatBytes(item.bytesReceived) : "0 B"} / ${formatBytes(total)}  ·  ${Math.round(percentage)}%`;
    control.hidden = item.state === "complete" || (item.state === "interrupted" && !item.canResume);
    control.textContent = item.paused || item.state === "interrupted" ? "继续下载" : "暂停";
    control.dataset.action = item.paused || item.state === "interrupted" ? "resume" : "pause";
    if (item.state === "interrupted") {
      error.hidden = false;
      error.textContent = item.error === "USER_CANCELED" ? "下载已取消，可点击“下载视频”重新开始。" : "下载中断。可以尝试继续；若链接失效，请刷新回放后重新识别再下载。";
    }
  }
  if (media.downloadError) { error.textContent = media.downloadError; error.hidden = false; }
}

function makeCard(key) {
  const card = /** @type {any} */ (document.importNode($template("media-template").content.firstElementChild, true));
  card.dataset.key = key;
  const check = card.querySelector(".file-check");
  check.checked = includeNewFiles;
  check.addEventListener("change", () => { updateSelection(); includeNewFiles = $input("select-all").checked; });
  const details = card.querySelector(".file-details");
  const more = card.querySelector(".file-tools");
  details.id = "file-details-" + ++nextCardId;
  more.setAttribute("aria-controls", details.id);
  more.addEventListener("click", () => {
    details.hidden = !details.hidden;
    more.setAttribute("aria-expanded", String(!details.hidden));
    if (details.hidden && !card.querySelector(".preview").hidden) card.querySelector(".preview-button").click();
  });
  const video = card.querySelector("video");
  card.subtitles = bindSubtitles(card.querySelector(".subtitles"), video, (key) => send("GET_SUBTITLES", { key }));
  card.subtitles.setSource(key);
  const speed = bindPlaybackSpeed(card.querySelector(".speed-control"), (value) => { video.defaultPlaybackRate = value; video.playbackRate = value; });
  card.speed = speed;
  video.addEventListener("ratechange", () => speed.set(video.playbackRate));
  const name = card.querySelector(".channel-name");
  name.addEventListener("change", () => {
    card.pendingName = send("RENAME_MEDIA", { key, value: name.value }).then(render);
    card.pendingName.catch((error) => notice(error.message, true));
  });
  card.querySelector(".preview-button").addEventListener("click", () => {
    const panel = card.querySelector(".preview");
    panel.hidden = !panel.hidden;
    card.querySelector(".preview-button").setAttribute("aria-expanded", String(!panel.hidden));
    card.querySelector(".preview-button").textContent = panel.hidden ? "预览画面" : "收起预览";
    if (panel.hidden) {
      video.pause();
      card.player?.reset();
    } else {
      card.querySelector(".preview-error").hidden = true;
      if (card.player) {
        card.player.url = card.media.url;
        if (video.readyState > 0) video.load();
      } else {
        card.player = createLecturePlayer(video, card.media.url);
      }
      card.subtitles.ensureCourse();
      video.play().catch(() => {});
    }
  });
  card.querySelector("video").addEventListener("error", () => { card.querySelector(".preview-error").hidden = false; });
  card.querySelector(".copy-button").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(card.media.url);
      notice("已复制完整视频链接。链接失效时，请回到播放页重新识别。");
    } catch { notice("浏览器未允许复制，请使用“下载视频”保存。", true); }
  });
  card.querySelector(".download-button").addEventListener("click", () => { void act(async () => {
    await persistTitle();
    if (savingOptions) await savingOptions;
    if (card.pendingName) await card.pendingName;
    const result = await send("DOWNLOAD_MEDIA", { key });
    notice(result.failed ? "下载未开始，请查看画面下方提示。" : "已交给浏览器下载，可以关闭这个面板。", !!result.failed);
    return result;
  }); });
  card.querySelector(".control-button").addEventListener("click", (event) => {
    const action = event.currentTarget.dataset.action;
    void act(() => send("CONTROL_DOWNLOAD", { key, action }));
  });
  return card;
}

function render(next) {
  state = next;
  $("workspace").hidden = !next.supported;
  $("unsupported").hidden = next.supported;
  const headerPill = $("header-pill");
  if (headerPill) {
    const pillState = !next.supported ? "unsupported" : next.media.length ? "ready" : "waiting";
    headerPill.dataset.state = pillState;
    headerPill.textContent = pillState === "unsupported" ? "非回放页" : pillState === "ready" ? "已就绪" : "等待识别";
  }
  syncPolling();
  if (!next.supported) return;
  if (!titleDirty && document.activeElement !== $("course-name")) $input("course-name").value = next.courseTitle;
  $("course-name").title = next.courseTitle;
  $input("save-as").checked = !!next.options.saveAs;
  const summary = next.media.length === 1 ? "已识别 1 路（单画面看课；若有双路请先分别播放）" :
    next.media.length ? `已识别 ${next.media.length} 路画面` : "等待回放视频加载";
  if ($("summary").textContent !== summary) $("summary").textContent = summary;
  $("empty").hidden = next.media.length > 0;
  $button("open-player").disabled = busy || next.media.length < 1;
  const openLabel = $("open-player-label");
  if (openLabel) openLabel.textContent = next.media.length === 1 ? "单画面看课" : "同步看课";
  void loadCoursePlaylist(next.liveId || "");
  const keys = new Set(next.media.map((media) => media.key));
  for (const [key, card] of cards) if (!keys.has(key)) { card.subtitles?.destroy(); card.speed?.destroy(); card.player?.destroy(); card.remove(); cards.delete(key); }
  if (!cards.size) includeNewFiles = true;
  next.media.forEach((media, index) => {
    let card = cards.get(media.key);
    if (!card) { card = makeCard(media.key); cards.set(media.key, card); }
    card.media = media;
    card.querySelector(".file-label").textContent = media.label;
    card.querySelector(".file-check").setAttribute("aria-label", `选择${media.label}`);
    card.querySelector(".file-tools").setAttribute("aria-label", `${media.label}的操作`);
    const name = card.querySelector(".channel-name");
    if (document.activeElement !== name) name.value = media.label;
    const info = recordingInfo(media.url);
    const facts = card.querySelector(".media-facts");
    const resolution = media.width && media.height ? `${media.width}\u00a0×\u00a0${media.height}` : "";
    facts.textContent = ["MP4", formatDuration(media.duration), resolution].filter(Boolean).join(" ·\u00a0");
    facts.title = [info.date, media.camera || info.camera].filter(Boolean).join(" · ");
    card.querySelector(".file-size").textContent = formatBytes(fileSize(media));
    updateProgress(card, media);
    const position = $("media-list").children[index];
    if (position !== card) $("media-list").insertBefore(card, position || null);
  });
  updateSelection();
}

$("tab-lesson").addEventListener("click", () => setMode("lesson"));
$("tab-course").addEventListener("click", () => setMode("course"));
$("playlist-progress").addEventListener("click", () => setMode("course"));
document.querySelector('[role="tablist"]').addEventListener("keydown", (event) => {
  const key = /** @type {KeyboardEvent} */ (event).key;
  if (key === "ArrowRight" || key === "ArrowLeft") {
    event.preventDefault();
    setMode(activeMode === "lesson" ? "course" : "lesson", true);
  } else if (key === "Home") {
    event.preventDefault();
    setMode("lesson", true);
  } else if (key === "End") {
    event.preventDefault();
    setMode("course", true);
  }
});

$("course-name").addEventListener("input", () => { titleDirty = true; });
$("course-name").addEventListener("change", () => { void persistTitle().catch((error) => notice(error.message, true)); });
$("save-as").addEventListener("change", () => {
  savingOptions = send("SET_OPTIONS", { saveAs: $input("save-as").checked });
  savingOptions.catch((error) => notice(error.message, true));
});
async function scanPage() {
  notice();
  $("scan-label").textContent = "识别中…";
  try {
    const result = await send("SCAN_TAB");
    if (result.notice) notice(result.notice);
    return result;
  } finally {
    $("scan-label").textContent = "重新识别";
  }
}
$("scan").addEventListener("click", () => { void act(async () => { await persistTitle(); return scanPage(); }); });
$("refresh-course-list").addEventListener("click", () => {
  notice();
  const liveId = state?.liveId || "";
  if (!liveId) {
    void act(async () => {
      const scanned = await scanPage();
      if (scanned?.liveId) await loadCoursePlaylist(scanned.liveId, true);
      return scanned;
    });
    return;
  }
  void loadCoursePlaylist(liveId, true);
});
$("select-all").addEventListener("change", () => {
  includeNewFiles = $input("select-all").checked;
  for (const card of cards.values()) card.querySelector(".file-check").checked = includeNewFiles;
  updateSelection();
});
$("course-select-all").addEventListener("change", () => {
  const checked = $input("course-select-all").checked;
  selectedLessonIds.clear();
  if (checked) {
    for (const lesson of courseData?.lessons || []) {
      if (lesson.available) selectedLessonIds.add(lesson.liveId);
    }
  }
  renderCoursePanel();
});
$("download-selected").addEventListener("click", () => { void act(async () => {
  const keys = selectedFiles().map(item => item.key);
  await persistTitle();
  if (savingOptions) await savingOptions;
  await Promise.all([...cards.values()].map((card) => card.pendingName));
  const result = await send("DOWNLOAD_SELECTED", { keys });
  notice(result.failed ? `有 ${result.failed} 路下载未开始，请查看画面下方提示。` : result.started ? `已开始 ${result.started} 路下载，可以关闭这个面板。` : "画面已经在下载中，可在浏览器下载列表查看。", !!result.failed);
  return result;
}); });
$("start-course-batch").addEventListener("click", () => { void actBatch(async () => {
  notice();
  await persistTitle();
  const liveIds = (courseData?.lessons || [])
    .filter((item) => item.available && selectedLessonIds.has(item.liveId))
    .map((item) => item.liveId);
  const result = await send("START_COURSE_BATCH", {
    liveIds,
    includeSubtitles: $input("batch-subtitles").checked,
    courseTitle: $input("course-name").value
  });
  notice("已启动整门课后台下载队列，关闭此弹窗不会中断下载。");
  return result;
}); });
$("batch-pause-resume").addEventListener("click", () => {
  const action = courseBatch?.state === "paused" ? "resume" : "pause";
  void actBatch(() => send("CONTROL_COURSE_BATCH", { action }));
});
$("batch-retry").addEventListener("click", () => {
  notice();
  void actBatch(() => send("CONTROL_COURSE_BATCH", { action: "retry_failed" }));
});
$("batch-export-manifest").addEventListener("click", () => {
  void actBatch(async () => {
    const result = await send("CONTROL_COURSE_BATCH", { action: "export_manifest" });
    notice("已导出 course-manifest.json 到课程下载文件夹。");
    return result;
  });
});
$("batch-cancel-clear").addEventListener("click", () => {
  const runningOrPaused = courseBatch?.state === "running" || courseBatch?.state === "paused";
  const action = runningOrPaused ? "cancel" : "clear";
  void actBatch(() => send("CONTROL_COURSE_BATCH", { action }));
});
$("copy-merge-cmd").addEventListener("click", async () => {
  const inputVal = $input("course-name").value.trim();
  const batchMatchesCourse = !!courseBatch && (!courseData || (courseData.courseKey
    ? courseBatch.courseKey === courseData.courseKey
    : (!courseBatch.courseKey || courseBatch.courseTitle === courseData.courseTitle)));
  const effectiveTitle = (batchMatchesCourse ? courseBatch?.courseTitle : "") ||
    (inputVal && inputVal !== "课程录播" ? inputVal : "") ||
    courseData?.courseTitle ||
    inputVal ||
    "课程录播";
  const rawTitle = effectiveTitle.replace(/["\\`$]/g, " ").trim() || "课程录播";
  const command = `npm run merge -- --course "${rawTitle}"`;
  try {
    await navigator.clipboard.writeText(command);
    notice(`已复制命令：${command}（下载完成后在仓库根目录运行即可生成 B 站合集成片）`);
  } catch {
    notice(`请在仓库目录运行：${command}`);
  }
});
const openDownloadsTab = () => { void chrome.tabs.create({ url: "chrome://downloads/" }); };
$("open-downloads").addEventListener("click", openDownloadsTab);
$("open-course-downloads").addEventListener("click", openDownloadsTab);
$("open-player").addEventListener("click", () => { void act(async () => {
  await persistTitle();
  await Promise.all([...cards.values()].map((card) => card.pendingName));
  await send("OPEN_PLAYER");
  notice((state?.media?.length || 0) === 1 ? "已在新标签页打开单画面看课，无需先下载视频。" : "已在新标签页打开双路同步播放，无需先下载视频。");
}); });

async function refreshBatchOnly() {
  if (!isAlive()) return;
  try {
    const res = await send("GET_COURSE_BATCH");
    if (!isAlive()) return;
    courseBatch = res.batch || null;
    updateCourseTabBadge();
    renderCoursePanel();
  } catch { /* Ignore transient background wakeup errors. */ }
}

async function refreshState() {
  if (!isAlive() || !state?.supported) return;
  if (busy || pollInFlight) {
    pendingRefresh = true;
    return;
  }
  pollInFlight = true;
  try {
    const [nextState, batchRes] = await Promise.all([
      send("GET_STATE"),
      send("GET_COURSE_BATCH").catch(() => ({ batch: courseBatch }))
    ]);
    if (!isAlive()) return;
    courseBatch = batchRes?.batch ?? null;
    updateCourseTabBadge();
    render(nextState);
    if (activeMode === "course" || courseBatch) renderCoursePanel();
  } catch { /* Keep the last useful state during navigation. */ }
  finally {
    pollInFlight = false;
    if (pendingRefresh && !busy && isAlive()) {
      pendingRefresh = false;
      void refreshState();
    }
  }
}

const hasStorageEvents = typeof chrome.storage?.onChanged?.addListener === "function";

function syncPolling() {
  if (!isAlive()) {
    if (poll) { clearInterval(poll); poll = null; }
    return;
  }
  const activeSingle = !!state?.media?.some((item) => item.download?.state === "in_progress");
  const activeBatch = courseBatch?.state === "running";
  const needPoll = !!state?.supported && (activeSingle || activeBatch || !hasStorageEvents);
  if (needPoll && !poll) poll = setInterval(() => { void refreshState(); }, 1200);
  else if (!needPoll && poll) { clearInterval(poll); poll = null; }
}

function handleStorageChange(changes, area) {
  if (area !== "session" || !isAlive()) return;
  const tabChanged = Number.isInteger(tabId) && Object.prototype.hasOwnProperty.call(changes, `tab:${tabId}`);
  const batchChanged = Object.prototype.hasOwnProperty.call(changes, "batch:course");
  if (tabChanged || batchChanged) void refreshState();
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!isAlive()) return;
  tabId = tab?.id;
  if (hasStorageEvents) chrome.storage.onChanged.addListener(handleStorageChange);
  const [initialState, batchRes] = await Promise.all([
    send("GET_STATE"),
    send("GET_COURSE_BATCH").catch(() => ({ batch: null }))
  ]);
  if (!isAlive()) return;
  courseBatch = batchRes?.batch || null;
  updateCourseTabBadge();
  render(initialState);
  if (state.supported) await act(scanPage);
  if (isAlive()) syncPolling();
}

window.addEventListener("pagehide", () => {
  pageClosed = true;
  if (poll) { clearInterval(poll); poll = null; }
  if (hasStorageEvents) chrome.storage.onChanged.removeListener(handleStorageChange);
  for (const card of cards.values()) { card.subtitles?.destroy(); card.speed?.destroy(); card.player?.destroy(); }
});
init().catch((error) => { if (isAlive()) notice(error.message, true); });
