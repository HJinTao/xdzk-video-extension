import { SyncPlayer, recordingOffset } from "./lib/sync-player.js";
import { bindSubtitles } from "./lib/subtitles.js";
import { bindPairedSubtitles, resolveCourseSubtitleAnchor } from "./lib/paired-subtitles.js";
import { createLecturePlayer } from "./lib/lecture-player.js";
import { bindPlaybackSpeed, stepPresetRate } from "./lib/playback-speed.js";
import { bindTranscript } from "./lib/transcript.js";
import { formatClock } from "./lib/media.js";
import { resumeTimeFor } from "./lib/watch-progress.js";
import { buildAudioPref, mediaRole, mergePlayerPrefs, normalizePlayerPrefs, resolveAudioPref, resolveOffsetPref } from "./lib/player-prefs.js";
import { bindPlaylistPanel } from "./lib/playlist-panel.js";
import { bindPlayerFocusGuard, bindPlayerShortcuts } from "./lib/player-shortcuts.js";
import { buildFailureActions, decideMediaRecovery, renderMessageBar } from "./lib/source-recovery.js";
import { enhanceSelect, enhanceSegmentedSelect } from "./lib/custom-select.js";

const $ = (id) => document.getElementById(id);
const videos = [/** @type {HTMLVideoElement} */ ($("video-0")), /** @type {HTMLVideoElement} */ ($("video-1"))];
const id = new URL(location.href).searchParams.get("id");
const IDLE_RESYNC_MS = 30_000;
const THEME_STORAGE_KEY = "xdzk:player-theme";

function readStoredTheme() {
  try {
    return window.localStorage?.getItem(THEME_STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

function applyTheme(theme, persist = false) {
  const next = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  const toggleBtn = $("toggle-theme");
  const label = $("theme-label");
  if (toggleBtn) {
    toggleBtn.setAttribute("aria-pressed", String(next === "dark"));
    toggleBtn.title = next === "dark" ? "切换为浅色看课模式" : "切换为深色剧场模式";
  }
  if (label) label.textContent = next === "dark" ? "浅色看课" : "深色剧场";
  if (persist) {
    try { window.localStorage?.setItem(THEME_STORAGE_KEY, next); } catch { /* Ignore storage quota/privacy restrictions. */ }
  }
}

applyTheme(readStoredTheme(), false);

let engine;
let media = [];
let singleMode = false;
let primary = 0;
let reviewIndex = 0;
let reviewClock = 0;
let captionOffset = 0;
let captionsEnabled = true;
let changingSources = false;
let openedReview = false;
let editingTimeline = false;
let savedAudio = 0;
let lastAudibleAudio = 0;
let savedRate = 1;
let savedVolume = 1;
let playerPrefs = normalizePlayerPrefs();
let userTouchedAudio = false;
let userTouchedOffset = false;
let syncingVolume = false;
let volumeSaveTimer = null;
let pendingVolumeSave = null;
let currentLiveId = "";
let courseKey = "";
let switchingLesson = false;
let fetchingLesson = false;
let autoRefreshing = false;
let autoRefreshFailedFor = "";
let lastAutoRefreshSuccessAt = 0;
let recoveryAttempts = 0;
let recoveryTimer = null;
let recoveryGeneration = 0;
let loadGeneration = 0;
/** @type {{ liveId: string, autoplay: boolean, resumeAt: number, relativeToRange: boolean } | null} */
let loadIntent = null;
let wasPlaying = false;
let lastProgressSavedAt = 0;
let lastSavedTime = -1;
let initialResumeApplied = false;
let pendingStart = null;
let lastTranscriptSignature = "";
let hiddenAt = 0;
const players = [];

function selectedPair() {
  if (media.length === 1) {
    const first = media.find((item) => item.key === /** @type {HTMLSelectElement} */ ($("source-0")).value) || media[0];
    return first ? [first] : [];
  }
  return [
    /** @type {HTMLSelectElement} */ ($("source-0")).value,
    /** @type {HTMLSelectElement} */ ($("source-1")).value
  ].map((key) => media.find((item) => item.key === key));
}

function savePlayerPrefs(patch) {
  playerPrefs = mergePlayerPrefs(playerPrefs, patch);
  void chrome.runtime.sendMessage({ type: "SET_PLAYER_PREFS", ...patch }).catch(() => {});
}

function syncAudioRadios(value) {
  if (value >= 0) lastAudibleAudio = value;
  document.querySelectorAll('input[name="audio"]').forEach((radio) => {
    /** @type {HTMLInputElement} */ (radio).checked = Number(/** @type {HTMLInputElement} */ (radio).value) === value;
  });
}

function applyAudioSelection(nextAudio) {
  const resolved = singleMode ? (nextAudio === -1 ? -1 : 0) : nextAudio;
  userTouchedAudio = true;
  savedAudio = resolved;
  syncAudioRadios(savedAudio);
  engine?.setAudio(savedAudio);
  const audioPref = buildAudioPref(savedAudio, selectedPair());
  if (audioPref) savePlayerPrefs({ audio: audioPref, ...(courseKey ? { courseKey } : {}) });
}

function applyRate(value) {
  if (!Number.isFinite(value) || value === savedRate) return;
  savedRate = value;
  speedControl.set(value);
  engine?.setRate(value);
  savePlayerPrefs({ rate: value });
}

function toggleMute() {
  if (!engine) return;
  if (savedAudio >= 0) {
    lastAudibleAudio = savedAudio;
    applyAudioSelection(-1);
    return;
  }
  applyAudioSelection(singleMode ? 0 : (lastAudibleAudio === 1 ? 1 : 0));
}

function toggleCaptions() {
  if (/** @type {HTMLButtonElement} */ ($("toggle-captions")).disabled) return false;
  captionsEnabled = !captionsEnabled;
  refreshCaptions();
  savePlayerPrefs({ captionsEnabled });
  return true;
}

function toggleFullscreen() {
  const activeFullscreen = players.find((player) => player?.fullscreen);
  if (activeFullscreen) {
    activeFullscreen.fullscreen = false;
    return;
  }
  if (document.fullscreenElement) {
    void document.exitFullscreen?.().catch(() => {});
    return;
  }
  const target = players[singleMode ? 0 : primary];
  if (target) target.fullscreen = true;
}

function applyVolume(value) {
  const safe = Math.max(0, Math.min(1, Math.round(Number(value) * 100) / 100));
  if (!Number.isFinite(safe)) return;
  syncingVolume = true;
  try {
    videos.forEach((video) => {
      if (Math.abs(video.volume - safe) >= 0.005) video.volume = safe;
    });
  } finally {
    syncingVolume = false;
  }
}

function flushVolumeSave() {
  if (volumeSaveTimer) {
    clearTimeout(volumeSaveTimer);
    volumeSaveTimer = null;
  }
  if (pendingVolumeSave !== null) {
    const value = pendingVolumeSave;
    pendingVolumeSave = null;
    savePlayerPrefs({ volume: value });
  }
}

function scheduleVolumeSave(value) {
  pendingVolumeSave = value;
  if (volumeSaveTimer) clearTimeout(volumeSaveTimer);
  volumeSaveTimer = setTimeout(flushVolumeSave, 200);
}

function message(text = "", options = {}) {
  renderMessageBar($("message"), $("message-text"), $("message-actions"), text, options);
}

function cancelScheduledRecovery({ resetAttempts = false } = {}) {
  recoveryGeneration += 1;
  if (recoveryTimer) {
    clearTimeout(recoveryTimer);
    recoveryTimer = null;
  }
  if (resetAttempts) recoveryAttempts = 0;
}

function clearLoadIntent() {
  loadIntent = null;
}

function nextLessonAction(fromLiveId = currentLiveId) {
  const next = playlist.adjacentLesson(1, fromLiveId);
  return next ? () => { void switchLesson(next.liveId, { autoplay: true }); } : null;
}

function updateSideLayout() {
  const reviewOpen = !$("review").hidden;
  const playlistOpen = !$("playlist-panel").hidden;
  const layout = document.querySelector(".study-layout");
  layout.classList.toggle("review-open", reviewOpen);
  layout.classList.toggle("panel-open", reviewOpen || playlistOpen);
}

const focusGuard = bindPlayerFocusGuard(document);
const focusOptions = { onReleaseFocus: focusGuard.focusPlayer, isPointerEvent: focusGuard.isPointerEvent };

const playlist = bindPlaylistPanel(document, {
  onSelectLesson(liveId) {
    if (liveId === currentLiveId) {
      if (!engine?.wantPlaying) void engine?.play();
      return;
    }
    void switchLesson(liveId, { autoplay: true });
  },
  onToggleWatched(liveId) { void toggleLessonWatched(liveId); },
  onRefresh() { void loadPlaylist({ showErrors: true }); },
  onAutoNextChange(enabled) { savePlayerPrefs({ autoPlayNext: enabled }); },
  onOpenReview(options) { showReview(true, options); },
  onLayoutChange: updateSideLayout,
  isPointerEvent: focusGuard.isPointerEvent
});

const speedControl = bindPlaybackSpeed($("speed-control"), (value) => {
  savedRate = value;
  engine?.setRate(value);
  savePlayerPrefs({ rate: value });
}, focusOptions);

const transcript = bindTranscript($("review"), (seconds) => {
  playlist.cancelCountdown();
  if (engine?.range()) engine.seek(seconds - (reviewClock === 1 ? engine.offset : 0));
}, { onReleaseFocus: focusGuard.focusPlayer });

const subtitles = videos.map((video, index) => bindSubtitles($("subtitles-" + index), video, async (key) => {
  const result = await chrome.runtime.sendMessage({ type: "GET_SUBTITLES", id, key });
  if (!result?.ok) throw new Error(result?.error || "读取课程字幕失败，请重试。");
  return result;
}, () => refreshCaptions(), focusOptions));
const updateCaptionPair = bindPairedSubtitles(videos, subtitles);
document.querySelectorAll('.subtitle-mode option[value="off"]').forEach((option) => { option.textContent = "跟随另一路"; });
const sourceSelectUis = [
  enhanceSelect(/** @type {HTMLSelectElement} */ ($("source-0")), { placement: "top", ...focusOptions }),
  enhanceSelect(/** @type {HTMLSelectElement} */ ($("source-1")), { placement: "top", ...focusOptions })
];
const reviewSourceUi = enhanceSegmentedSelect(/** @type {HTMLSelectElement} */ ($("review-source")));

function applyGlobalPrefs(rawPrefs) {
  playerPrefs = normalizePlayerPrefs(rawPrefs);
  savedRate = playerPrefs.rate;
  savedVolume = playerPrefs.volume;
  captionsEnabled = playerPrefs.captionsEnabled;
  playlist.setAutoPlayNext(playerPrefs.autoPlayNext);
  speedControl.set(savedRate);
  applyVolume(savedVolume);
}

function refreshCaptions({ forceCopy = false } = {}) {
  if (changingSources) return;
  const origins = updateCaptionPair(captionOffset, captionsEnabled, {
    force: forceCopy,
    courseAnchor: singleMode ? 0 : resolveCourseSubtitleAnchor(selectedPair())
  });
  const origin = origins[reviewIndex];
  reviewClock = origin ?? reviewIndex;
  transcript.setWindow(engine?.range(), reviewClock === 1 ? captionOffset : 0);
  const activeSource = origin === null ? null : subtitles[origin].source;
  const nextSignature = activeSource ? `${origin}:${activeSource.mode}:${activeSource.vtt}` : "";
  const preserveView = !!nextSignature && nextSignature === lastTranscriptSignature;
  lastTranscriptSignature = nextSignature;
  transcript.setTrack(origin === null ? null : subtitles[origin].track, { preserveView });
  if (forceCopy) transcript.sync();
  const sharing = origin !== null && origin !== reviewIndex;
  $("shared-caption-note").hidden = !sharing;
  if (sharing) {
    const label = subtitles[origin].track.label || "课程字幕";
    const clockName = $("screen-name-" + origin).textContent;
    $("shared-caption-note").textContent = `两路共用「${label}」，点击字幕会按「${clockName}」的时间码跳转。`;
  }
  const available = origins.some((index) => index !== null);
  const loading = subtitles.some((control) => control.loading);
  $("caption-state").textContent = !captionsEnabled ? "关" : available ? "开" : loading ? "读取中" : "待导入";
  $("toggle-captions").setAttribute("aria-pressed", String(captionsEnabled));
  $("caption-hint").hidden = !engine || !captionsEnabled || available || loading;
}

function resyncCaptions({ retryCourse = false } = {}) {
  const activeControls = singleMode ? [subtitles[0]] : subtitles;
  activeControls.forEach((control) => control.resync({ retryCourse }));
  refreshCaptions({ forceCopy: true });
}

function recoverAfterIdle({ forceSeek }) {
  hiddenAt = 0;
  if (!engine || switchingLesson || autoRefreshing) return;
  engine.resync({ forceSeek });
  resyncCaptions();
}

function handleVisibilityChange() {
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  const hiddenMs = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = 0;
  if (hiddenMs >= IDLE_RESYNC_MS) recoverAfterIdle({ forceSeek: !engine?.wantPlaying });
}

function setPrimary(index) {
  primary = index;
  /** @type {HTMLElement} */ (document.querySelector(".screens")).dataset.primary = String(index);
  $("screen-role-0").textContent = index === 0 ? "主画面" : "副画面";
  $("screen-role-1").textContent = index === 1 ? "主画面" : "副画面";
}

function selectReview(index) {
  reviewIndex = singleMode ? 0 : index;
  /** @type {HTMLSelectElement} */ ($("review-source")).value = String(reviewIndex);
  reviewSourceUi.sync();
  document.querySelectorAll("[data-track-panel]").forEach((panel) => {
    /** @type {HTMLElement} */ (panel).hidden = Number(/** @type {HTMLElement} */ (panel).dataset.trackPanel) !== reviewIndex;
  });
  refreshCaptions();
}

function showReview(open, { focus = true } = {}) {
  if (open && !$("playlist-panel").hidden) {
    $("playlist-panel").hidden = true;
    $("toggle-playlist").setAttribute("aria-expanded", "false");
  }
  $("review").hidden = !open;
  $("toggle-review").setAttribute("aria-expanded", String(open));
  updateSideLayout();
  if (open) {
    selectReview(openedReview ? reviewIndex : primary);
    openedReview = true;
    if (focus) reviewSourceUi.focus();
    transcript.followCurrent();
  } else if (focus) {
    $("toggle-review").focus();
  }
}

async function persistProgress({ ended = false, force = false } = {}) {
  const liveId = currentLiveId;
  if (!liveId || !engine?.range()) return;
  const range = engine.range();
  const duration = Math.max(0, range.end - range.start);
  if (duration <= 0) return;
  const time = Math.max(0, engine.time() - range.start);
  const now = Date.now();
  if (!force && !ended) {
    if (now - lastProgressSavedAt < 5000 || Math.abs(time - lastSavedTime) < 1) return;
  }
  lastProgressSavedAt = now;
  lastSavedTime = time;
  try {
    const result = await chrome.runtime.sendMessage({
      type: "SAVE_PROGRESS",
      liveId,
      courseKey,
      time,
      duration,
      ended
    });
    if (result?.ok && result.record) playlist.setProgressRecord(result.record.liveId || liveId, result.record);
  } catch { /* Ignore background disconnects on pagehide. */ }
}

async function toggleLessonWatched(liveId) {
  try {
    const result = await chrome.runtime.sendMessage({ type: "TOGGLE_WATCHED", liveId, courseKey });
    if (result?.ok && result.record) playlist.setProgressRecord(liveId, result.record);
  } catch { /* Ignore transient errors. */ }
}

function handlePlaybackEnded() {
  void persistProgress({ ended: true, force: true });
  const next = playlist.adjacentLesson(1);
  if (playlist.autoPlayNext && next) playlist.startCountdown(next);
}

function applyPendingStart(start) {
  if (!start || engine !== start.generation) return;
  const range = engine.range();
  if (!range) return;
  if (start.fromResume) {
    if (!initialResumeApplied && !engine.wantPlaying && (engine.time() - range.start) < 2) {
      const resumeAt = resumeTimeFor(start.record, range.end - range.start);
      if (resumeAt > 0) {
        initialResumeApplied = true;
        engine.seek(range.start + resumeAt);
        message(`已定位到上次观看位置 ${formatClock(resumeAt)}，点击“播放”继续。`);
      }
    }
  } else {
    if (start.time > 0) engine.seek(start.relativeToRange ? range.start + start.time : start.time);
    if (start.autoplay) void engine.play();
  }
  if (start.resyncCaptions) resyncCaptions({ retryCourse: true });
}

function finalizeEngineLoad({ time, relativeToRange, autoplay, preserve }) {
  if (!(time > 0 || autoplay || preserve)) return;
  const start = { generation: engine, time, relativeToRange, autoplay, resyncCaptions: preserve };
  if (engine.range()) applyPendingStart(start);
  else pendingStart = start;
}

function syncTimelineTrack(value, min, max) {
  const span = max - min;
  const pct = span > 0 ? Math.max(0, Math.min(100, ((value - min) / span) * 100)) : 0;
  /** @type {HTMLInputElement} */ ($("timeline")).style.setProperty("--progress", `${pct}%`);
}

function stateChanged(state) {
  const ready = !!state.range;
  for (const name of ["play", "back", "forward", "timeline"]) {
    /** @type {HTMLButtonElement | HTMLInputElement} */ ($(name)).disabled = !ready;
  }
  const playBtn = /** @type {HTMLButtonElement} */ ($("play"));
  playBtn.textContent = state.playing ? "暂停" : "播放";
  playBtn.dataset.playing = String(!!state.playing);
  const status = singleMode
    ? (state.buffering ? "缓冲中" : !ready ? "等待视频就绪" : state.playing ? "单画面播放中" : "单画面已就绪")
    : (state.buffering ? "缓冲中，等待两路画面" : !ready ? "等待两路视频就绪或时间重叠" : state.playing ? "两路同步播放中" : "两路已同步");
  const statusEl = $("sync-status");
  if (statusEl.textContent !== status) statusEl.textContent = status;
  statusEl.dataset.state = state.buffering ? "buffering" : !ready ? "idle" : state.playing ? "playing" : "ready";
  if (Number.isFinite(state.offset) && captionOffset !== state.offset) {
    captionOffset = state.offset;
    refreshCaptions();
  }
  transcript.setWindow(state.range, reviewClock === 1 ? captionOffset : 0);
  const timeline = /** @type {HTMLInputElement} */ ($("timeline"));
  if (ready) {
    timeline.min = String(state.range.start);
    timeline.max = String(state.range.end);
    if (!editingTimeline) {
      timeline.value = String(state.time);
      syncTimelineTrack(state.time, state.range.start, state.range.end);
    }
    $("duration").textContent = formatClock(state.range.end);
    if (state.playing) {
      playlist.cancelCountdown();
      if (!state.buffering) clearLoadIntent();
      void persistProgress({ force: false });
    } else if (wasPlaying) {
      void persistProgress({ force: true });
    }
  } else {
    $("duration").textContent = "--:--";
    syncTimelineTrack(0, 0, 1);
  }
  wasPlaying = !!state.playing;
  $("current").textContent = formatClock(editingTimeline ? Number(timeline.value) : state.time);
  speedControl.set(state.rate);
  if (Number.isFinite(state.rate) && state.rate !== savedRate) {
    savedRate = state.rate;
    savePlayerPrefs({ rate: state.rate });
  }
  if (ready && pendingStart) {
    const start = pendingStart;
    pendingStart = null;
    applyPendingStart(start);
  }
}

async function autoRefreshSources({
  resumeTime = 0,
  relativeToRange = false,
  shouldPlay = false,
  fallbackMessage = "",
  attempt = 1
} = {}) {
  if (autoRefreshing || fetchingLesson) return;
  const targetLiveId = currentLiveId;
  const gen = ++recoveryGeneration;
  autoRefreshing = true;
  /** @type {HTMLButtonElement} */ ($("refresh")).disabled = true;
  message(attempt > 1 ? `视频加载遇到波动，正在自动重试（第 ${attempt} 次）…` : "视频链接可能已过期，正在自动续签视频源…");
  try {
    const result = await chrome.runtime.sendMessage({ type: "GET_PLAYER", id, refresh: true, auto: true });
    if (gen !== recoveryGeneration || currentLiveId !== targetLiveId) return;
    if (!result?.ok || !Array.isArray(result.media) || result.media.length < 1) {
      const err = /** @type {Error & { reason?: string }} */ (new Error(result?.error || fallbackMessage));
      if (result?.reason) err.reason = result.reason;
      throw err;
    }
    if (result.currentLiveId) {
      currentLiveId = result.currentLiveId;
      playlist.setCurrentLiveId(currentLiveId);
    }
    autoRefreshFailedFor = "";
    lastAutoRefreshSuccessAt = Date.now();
    recoveryAttempts = attempt;
    if (shouldPlay || resumeTime > 0) {
      loadIntent = { liveId: currentLiveId, autoplay: shouldPlay, resumeAt: resumeTime, relativeToRange };
    }
    populateSources(result.media, { keepSelection: true });
    loadPair({ preserve: true, resumeAt: resumeTime, relativeToRange, autoplay: shouldPlay, keepRecovery: true });
    message(shouldPlay ? "已自动续签视频源并恢复播放。" : "已自动续签视频源，点击“播放”继续。");
  } catch (error) {
    if (gen !== recoveryGeneration || currentLiveId !== targetLiveId) return;
    autoRefreshFailedFor = currentLiveId;
    recoveryAttempts = 0;
    clearLoadIntent();
    const reason = error?.reason || "";
    const actions = buildFailureActions({
      reason,
      onRetry: () => { void load({ refresh: true, autoplay: shouldPlay, resumeAt: resumeTime, relativeToRange }); },
      onNext: nextLessonAction(currentLiveId)
    });
    message(error?.message || fallbackMessage || "自动续签视频源失败，请刷新原回放页面后重试。", { actions });
  } finally {
    autoRefreshing = false;
    if (gen === recoveryGeneration && !switchingLesson && !fetchingLesson) {
      /** @type {HTMLButtonElement} */ ($("refresh")).disabled = false;
    }
  }
}

function handleEngineError(errorText, detail) {
  if (detail?.kind === "autoplay") {
    clearLoadIntent();
    message(errorText);
    return;
  }
  const decision = decideMediaRecovery({
    detail,
    currentLiveId,
    autoRefreshing,
    retryScheduled: recoveryTimer !== null,
    fetchingLesson,
    autoRefreshFailedFor,
    recoveryAttempts,
    lastAutoRefreshSuccessAt
  });
  if (decision.action === "ignore") return;

  const activeIntent = loadIntent && loadIntent.liveId === currentLiveId ? loadIntent : null;
  const shouldPlay = Boolean(detail?.wasPlaying || pendingStart?.autoplay || activeIntent?.autoplay);
  const hasReadyTime = !!engine?.range() && (engine.time() || 0) > 0;
  const resumeTime = hasReadyTime
    ? engine.time()
    : (pendingStart && !pendingStart.fromResume && pendingStart.time > 0
      ? pendingStart.time
      : (activeIntent?.resumeAt || 0));
  const relativeToRange = hasReadyTime
    ? false
    : Boolean(pendingStart && !pendingStart.fromResume ? pendingStart.relativeToRange : activeIntent?.relativeToRange);

  if (decision.action === "recover") {
    const attempt = decision.attempt;
    const runRecovery = () => {
      recoveryTimer = null;
      void autoRefreshSources({
        resumeTime,
        relativeToRange,
        shouldPlay,
        fallbackMessage: errorText,
        attempt
      });
    };
    if (decision.delayMs > 0) {
      const gen = ++recoveryGeneration;
      const targetLiveId = currentLiveId;
      message(`视频加载遇到波动，稍后自动重试（第 ${attempt} 次）…`);
      recoveryTimer = setTimeout(() => {
        if (gen !== recoveryGeneration || currentLiveId !== targetLiveId) return;
        runRecovery();
      }, decision.delayMs);
    } else {
      runRecovery();
    }
    return;
  }

  clearLoadIntent();
  const actions = detail?.kind === "media" || detail?.kind === "play"
    ? buildFailureActions({
      reason: "media",
      onRetry: () => { void load({ refresh: true, autoplay: shouldPlay, resumeAt: resumeTime, relativeToRange }); },
      onNext: nextLessonAction(currentLiveId)
    })
    : [];
  message(errorText, { actions });
}

function setScreenMode(single) {
  singleMode = single;
  /** @type {HTMLElement} */ (document.querySelector(".screens")).dataset.mode = single ? "single" : "dual";
  $("screen-1").hidden = single;
  $("swap-views").hidden = single;
  $("audio-option-1").hidden = single;
  $("source-1-wrap").hidden = single;
  $("offset-wrap").hidden = single;
  $("reset-offset").hidden = single;
  const reviewSelect = /** @type {HTMLSelectElement} */ ($("review-source"));
  if (reviewSelect.options[1]) reviewSelect.options[1].hidden = single;
  reviewSelect.disabled = single;
  reviewSourceUi.sync();
}

function setVideoSource(index, url) {
  const video = videos[index];
  const previousSrc = video.getAttribute("src") || video.src || "";
  const hadPlayer = !!players[index];
  if (hadPlayer) players[index].url = url;
  else players[index] = createLecturePlayer(video, url, { hotkey: false, volume: savedVolume });
  // Artplayer's url setter only assigns video.src without calling load(); force a
  // synchronous load reset when reusing an active video element so SyncPlayer never
  // sees stale duration/readyState from the previous source.
  if (previousSrc === url || (hadPlayer && video.readyState > 0)) video.load();
}

function loadPair({ preserve = false, resumeAt = 0, relativeToRange = false, autoplay = false, keepRecovery = false } = {}) {
  const time = preserve ? (resumeAt || engine?.time() || 0) : resumeAt;
  const previousOffset = preserve ? engine?.offset : undefined;
  const rate = engine?.rate || savedRate;
  if (!keepRecovery) cancelScheduledRecovery({ resetAttempts: true });
  playlist.cancelCountdown();
  pendingStart = null;
  wasPlaying = false;
  lastSavedTime = -1;
  if (!preserve) lastProgressSavedAt = 0;
  engine?.destroy();
  engine = null;
  setScreenMode(media.length === 1);
  const onWake = () => recoverAfterIdle({ forceSeek: true });
  if (singleMode) {
    const item = selectedPair()[0];
    const valid = !!item;
    /** @type {HTMLButtonElement} */ ($("swap-views")).disabled = true;
    for (const name of ["toggle-review", "toggle-captions"]) {
      /** @type {HTMLButtonElement} */ ($(name)).disabled = !valid;
    }
    const name = item?.label || "画面 1";
    $("screen-name-0").textContent = name;
    $("screen-role-0").textContent = "单画面";
    $("audio-name-0").textContent = name;
    /** @type {HTMLSelectElement} */ ($("review-source")).options[0].textContent = name;
    reviewSourceUi.sync();
    changingSources = true;
    subtitles[0].setSource(valid ? item.key : "");
    subtitles[1].setSource("");
    changingSources = false;
    players[1]?.reset();
    if (!valid) {
      refreshCaptions();
      if (!$("review").hidden) showReview(false, { focus: false });
      players[0]?.reset();
      stateChanged({ time: 0, range: null, playing: false, rate: savedRate });
      message("没有可用的视频源。");
      return;
    }
    primary = 0;
    /** @type {HTMLElement} */ (document.querySelector(".screens")).dataset.primary = "0";
    if (!preserve) {
      const preferred = resolveAudioPref(playerPrefs, courseKey, [item]);
      savedAudio = preferred === -1 ? -1 : 0;
    }
    const effectiveAudio = savedAudio === -1 ? -1 : 0;
    message();
    setVideoSource(0, item.url);
    applyVolume(savedVolume);
    engine = new SyncPlayer([videos[0]], { onState: stateChanged, onError: handleEngineError, onEnded: handlePlaybackEnded, onWake });
    engine.setAudio(effectiveAudio);
    syncAudioRadios(effectiveAudio);
    engine.setRate(rate);
    subtitles[0].ensureCourse();
    selectReview(0);
    finalizeEngineLoad({ time, relativeToRange, autoplay, preserve });
    return;
  }
  const pair = selectedPair();
  const valid = pair.length === 2 && pair.every(Boolean) && pair[0].key !== pair[1].key;
  for (const name of ["swap-views", "toggle-review", "toggle-captions"]) {
    /** @type {HTMLButtonElement} */ ($(name)).disabled = !valid;
  }
  pair.forEach((item, index) => {
    const name = item?.label || `画面 ${index + 1}`;
    $("screen-name-" + index).textContent = name;
    $("audio-name-" + index).textContent = name;
    /** @type {HTMLSelectElement} */ ($("review-source")).options[index].textContent = name;
  });
  reviewSourceUi.sync();
  changingSources = true;
  subtitles.forEach((control, index) => control.setSource(valid ? pair[index].key : ""));
  changingSources = false;
  if (!valid) {
    refreshCaptions();
    if (!$("review").hidden) showReview(false, { focus: false });
    players.forEach((player) => player?.reset());
    stateChanged({ time: 0, range: null, playing: false, rate: savedRate });
    message("请选择两路不同的画面。");
    return;
  }
  if (!preserve) {
    const slide = pair.findIndex((item) => mediaRole(item) === "slide");
    setPrimary(slide < 0 ? 0 : slide);
    savedAudio = resolveAudioPref(playerPrefs, courseKey, pair);
    syncAudioRadios(savedAudio);
  } else {
    setPrimary(primary);
  }
  message();
  videos.forEach((_, index) => {
    setVideoSource(index, pair[index].url);
  });
  applyVolume(savedVolume);
  const savedCourseOffset = resolveOffsetPref(playerPrefs, courseKey);
  const offset = previousOffset ?? (savedCourseOffset !== undefined ? savedCourseOffset : recordingOffset(pair[0].url, pair[1].url));
  /** @type {HTMLInputElement} */ ($("offset")).value = String(offset);
  engine = new SyncPlayer(videos, { onState: stateChanged, onError: handleEngineError, onEnded: handlePlaybackEnded, onWake, offset });
  engine.setAudio(savedAudio);
  syncAudioRadios(savedAudio);
  engine.setRate(rate);
  subtitles.forEach((control) => control.ensureCourse());
  selectReview(openedReview ? reviewIndex : primary);
  finalizeEngineLoad({ time, relativeToRange, autoplay, preserve });
}

function populateSources(nextMedia, { keepSelection = false } = {}) {
  const previous = [
    /** @type {HTMLSelectElement} */ ($("source-0")).value,
    /** @type {HTMLSelectElement} */ ($("source-1")).value
  ];
  const wasSingle = media.length === 1;
  media = nextMedia;
  const isSingle = media.length === 1;
  for (let index = 0; index < 2; index++) {
    const select = /** @type {HTMLSelectElement} */ ($("source-" + index));
    if (isSingle && index === 1) {
      select.replaceChildren();
      continue;
    }
    select.replaceChildren(...media.map((item) => {
      const option = document.createElement("option");
      option.value = item.key;
      option.textContent = item.label;
      return option;
    }));
    const fallback = media[index]?.key || media[0]?.key || "";
    select.value = keepSelection && media.some((item) => item.key === previous[index]) ? previous[index] : fallback;
    sourceSelectUis[index].sync();
  }
  if (!isSingle && media.length >= 2) {
    const select0 = /** @type {HTMLSelectElement} */ ($("source-0"));
    const select1 = /** @type {HTMLSelectElement} */ ($("source-1"));
    if (select0.value && select0.value === select1.value) {
      const alternate = media.find((item) => item.key !== select0.value);
      if (alternate) {
        select1.value = alternate.key;
        sourceSelectUis[1].sync();
      }
    }
  }
  if (isSingle) sourceSelectUis[1].sync();
  if (wasSingle !== isSingle) return false;
  return isSingle ? previous[0] === /** @type {HTMLSelectElement} */ ($("source-0")).value : previous.every((key, index) => key === /** @type {HTMLSelectElement} */ ($("source-" + index)).value);
}

async function switchLesson(targetLiveId, { autoplay = true } = {}) {
  if (switchingLesson || !targetLiveId) return;
  const gen = ++loadGeneration;
  switchingLesson = true;
  fetchingLesson = true;
  playlist.setSwitching(true);
  /** @type {HTMLButtonElement} */ ($("refresh")).disabled = true;
  playlist.render();
  playlist.cancelCountdown();
  cancelScheduledRecovery({ resetAttempts: true });
  clearLoadIntent();
  const target = playlist.lessons.find((item) => item.liveId === targetLiveId);
  message(`正在加载${target ? `第 ${target.index} 讲 · ${target.title}` : "新课次"}…`);
  try {
    await persistProgress({ force: true });
    if (gen !== loadGeneration) return;
    const result = await chrome.runtime.sendMessage({ type: "LOAD_LESSON", id, liveId: targetLiveId });
    if (gen !== loadGeneration) return;
    if (!result?.ok) {
      const err = /** @type {Error & { reason?: string }} */ (new Error(result?.error || "切换课次失败，请重试。"));
      if (result?.reason) err.reason = result.reason;
      throw err;
    }
    if (!Array.isArray(result.media) || result.media.length < 1) {
      const err = /** @type {Error & { reason?: string }} */ (new Error("该课次没有可用的视频源，暂时无法播放。"));
      err.reason = "missing";
      throw err;
    }
    currentLiveId = result.currentLiveId || targetLiveId;
    playlist.setCurrentLiveId(currentLiveId);
    autoRefreshFailedFor = "";
    lastAutoRefreshSuccessAt = 0;
    initialResumeApplied = true;
    populateSources(result.media, { keepSelection: false });
    const resumeAt = resumeTimeFor(playlist.progressMap[currentLiveId]);
    loadIntent = autoplay || resumeAt > 0
      ? { liveId: currentLiveId, autoplay, resumeAt, relativeToRange: true }
      : null;
    fetchingLesson = false;
    loadPair({ preserve: false, resumeAt, relativeToRange: true, autoplay });
    playlist.updateHeading(result.lessonTitle || "");
    if (resumeAt > 0) message(`已恢复到上次观看位置 ${formatClock(resumeAt)}`);
  } catch (error) {
    if (gen !== loadGeneration) return;
    const reason = error?.reason || "";
    const actions = buildFailureActions({
      reason,
      onRetry: () => { void switchLesson(targetLiveId, { autoplay }); },
      onNext: nextLessonAction(targetLiveId)
    });
    message(error.message || "切换课次失败，请重试。", { actions });
  } finally {
    if (gen === loadGeneration) {
      fetchingLesson = false;
      switchingLesson = false;
      playlist.setSwitching(false);
      /** @type {HTMLButtonElement} */ ($("refresh")).disabled = false;
      playlist.render();
      playlist.scrollCurrentIntoView();
    }
  }
}

async function loadPlaylist({ showErrors = false } = {}) {
  playlist.setRefreshDisabled(true);
  try {
    const result = await chrome.runtime.sendMessage({ type: "GET_PLAYLIST", id });
    if (!result?.ok) {
      if (showErrors) playlist.setStatus(result?.error || "获取课程目录失败。");
      return;
    }
    playlist.setProgressMap(result.progress || {});
    if (result.prefs) {
      playerPrefs = normalizePlayerPrefs(result.prefs);
      playlist.setAutoPlayNext(playerPrefs.autoPlayNext);
    }
    if (!result.supported || !Array.isArray(result.lessons) || !result.lessons.length) {
      playlist.setLessons([]);
      playlist.updateNav();
      return;
    }
    courseKey = result.courseKey || "";
    if (engine) {
      const pair = selectedPair();
      if (!userTouchedAudio && pair.length && pair.every(Boolean)) {
        const rawPreferred = resolveAudioPref(playerPrefs, courseKey, pair);
        const preferredAudio = singleMode ? (rawPreferred === -1 ? -1 : 0) : rawPreferred;
        if (preferredAudio !== savedAudio) {
          savedAudio = preferredAudio;
          syncAudioRadios(savedAudio);
          engine.setAudio(savedAudio);
        }
      }
      if (!singleMode && !userTouchedOffset) {
        const preferredOffset = resolveOffsetPref(playerPrefs, courseKey);
        if (preferredOffset !== undefined && preferredOffset !== engine.offset) {
          /** @type {HTMLInputElement} */ ($("offset")).value = String(preferredOffset);
          engine.setOffset(preferredOffset);
        }
      }
    }
    playlist.setLessons(result.lessons);
    if (result.currentLiveId && !currentLiveId) {
      currentLiveId = result.currentLiveId;
      playlist.setCurrentLiveId(currentLiveId);
    }
    if (result.courseTitle) {
      $("course-title").textContent = result.courseTitle;
      document.title = `${result.courseTitle} · 专注看课`;
    }
    playlist.render();
    if (!initialResumeApplied && currentLiveId && engine && !engine.wantPlaying) {
      const range = engine.range();
      const startOrigin = range ? range.start : Math.max(0, -(engine.offset || 0));
      if ((engine.time() - startOrigin) < 2) {
        const record = playlist.progressMap[currentLiveId];
        if (resumeTimeFor(record, range ? range.end - range.start : 0) > 0) {
          const start = { generation: engine, fromResume: true, record };
          if (range) applyPendingStart(start);
          else if (!pendingStart) pendingStart = start;
        }
      }
    }
  } catch (error) {
    if (showErrors) playlist.setStatus(error.message || "获取课程目录失败。");
  } finally {
    playlist.setRefreshDisabled(false);
  }
}

async function load({ refresh = false, autoplay = false, resumeAt = 0, relativeToRange = false } = {}) {
  if (refresh && switchingLesson) return;
  const gen = ++loadGeneration;
  /** @type {HTMLButtonElement} */ ($("refresh")).disabled = true;
  if (refresh) {
    autoRefreshFailedFor = "";
    lastAutoRefreshSuccessAt = 0;
    cancelScheduledRecovery({ resetAttempts: true });
  }
  try {
    const result = await chrome.runtime.sendMessage({ type: "GET_PLAYER", id, refresh });
    if (gen !== loadGeneration) return;
    if (!result?.ok) {
      const err = /** @type {Error & { reason?: string }} */ (new Error(result?.error || "无法读取课程，请从扩展面板重新打开播放器。"));
      if (result?.reason) err.reason = result.reason;
      throw err;
    }
    if (!Array.isArray(result.media) || result.media.length < 1) throw new Error("还没有识别到视频。请回到原回放页面，播放画面并重新识别。");
    if (result.currentLiveId) {
      currentLiveId = result.currentLiveId;
      playlist.setCurrentLiveId(currentLiveId);
    }
    if (result.courseKey && !courseKey) courseKey = result.courseKey;
    if (!refresh && result.prefs) applyGlobalPrefs(result.prefs);
    const samePair = populateSources(result.media, { keepSelection: true });
    $("course-title").textContent = result.courseTitle;
    document.title = `${result.courseTitle} · 专注看课`;
    playlist.updateHeading(result.lessonTitle || "");
    const targetResume = resumeAt > 0 ? resumeAt : (refresh ? (engine?.time() || 0) : 0);
    const targetRelative = resumeAt > 0 ? relativeToRange : false;
    if (refresh && (autoplay || targetResume > 0)) {
      loadIntent = { liveId: currentLiveId, autoplay, resumeAt: targetResume, relativeToRange: targetRelative };
    } else if (!refresh) {
      clearLoadIntent();
    }
    loadPair({ preserve: refresh && samePair, resumeAt: targetResume, relativeToRange: targetRelative, autoplay });
    if (refresh) {
      message(result.notice || (autoplay ? "已更新视频源并恢复播放。" : "已更新视频源，请点击“播放”继续。若仍无法播放，请先刷新原回放页面并重新识别。"));
    }
    if (!refresh) void loadPlaylist();
  } catch (error) {
    if (gen !== loadGeneration) return;
    if (!media.length) $("course-title").textContent = "课程回放";
    const reason = error?.reason || "";
    const actions = refresh
      ? buildFailureActions({
        reason,
        onRetry: () => { void load({ refresh: true, autoplay, resumeAt, relativeToRange }); },
        onNext: nextLessonAction(currentLiveId)
      })
      : [];
    message(error.message, { actions });
  } finally {
    if (gen === loadGeneration) /** @type {HTMLButtonElement} */ ($("refresh")).disabled = false;
  }
}

function togglePlayback() {
  if (!engine?.range()) return;
  playlist.cancelCountdown();
  clearLoadIntent();
  message();
  if (engine.wantPlaying) engine.pause();
  else void engine.play();
}

$("play").addEventListener("click", togglePlayback);
$("back").addEventListener("click", () => { playlist.cancelCountdown(); engine?.seek(engine.time() - 10); });
$("forward").addEventListener("click", () => { playlist.cancelCountdown(); engine?.seek(engine.time() + 10); });
const timelineInput = /** @type {HTMLInputElement} */ ($("timeline"));
timelineInput.addEventListener("input", () => {
  editingTimeline = true;
  const val = Number(timelineInput.value);
  $("current").textContent = formatClock(val);
  syncTimelineTrack(val, Number(timelineInput.min), Number(timelineInput.max));
});
timelineInput.addEventListener("change", () => { editingTimeline = false; playlist.cancelCountdown(); engine?.seek(Number(timelineInput.value)); });
timelineInput.addEventListener("blur", () => { if (editingTimeline) { editingTimeline = false; playlist.cancelCountdown(); engine?.seek(Number(timelineInput.value)); } });
const offsetInput = /** @type {HTMLInputElement} */ ($("offset"));
function applyOffsetInput() {
  if (offsetInput.value.trim() === "") {
    if (engine) offsetInput.value = String(engine.offset);
    return false;
  }
  if (!offsetInput.checkValidity()) return false;
  const value = Number(offsetInput.value);
  if (userTouchedOffset && engine && engine.offset === value) return true;
  userTouchedOffset = true;
  engine?.setOffset(value);
  if (courseKey) savePlayerPrefs({ courseKey, offset: value });
  return true;
}
offsetInput.addEventListener("change", applyOffsetInput);
offsetInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    if (!offsetInput.reportValidity()) return;
    event.preventDefault();
    applyOffsetInput();
    focusGuard.focusPlayer();
  } else if (event.key === "Escape") {
    event.preventDefault();
    if (engine) offsetInput.value = String(engine.offset);
    focusGuard.focusPlayer();
  }
});
$("reset-offset")?.addEventListener("click", () => {
  const pair = selectedPair();
  const autoOffset = pair.length === 2 && pair.every(Boolean) ? recordingOffset(pair[0].url, pair[1].url) : 0;
  userTouchedOffset = false;
  offsetInput.value = String(autoOffset);
  engine?.setOffset(autoOffset);
  if (courseKey) savePlayerPrefs({ courseKey, offset: null });
});
document.querySelectorAll('input[name="audio"]').forEach((radio) => radio.addEventListener("change", () => {
  applyAudioSelection(Number(/** @type {HTMLInputElement} */ (radio).value));
}));
videos.forEach((video, index) => {
  video.addEventListener("volumechange", () => {
    if (syncingVolume) return;
    const next = Math.max(0, Math.min(1, Math.round(video.volume * 100) / 100));
    if (Math.abs(next - savedVolume) < 0.005) return;
    if (engine && engine.audio >= 0 && index !== engine.audio) return;
    savedVolume = next;
    applyVolume(savedVolume);
    scheduleVolumeSave(savedVolume);
  });
});
for (let index = 0; index < 2; index++) $("source-" + index).addEventListener("change", () => loadPair());
$("refresh").addEventListener("click", () => { void load({ refresh: true }); });
$("swap-views").addEventListener("click", () => setPrimary(1 - primary));
$("toggle-review").addEventListener("click", (event) => showReview($("review").hidden, { focus: !focusGuard.isPointerEvent(event) }));
$("toggle-theme")?.addEventListener("click", () => {
  applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", true);
});
$("toggle-captions").addEventListener("click", toggleCaptions);
$("close-review").addEventListener("click", (event) => showReview(false, { focus: !focusGuard.isPointerEvent(event) }));
$("review-source").addEventListener("change", () => selectReview(Number(/** @type {HTMLSelectElement} */ ($("review-source")).value)));

const unbindShortcuts = bindPlayerShortcuts(document, {
  getEngine: () => engine,
  onTogglePlayback: togglePlayback,
  onSeekDelta(delta) {
    playlist.cancelCountdown();
    engine?.seek(engine.time() + delta);
  },
  onVolumeDelta(delta) {
    if (!engine || engine.audio < 0) return;
    const active = videos[engine.audio];
    const nextVolume = Math.max(0, Math.min(1, Math.round((active.volume + delta) * 10) / 10));
    savedVolume = nextVolume;
    applyVolume(savedVolume);
    scheduleVolumeSave(savedVolume);
  },
  onToggleFullscreen: toggleFullscreen,
  onToggleMute: toggleMute,
  onToggleCaptions: toggleCaptions,
  onSwapViews() {
    if (singleMode || /** @type {HTMLButtonElement} */ ($("swap-views")).disabled) return false;
    setPrimary(1 - primary);
    return true;
  },
  onTogglePlaylist() {
    if ($("toggle-playlist").hidden) return false;
    playlist.show($("playlist-panel").hidden, { focus: false });
    return true;
  },
  onStepRate(direction) {
    applyRate(stepPresetRate(engine?.rate || savedRate, direction));
  },
  onResetRate() {
    applyRate(1);
  }
});

document.addEventListener("fullscreenchange", () => {
  if (!engine) return;
  engine.resumeIfReady();
  if (!document.fullscreenElement && engine.wantPlaying) engine.tick();
});
document.addEventListener("visibilitychange", handleVisibilityChange);

window.addEventListener("pagehide", () => {
  document.removeEventListener("visibilitychange", handleVisibilityChange);
  cancelScheduledRecovery({ resetAttempts: true });
  clearLoadIntent();
  unbindShortcuts();
  focusGuard.destroy();
  playlist.destroy();
  speedControl.destroy();
  sourceSelectUis.forEach((ui) => ui.destroy());
  reviewSourceUi.destroy();
  flushVolumeSave();
  void persistProgress({ force: true });
  engine?.destroy();
  changingSources = true;
  subtitles.forEach((control) => control.destroy());
  updateCaptionPair(0, false);
  transcript.setTrack(null);
  players.forEach((player) => player?.destroy());
});
void load();
