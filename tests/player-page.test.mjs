import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { SyncPlayer, recordingOffset } from "../extension/lib/sync-player.js";
import { mediaKey, formatClock } from "../extension/lib/media.js";
import { bindSubtitles } from "../extension/lib/subtitles.js";
import { bindPairedSubtitles, resolveCourseSubtitleAnchor } from "../extension/lib/paired-subtitles.js";
import { bindPlaybackSpeed, stepPresetRate } from "../extension/lib/playback-speed.js";
import { bindTranscript } from "../extension/lib/transcript.js";
import { computeWatchStatus, resumeTimeFor } from "../extension/lib/watch-progress.js";
import { buildAudioPref, mediaRole, mergePlayerPrefs, normalizePlayerPrefs, resolveAudioPref, resolveOffsetPref } from "../extension/lib/player-prefs.js";
import { bindPlaylistPanel } from "../extension/lib/playlist-panel.js";
import { bindPlayerFocusGuard, bindPlayerShortcuts } from "../extension/lib/player-shortcuts.js";
import { buildFailureActions, canTriggerAutoRefresh, decideMediaRecovery, refreshFailureActions, renderMessageBar } from "../extension/lib/source-recovery.js";
import { enhanceSelect, enhanceSegmentedSelect } from "../extension/lib/custom-select.js";
import { snapshot, mediaUrl, createPlayerStub } from "./fixtures.mjs";

const html = await readFile(new URL("../extension/player.html", import.meta.url), "utf8");
const code = (await readFile(new URL("../extension/player.js", import.meta.url), "utf8")).replace(/^import .+;\r?$/gm, "");
const flush = () => new Promise((done) => setTimeout(done, 15));
async function page({ labels = ["画面 1", "画面 2"], captionResult = () => ({ ok: false, error: "本次回放没有可用的课程字幕" }), playlistResult, onMessage, prepareMedia } = {}) {
  const dom = new JSDOM(html, { url: "https://extension.test/player.html?id=demo", runScripts: "outside-only" });
  Object.assign(dom.window, { SyncPlayer, recordingOffset, bindSubtitles, bindPairedSubtitles, resolveCourseSubtitleAnchor, bindPlaybackSpeed, stepPresetRate, bindTranscript, formatClock, computeWatchStatus, resumeTimeFor, buildAudioPref, mediaRole, mergePlayerPrefs, normalizePlayerPrefs, resolveAudioPref, resolveOffsetPref, bindPlaylistPanel, bindPlayerFocusGuard, bindPlayerShortcuts, buildFailureActions, canTriggerAutoRefresh, decideMediaRecovery, refreshFailureActions, renderMessageBar, enhanceSelect, enhanceSegmentedSelect, createLecturePlayer: createPlayerStub });
  let stamp = 1700000000;
  const captionRequests = [];
  dom.window.chrome = { runtime: { async sendMessage(message) {
    if (onMessage) {
      const custom = await onMessage(message);
      if (custom !== undefined) return custom;
    }
    if (message.type === "GET_SUBTITLES") { captionRequests.push(message.key); return captionResult(message.key); }
    if (message.type === "GET_PLAYLIST") {
      return playlistResult ? structuredClone(playlistResult) : { ok: true, supported: false, lessons: [], progress: {}, prefs: { autoPlayNext: true } };
    }
    if (message.type === "SAVE_PROGRESS") return { ok: true, record: { liveId: message.liveId, time: message.time, duration: message.duration, ratio: message.ended ? 1 : (message.duration ? message.time / message.duration : 0), status: message.ended ? "watched" : "watching" } };
    if (message.type === "SET_PLAYER_PREFS") return { ok: true, prefs: { autoPlayNext: message.autoPlayNext } };
    return { ok: true, courseTitle: "数据库系统", media: snapshot.media.map((item, index) => ({ ...item, key: mediaKey(item.url), label: labels[index], url: mediaUrl(index ? "CloudIPC-demo-b" : "CloudIPC-demo-a", stamp) })) };
  } } };
  dom.window.HTMLMediaElement.prototype.load = function() { this.currentTime = 0; queueMicrotask(() => this.dispatchEvent(new dom.window.Event("loadedmetadata"))); };
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.play = () => Promise.resolve();
  const videos = [...dom.window.document.querySelectorAll("video")];
  videos.forEach((video) => {
    Object.defineProperty(video, "duration", { configurable: true, get: () => 120 });
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
  });
  prepareMedia?.(dom.window);
  dom.window.eval(code);
  await flush();
  return { dom, document: dom.window.document, videos, captionRequests, refreshSignature() { stamp += 300; } };
}
function close(dom) { dom.window.dispatchEvent(new dom.window.Event("pagehide")); dom.window.close(); }

test("player page supports timeline, either-video seek and audio selection", async () => {
  const { dom, document, videos } = await page();
  const change = (node) => node.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  try {
    assert.equal(document.querySelector("#play").disabled, false);
    document.querySelector("#timeline").value = 35; change(document.querySelector("#timeline"));
    assert.deepEqual(videos.map((video) => video.currentTime), [35, 35]);
    videos[1].currentTime = 70; videos[1].dispatchEvent(new dom.window.Event("seeking"));
    assert.equal(videos[0].currentTime, 70);
    const audio = document.querySelector('input[name="audio"][value="1"]'); audio.checked = true; change(audio);
    assert.deepEqual(videos.map((video) => video.muted), [true, false]);
    const offset = document.querySelector("#offset"); offset.value = -3; change(offset);
    assert.deepEqual(videos.map((video) => video.currentTime), [70, 67]);
  } finally { close(dom); }
});

test("refreshing signed sources preserves manual offset, playback speed and position", async () => {
  const fixture = await page();
  const { dom, document, videos } = fixture;
  const change = (node) => node.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  try {
    const timeline = document.querySelector("#timeline"); timeline.value = 35; change(timeline);
    const offset = document.querySelector("#offset"); offset.value = -3; change(offset);
    const rate = document.querySelector("#rate"); rate.value = "1.5"; change(rate);
    fixture.refreshSignature();
    document.querySelector("#refresh").click(); await flush();
    assert.match(videos[0].src, /1700000300/);
    assert.equal(offset.value, "-3");
    assert.deepEqual(videos.map((video) => video.currentTime), [35, 32]);
    assert.deepEqual(videos.map((video) => video.playbackRate), [1.5, 1.5]);
  } finally { close(dom); }
});

test("selecting the same source twice disables playback with a useful message", async () => {
  const { dom, document } = await page();
  try {
    const second = document.querySelector("#source-1");
    second.value = document.querySelector("#source-0").value;
    second.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    assert.equal(document.querySelector("#play").disabled, true);
    assert.match(document.querySelector("#message").textContent, /两路不同/);
  } finally { close(dom); }
});

test("both cameras follow extended presets, custom rates and 0.1 steps without overwriting the user's input", async () => {
  const { dom, videos, document } = await page();
  const select = document.querySelector("#rate");
  const input = document.querySelector("#speed-control input");
  const [slower, faster] = document.querySelectorAll("#speed-control button");
  const change = (element) => element.dispatchEvent(new dom.window.Event("change"));
  try {
    for (const rate of [2.5, 3, 1]) {
      select.value = rate; change(select);
      assert.deepEqual(videos.map((v) => v.playbackRate), [rate, rate]);
    }
    faster.click(); assert.deepEqual(videos.map((v) => v.playbackRate), [1.1, 1.1]);
    input.value = "1.37"; change(input);
    slower.click(); assert.equal(select.value, "1.27");
    assert.deepEqual(videos.map((v) => v.playbackRate), [1.27, 1.27]);
    input.value = "8"; change(input); assert.equal(videos[0].playbackRate, 1.27);
    input.value = "4"; change(input); assert.equal(faster.disabled, true);
  } finally { close(dom); }
});

test("the labelled slide opens large and swapping views preserves both streams, sound, speed and time", async (t) => {
  const { dom, document, videos, captionRequests } = await page({ labels: ["教室", "课件"] });
  t.after(() => close(dom));
  const get = (id) => document.getElementById(id);
  const change = (element) => element.dispatchEvent(new dom.window.Event("change"));
  const sources = videos.map(v => v.src);
  assert.equal(document.querySelector(".screens").dataset.primary, "1");
  assert.equal(get("review").hidden, true);
  get("rate").value = "2.5"; change(get("rate"));
  get("timeline").value = "31"; change(get("timeline"));
  get("swap-views").click();
  assert.equal(get("screen-role-0").textContent, "主画面");
  assert.deepEqual(videos.map(v => v.src), sources);
  assert.deepEqual(videos.map(v => v.currentTime), [31, 31]);
  assert.deepEqual(videos.map(v => v.playbackRate), [2.5, 2.5]);
  assert.deepEqual(videos.map(v => v.muted), [false, true]);
  assert.deepEqual(captionRequests, sources.map(mediaKey));
  get("toggle-review").click();
  await flush();
  assert.equal(get("review-source").value, "0");
  assert.match(get("subtitles-0").textContent, /没有可用/);
  get("close-review").click();
  assert.equal(document.activeElement, get("toggle-review"));
  get("toggle-review").click();
  assert.equal(captionRequests.length, 2);
});

test("opening, searching and seeking secondary-camera captions respects offset, overlap and track selection", async (t) => {
  const cues = [
    { startTime: 1, endTime: 2, text: "开场" },
    { startTime: 18, endTime: 26, text: "主键与外键" },
    { startTime: 31, endTime: 40, text: "学生表" }
  ];
  let track, copy;
  const { dom, document, videos, captionRequests } = await page({
    labels: ["教室", "课件"],
    captionResult: key => key.includes("demo-b") ? { ok: true, cues } : { ok: false, error: "此画面没有独立字幕" },
    prepareMedia(win) {
      track = Object.assign(new win.EventTarget(), { cues, activeCues: [], mode: "disabled" });
      Object.defineProperty(win.HTMLTrackElement.prototype, "track", { get: () => track });
      win.URL.createObjectURL = () => "blob:course-captions";
      win.URL.revokeObjectURL = () => {};
      win.VTTCue = class { constructor(startTime, endTime, text) { Object.assign(this, { startTime, endTime, text }); } };
      win.HTMLMediaElement.prototype.addTextTrack = () => {
        copy = { cues: [], addCue(c) { this.cues.push(c); }, removeCue(c) { this.cues.splice(this.cues.indexOf(c), 1); } };
        return copy;
      };
    }
  });
  t.after(() => close(dom));
  const { Event } = dom.window;
  const get = (id) => document.getElementById(id);
  const offset = get("offset");
  offset.value = "5"; offset.dispatchEvent(new Event("change"));
  get("toggle-review").click(); await flush();
  assert.equal(get("review-source").value, "1");
  assert.deepEqual(captionRequests, videos.map(video => mediaKey(video.src)));
  videos[1].querySelector("track").dispatchEvent(new Event("load"));
  assert.equal(copy.mode, "showing");
  assert.deepEqual(copy.cues.map(c => c.startTime), [13, 26]);
  const entries = [...get("cue-list").querySelectorAll("button")];
  assert.equal(entries.length, 3);
  assert.equal(entries[0].disabled, true);
  const query = get("cue-search");
  query.value = "外键"; query.dispatchEvent(new Event("input"));
  assert.match(get("cue-count").textContent, /1 \/ 3/);
  assert.deepEqual(entries.map(b => b.parentElement.hidden), [true, false, true]);
  entries[1].querySelector("span").click();
  assert.deepEqual(videos.map(v => v.currentTime), [13, 18]);
  track.activeCues = [cues[1]];
  track.dispatchEvent(new Event("cuechange"));
  assert.equal(entries[1].getAttribute("aria-current"), "true");
  get("toggle-captions").click();
  assert.equal(track.mode, "hidden");
  assert.equal(copy.mode, "hidden");
  assert.equal(get("cue-list").querySelectorAll("button").length, 3);
  assert.equal(query.value, "外键");
  assert.equal(get("toggle-captions").getAttribute("aria-pressed"), "false");
  get("toggle-captions").click();
  assert.equal(track.mode, "showing");
  assert.equal(copy.mode, "showing");
  query.value = "无匹配"; query.dispatchEvent(new Event("input"));
  assert.match(get("cue-empty").textContent, /没有匹配/);
  get("close-review").click(); get("toggle-review").click();
  assert.equal(query.value, "无匹配");
  get("review-source").value = "0"; get("review-source").dispatchEvent(new Event("change"));
  assert.match(get("shared-caption-note").textContent, /课件/);
  query.value = ""; query.dispatchEvent(new Event("input"));
  entries[2].click();
  assert.deepEqual(videos.map(v => v.currentTime), [26, 31]);
  const mode = get("subtitles-1").querySelector("select");
  mode.value = "off"; mode.dispatchEvent(new Event("change"));
  assert.equal(get("cue-list").children.length, 0);
  assert.equal(get("cue-list").hidden, true);
  assert.equal(copy.mode, "disabled");
  get("review-source").value = "0"; get("review-source").dispatchEvent(new Event("change"));
  assert.equal(captionRequests.length, 2);
});

test("keyboard shortcuts seek and toggle playback without pausing active playback or hijacking inputs", async (t) => {
  const { dom, document, videos } = await page({
    prepareMedia(win) {
      const states = new WeakMap();
      Object.defineProperty(win.HTMLMediaElement.prototype, "paused", { get() { return states.get(this) ?? true; } });
      win.HTMLMediaElement.prototype.play = function() { states.set(this, false); return Promise.resolve(); };
      win.HTMLMediaElement.prototype.pause = function() { states.set(this, true); };
    }
  });
  t.after(() => close(dom));
  const key = (code, init = {}, target = document.body) => {
    target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { code, bubbles: true, cancelable: true, ...init }));
  };

  key("Space");
  await flush();
  assert.equal(document.querySelector("#play").textContent, "暂停");
  assert.ok(videos.every((v) => !v.paused));

  key("ArrowRight");
  await flush();
  assert.deepEqual(videos.map((v) => v.currentTime), [5, 5]);
  assert.ok(videos.every((v) => !v.paused));

  key("ArrowRight", { shiftKey: true });
  await flush();
  assert.deepEqual(videos.map((v) => v.currentTime), [15, 15]);
  assert.ok(videos.every((v) => !v.paused));

  key("ArrowLeft");
  await flush();
  assert.deepEqual(videos.map((v) => v.currentTime), [10, 10]);
  assert.ok(videos.every((v) => !v.paused));

  // Pressing Space while focus is on +10s still toggles playback cleanly.
  key("Space", {}, document.querySelector("#forward"));
  await flush();
  assert.equal(document.querySelector("#play").textContent, "播放");
  assert.ok(videos.every((v) => v.paused));

  // Seeking while paused stays paused.
  key("ArrowRight");
  await flush();
  assert.deepEqual(videos.map((v) => v.currentTime), [15, 15]);
  assert.ok(videos.every((v) => v.paused));

  // Editable fields are never hijacked.
  const search = document.querySelector("#cue-search");
  key("Space", {}, search);
  key("ArrowRight", {}, search);
  await flush();
  assert.deepEqual(videos.map((v) => v.currentTime), [15, 15]);
  assert.ok(videos.every((v) => v.paused));
});

test("course playlist switches lessons in place, tracks watched status and counts down auto-next", async (t) => {
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 周 周一 第 1-2 节", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "102", index: 2, title: "第 1 周 周三 第 1-2 节", shortDate: "09-09", timeRange: "08:30–10:05", available: true },
    { liveId: "103", index: 3, title: "第 2 周 周一 第 1-2 节", shortDate: "09-14", timeRange: "08:30–10:05", available: false }
  ];
  const progress = {
    "101": { liveId: "101", courseKey: "code:CS101", time: 45, duration: 120, ratio: 0.375, status: "watching", manual: false }
  };
  const loadedLessons = [];
  const savedProgress = [];
  const { dom, document, videos } = await page({
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress, prefs: { autoPlayNext: true } },
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        return {
          ok: true, courseTitle: "数据库系统", currentLiveId: "101",
          media: [
            { key: mediaKey(mediaUrl("CloudIPC-101-a")), label: "课件", url: mediaUrl("CloudIPC-101-a") },
            { key: mediaKey(mediaUrl("CloudIPC-101-b")), label: "教室", url: mediaUrl("CloudIPC-101-b") }
          ]
        };
      }
      if (message.type === "LOAD_LESSON") {
        loadedLessons.push(message.liveId);
        return {
          ok: true, courseTitle: "数据库系统", lessonTitle: "第 1 周 周三 第 1-2 节", currentLiveId: message.liveId,
          media: [
            { key: mediaKey(mediaUrl(`CloudIPC-${message.liveId}-a`)), label: "课件", url: mediaUrl(`CloudIPC-${message.liveId}-a`) },
            { key: mediaKey(mediaUrl(`CloudIPC-${message.liveId}-b`)), label: "教室", url: mediaUrl(`CloudIPC-${message.liveId}-b`) }
          ]
        };
      }
      if (message.type === "SAVE_PROGRESS") {
        savedProgress.push(message);
        const status = message.ended ? "watched" : "watching";
        progress[message.liveId] = { liveId: message.liveId, time: message.time, duration: message.duration, ratio: message.ended ? 1 : message.time / message.duration, status };
        return { ok: true, record: progress[message.liveId] };
      }
      if (message.type === "TOGGLE_WATCHED") {
        const nextStatus = progress[message.liveId]?.status === "watched" ? "unwatched" : "watched";
        progress[message.liveId] = { liveId: message.liveId, time: nextStatus === "watched" ? 120 : 0, duration: 120, ratio: nextStatus === "watched" ? 1 : 0, status: nextStatus, manual: true };
        return { ok: true, record: progress[message.liveId] };
      }
    },
    prepareMedia(win) {
      const states = new WeakMap();
      Object.defineProperty(win.HTMLMediaElement.prototype, "paused", { get() { return states.get(this) ?? true; } });
      win.HTMLMediaElement.prototype.play = function() { states.set(this, false); return Promise.resolve(); };
      win.HTMLMediaElement.prototype.pause = function() { states.set(this, true); };
    }
  });
  t.after(() => close(dom));

  // Initial lesson auto-resumes to saved watching position (45s) and shows playlist controls.
  assert.equal(document.querySelector("#toggle-playlist").hidden, false);
  assert.equal(document.querySelector("#playlist-badge").textContent, "0/2");
  assert.deepEqual(videos.map((v) => v.currentTime), [45, 45]);

  // Opening playlist renders 3 items (1 upcoming disabled) and toggles manual watched state.
  document.querySelector("#toggle-playlist").click();
  assert.equal(document.querySelector("#playlist-panel").hidden, false);
  const items = [...document.querySelectorAll("#playlist-list .playlist-item")];
  assert.equal(items.length, 3);
  assert.equal(items[2].querySelector(".lesson-select").disabled, true);

  items[0].querySelector(".lesson-mark").click();
  await flush();
  assert.equal(document.querySelector("#playlist-badge").textContent, "1/2");
  assert.equal(document.querySelector("#playlist-overall-fill").style.width, "50%");

  // Sidebar tabs switch smoothly between 课程目录 and 字幕复习.
  document.querySelector(".side-tab-review").click();
  assert.equal(document.querySelector("#playlist-panel").hidden, true);
  assert.equal(document.querySelector("#review").hidden, false);
  document.querySelector(".side-tab-playlist").click();
  assert.equal(document.querySelector("#playlist-panel").hidden, false);
  assert.equal(document.querySelector("#review").hidden, true);

  // Filtering to unwatched hides the watched lesson and the upcoming lesson.
  const filter = document.querySelector("#playlist-filter");
  filter.value = "unwatched";
  filter.dispatchEvent(new dom.window.Event("change"));
  assert.equal(document.querySelectorAll("#playlist-list .playlist-item").length, 1);
  assert.equal(document.querySelector("#playlist-list .playlist-item").dataset.liveId, "102");

  // Clicking Play then ending ONLY a shorter stream while the longer peer still has time left does NOT end the lesson.
  Object.defineProperty(videos[0], "duration", { configurable: true, get: () => 60 });
  document.querySelector("#play").click();
  await flush();
  videos[0].currentTime = 60;
  videos[1].currentTime = 60;
  videos[0].dispatchEvent(new dom.window.Event("ended"));
  await flush();
  assert.equal(document.querySelector("#next-countdown").hidden, true);
  assert.equal(videos[1].paused, false);

  // Once the longer stream also reaches the end, auto-next countdown triggers and marks ended.
  videos[1].currentTime = 120;
  videos[1].dispatchEvent(new dom.window.Event("ended"));
  await flush();
  assert.equal(document.querySelector("#next-countdown").hidden, false);
  assert.match(document.querySelector("#next-countdown-text").textContent, /自动播放下一节/);
  assert.ok(savedProgress.some((entry) => entry.liveId === "101" && entry.ended));
  Object.defineProperty(videos[0], "duration", { configurable: true, get: () => 120 });

  // Clicking "立即播放" loads lesson 102 seamlessly in place and begins playback.
  document.querySelector("#play-next-now").click();
  await flush();
  assert.deepEqual(loadedLessons, ["102"]);
  assert.match(videos[0].src, /CloudIPC-102-a/);
  assert.match(videos[1].src, /CloudIPC-102-b/);
  assert.equal(document.querySelector("#next-countdown").hidden, true);
  assert.ok(videos.every((v) => !v.paused));
});

test("expired video source auto-refreshes once, restores playback, and routes failure actions by cause without retrying", async (t) => {
  let refreshMode = "ok";
  let autoRefreshCalls = 0;
  const makeMedia = (stamp) => [
    { key: mediaKey(mediaUrl("CloudIPC-demo-a", stamp)), label: "课件", url: mediaUrl("CloudIPC-demo-a", stamp) },
    { key: mediaKey(mediaUrl("CloudIPC-demo-b", stamp)), label: "教室", url: mediaUrl("CloudIPC-demo-b", stamp) }
  ];
  const { dom, document, videos } = await page({
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        if (!message.refresh) return { ok: true, courseTitle: "数据库系统", currentLiveId: "101", media: makeMedia(1700000000) };
        if (message.auto) autoRefreshCalls++;
        if (refreshMode === "ok") return { ok: true, courseTitle: "数据库系统", currentLiveId: "101", media: makeMedia(1700009999) };
        if (refreshMode === "login") return { ok: false, reason: "login", error: "西电智课登录已过期，请重新登录。" };
        if (refreshMode === "network") return { ok: false, reason: "network", error: "网络连接失败，请检查网络后重试。" };
        if (refreshMode === "generating") return { ok: false, reason: "generating", error: "该课次的视频回看仍在生成中。" };
      }
    },
    prepareMedia(win) {
      const states = new WeakMap();
      Object.defineProperty(win.HTMLMediaElement.prototype, "paused", { get() { return states.get(this) ?? true; } });
      win.HTMLMediaElement.prototype.play = function() { states.set(this, false); return Promise.resolve(); };
      win.HTMLMediaElement.prototype.pause = function() { states.set(this, true); };
    }
  });
  t.after(() => close(dom));
  const change = (el) => el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

  document.querySelector("#offset").value = "-4"; change(document.querySelector("#offset"));
  document.querySelector("#rate").value = "1.5"; change(document.querySelector("#rate"));
  document.querySelector("#timeline").value = "40"; change(document.querySelector("#timeline"));
  document.querySelector("#play").click();
  await flush();

  // Trigger a media load error while playing -> auto-refreshes once, preserves offset/rate/position and resumes playback.
  videos[0].dispatchEvent(new dom.window.Event("error"));
  await flush();
  assert.equal(autoRefreshCalls, 1);
  assert.match(videos[0].src, /1700009999/);
  assert.deepEqual(videos.map((v) => v.currentTime), [40, 36]);
  assert.deepEqual(videos.map((v) => v.playbackRate), [1.5, 1.5]);
  assert.ok(videos.every((v) => !v.paused));
  assert.match(document.querySelector("#message").textContent, /已自动续签/);

  // Test login-expired failure on a fresh page: 1 attempt only, shows login link + refresh button, no auto-retry on 2nd error.
  refreshMode = "login";
  autoRefreshCalls = 0;
  const loginFixture = await page({
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        if (!message.refresh) return { ok: true, courseTitle: "数据库系统", currentLiveId: "101", media: makeMedia(1700000000) };
        if (message.auto) autoRefreshCalls++;
        if (refreshMode === "login") return { ok: false, reason: "login", error: "西电智课登录已过期，请重新登录。" };
        if (refreshMode === "network") return { ok: false, reason: "network", error: "网络连接失败，请检查网络后重试。" };
        return { ok: false, reason: "generating", error: "该课次的视频回看仍在生成中。" };
      }
    }
  });
  t.after(() => close(loginFixture.dom));

  loginFixture.videos[0].dispatchEvent(new loginFixture.dom.window.Event("error"));
  await flush();
  assert.equal(autoRefreshCalls, 1);
  const loginLink = loginFixture.document.querySelector("#message .message-link");
  assert.ok(loginLink && loginLink.href.startsWith("https://xdspoc.xidian.edu.cn/"));
  assert.ok(loginFixture.document.querySelector("#message .message-retry"));

  // A second error does NOT auto-retry.
  loginFixture.videos[0].dispatchEvent(new loginFixture.dom.window.Event("error"));
  await flush();
  assert.equal(autoRefreshCalls, 1);

  // Network error shows retry button without misleading login link.
  refreshMode = "network";
  const netFixture = await page({
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        if (!message.refresh) return { ok: true, courseTitle: "数据库系统", currentLiveId: "101", media: makeMedia(1700000000) };
        return { ok: false, reason: "network", error: "网络连接失败，请检查网络后重试。" };
      }
    }
  });
  t.after(() => close(netFixture.dom));
  netFixture.videos[0].dispatchEvent(new netFixture.dom.window.Event("error"));
  await flush();
  assert.equal(netFixture.document.querySelector("#message .message-link"), null);
  assert.ok(netFixture.document.querySelector("#message .message-retry"));
});

test("initial resume and lesson switch autoplay wait until both videos finish loading metadata", async (t) => {
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "102", index: 2, title: "第 2 讲", shortDate: "09-09", timeRange: "08:30–10:05", available: true }
  ];
  const progress = {
    "101": { liveId: "101", courseKey: "code:CS101", time: 45, duration: 120, ratio: 0.375, status: "watching", manual: false },
    "102": { liveId: "102", courseKey: "code:CS101", time: 30, duration: 120, ratio: 0.25, status: "watching", manual: false }
  };
  let videoStates;
  const { dom, document, videos } = await page({
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress, prefs: { autoPlayNext: true } },
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        return {
          ok: true, courseTitle: "数据库系统", currentLiveId: "101",
          media: [
            { key: mediaKey(mediaUrl("CloudIPC-101-a")), label: "课件", url: mediaUrl("CloudIPC-101-a") },
            { key: mediaKey(mediaUrl("CloudIPC-101-b")), label: "教室", url: mediaUrl("CloudIPC-101-b") }
          ]
        };
      }
      if (message.type === "LOAD_LESSON") {
        return {
          ok: true, courseTitle: "数据库系统", lessonTitle: "第 2 讲", currentLiveId: message.liveId,
          media: [
            { key: mediaKey(mediaUrl(`CloudIPC-${message.liveId}-a`)), label: "课件", url: mediaUrl(`CloudIPC-${message.liveId}-a`) },
            { key: mediaKey(mediaUrl(`CloudIPC-${message.liveId}-b`)), label: "教室", url: mediaUrl(`CloudIPC-${message.liveId}-b`) }
          ]
        };
      }
    },
    prepareMedia(win) {
      videoStates = new WeakMap();
      const stateOf = (el) => {
        if (!videoStates.has(el)) videoStates.set(el, { duration: NaN, readyState: 0, paused: true });
        return videoStates.get(el);
      };
      win.HTMLMediaElement.prototype.load = function() {
        const st = stateOf(this);
        st.duration = NaN;
        st.readyState = 0;
        st.paused = true;
        this.currentTime = 0;
      };
      win.HTMLMediaElement.prototype.play = function() { stateOf(this).paused = false; return Promise.resolve(); };
      win.HTMLMediaElement.prototype.pause = function() { stateOf(this).paused = true; };
      for (const video of win.document.querySelectorAll("video")) {
        Object.defineProperty(video, "duration", { configurable: true, get() { return stateOf(this).duration; } });
        Object.defineProperty(video, "readyState", { configurable: true, get() { return stateOf(this).readyState; } });
        Object.defineProperty(video, "paused", { configurable: true, get() { return stateOf(this).paused; } });
      }
    }
  });
  t.after(() => close(dom));

  const readyVideo = (video, duration = 120) => {
    const st = videoStates.get(video);
    st.duration = duration;
    st.readyState = 4;
    video.dispatchEvent(new dom.window.Event("loadedmetadata"));
  };

  // Playlist arrived before either video loaded metadata; only video 0 ready should still wait.
  readyVideo(videos[0]);
  await flush();
  assert.deepEqual(videos.map((v) => v.currentTime), [0, 0]);

  // Once video 1 metadata arrives, initial resume seeks both videos cleanly.
  readyVideo(videos[1]);
  await flush();
  assert.deepEqual(videos.map((v) => v.currentTime), [45, 45]);
  assert.match(document.querySelector("#message").textContent, /已定位到上次观看位置/);

  // Switching to lesson 102 with staggered metadata waits for both videos, then seeks to 30s and plays without error.
  document.querySelector("#next-lesson").click();
  await flush();
  readyVideo(videos[0]);
  await flush();
  assert.equal(videos[0].paused, true);
  assert.doesNotMatch(document.querySelector("#message").textContent, /等待两路视频就绪/);

  readyVideo(videos[1]);
  await flush();
  assert.deepEqual(videos.map((v) => v.currentTime), [30, 30]);
  assert.ok(videos.every((v) => !v.paused));
});

test("restores and persists layered global and per-course player preferences", async (t) => {
  const savedPatches = [];
  const storedPrefs = {
    autoPlayNext: false,
    rate: 1.5,
    volume: 0.6,
    captionsEnabled: false,
    audio: { mode: "channel", role: "classroom", index: 1 },
    courses: {
      "code:CS101": {
        audio: { mode: "channel", role: "classroom", index: 0 },
        offset: -2.5,
        updatedAt: 1000
      }
    }
  };
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true }
  ];
  const { dom, document, videos } = await page({
    // Put 教室 at index 0 and 课件 at index 1 to verify role-based audio resolution.
    labels: ["教室", "课件"],
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress: {}, prefs: storedPrefs },
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        return {
          ok: true,
          courseTitle: "数据库系统",
          currentLiveId: "101",
          prefs: storedPrefs,
          media: [
            { key: mediaKey(mediaUrl("CloudIPC-101-cam")), label: "教室", url: mediaUrl("CloudIPC-101-cam") },
            { key: mediaKey(mediaUrl("CloudIPC-101-ppt")), label: "课件", url: mediaUrl("CloudIPC-101-ppt") }
          ]
        };
      }
      if (message.type === "SET_PLAYER_PREFS") {
        savedPatches.push(message);
        return { ok: true, prefs: mergePlayerPrefs(storedPrefs, message) };
      }
    }
  });
  t.after(() => close(dom));

  // Global prefs restored on boot: rate 1.5x, volume 0.6, captions off, autoPlayNext off.
  assert.deepEqual(videos.map((v) => v.playbackRate), [1.5, 1.5]);
  assert.deepEqual(videos.map((v) => v.volume), [0.6, 0.6]);
  assert.equal(document.querySelector("#toggle-captions").getAttribute("aria-pressed"), "false");
  assert.equal(document.querySelector("#auto-next").checked, false);

  // Role-based audio matched "教室" at index 0, and course offset -2.5 applied once playlist returned courseKey.
  assert.deepEqual(videos.map((v) => v.muted), [false, true]);
  assert.equal(document.querySelector('input[name="audio"][value="0"]').checked, true);
  assert.equal(document.querySelector("#offset").value, "-2.5");

  // User interactions persist rate, captions, audio (with role + courseKey), offset, reset-offset, and volume.
  const rateSelect = document.querySelector("#rate");
  rateSelect.value = "2";
  rateSelect.dispatchEvent(new dom.window.Event("change"));

  document.querySelector("#toggle-captions").click();

  const audio1 = document.querySelector('input[name="audio"][value="1"]');
  audio1.checked = true;
  audio1.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

  const offsetInput = document.querySelector("#offset");
  offsetInput.value = "3.5";
  offsetInput.dispatchEvent(new dom.window.Event("change"));

  document.querySelector("#reset-offset").click();
  assert.equal(offsetInput.value, "0");

  document.body.dispatchEvent(new dom.window.KeyboardEvent("keydown", { code: "ArrowDown", bubbles: true, cancelable: true }));
  assert.deepEqual(videos.map((v) => v.volume), [0.5, 0.5]);

  // Flushing via pagehide immediately sends pending debounced volume.
  dom.window.dispatchEvent(new dom.window.Event("pagehide"));
  await flush();

  assert.ok(savedPatches.some((p) => p.rate === 2));
  assert.ok(savedPatches.some((p) => p.captionsEnabled === true));
  assert.ok(savedPatches.some((p) => p.courseKey === "code:CS101" && p.audio?.mode === "channel" && p.audio?.role === "slide" && p.audio?.index === 1));
  assert.ok(savedPatches.some((p) => p.courseKey === "code:CS101" && p.offset === 3.5));
  assert.ok(savedPatches.some((p) => p.courseKey === "code:CS101" && p.offset === null));
  assert.ok(savedPatches.some((p) => p.volume === 0.5));
});

test("player degrades cleanly to single-stream mode and transitions seamlessly between single and dual lessons", async (t) => {
  const lessons = [
    { liveId: "201", index: 1, title: "第 1 讲（单画面）", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "202", index: 2, title: "第 2 讲（双画面）", shortDate: "09-09", timeRange: "08:30–10:05", available: true },
    { liveId: "203", index: 3, title: "第 3 讲（单画面）", shortDate: "09-11", timeRange: "08:30–10:05", available: true }
  ];
  const { dom, document, videos } = await page({
    playlistResult: { ok: true, supported: true, courseKey: "code:CS201", courseTitle: "编译原理", currentLiveId: "201", lessons, progress: {}, prefs: { autoPlayNext: true } },
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        return {
          ok: true,
          courseTitle: "编译原理",
          currentLiveId: "201",
          media: [{ key: mediaKey(mediaUrl("CloudIPC-201-ppt")), label: "课件", url: mediaUrl("CloudIPC-201-ppt") }]
        };
      }
      if (message.type === "LOAD_LESSON") {
        if (message.liveId === "202") {
          return {
            ok: true,
            courseTitle: "编译原理",
            lessonTitle: "第 2 讲（双画面）",
            currentLiveId: "202",
            media: [
              { key: mediaKey(mediaUrl("CloudIPC-202-ppt")), label: "课件", url: mediaUrl("CloudIPC-202-ppt") },
              { key: mediaKey(mediaUrl("CloudIPC-202-cam")), label: "教室", url: mediaUrl("CloudIPC-202-cam") }
            ]
          };
        }
        return {
          ok: true,
          courseTitle: "编译原理",
          lessonTitle: "第 3 讲（单画面）",
          currentLiveId: "203",
          media: [{ key: mediaKey(mediaUrl("CloudIPC-203-ppt")), label: "课件", url: mediaUrl("CloudIPC-203-ppt") }]
        };
      }
    },
    prepareMedia(win) {
      const states = new WeakMap();
      Object.defineProperty(win.HTMLMediaElement.prototype, "paused", { configurable: true, get() { return states.get(this) ?? true; } });
      win.HTMLMediaElement.prototype.play = function() { states.set(this, false); return Promise.resolve(); };
      win.HTMLMediaElement.prototype.pause = function() { states.set(this, true); };
    }
  });
  t.after(() => close(dom));

  // Starts in single-stream mode: secondary view and dual-only controls hidden, playback enabled.
  assert.equal(document.querySelector(".screens").dataset.mode, "single");
  assert.equal(document.querySelector("#screen-1").hidden, true);
  assert.equal(document.querySelector("#swap-views").hidden, true);
  assert.equal(document.querySelector("#audio-option-1").hidden, true);
  assert.equal(document.querySelector("#offset-wrap").hidden, true);
  assert.equal(document.querySelector("#play").disabled, false);
  assert.equal(document.querySelector("#screen-role-0").textContent, "单画面");
  assert.match(document.querySelector("#sync-status").textContent, /单画面/);

  // Switch to dual-stream lesson 202: restores dual layout and plays both videos.
  document.querySelector("#next-lesson").click();
  await flush();
  assert.equal(document.querySelector(".screens").dataset.mode, "dual");
  assert.equal(document.querySelector("#screen-1").hidden, false);
  assert.equal(document.querySelector("#swap-views").hidden, false);
  assert.equal(document.querySelector("#audio-option-1").hidden, false);
  assert.equal(document.querySelector("#offset-wrap").hidden, false);
  assert.match(videos[0].src, /CloudIPC-202-ppt/);
  assert.match(videos[1].src, /CloudIPC-202-cam/);
  assert.ok(videos.every((v) => !v.paused));

  // Switch to single-stream lesson 203: degrades back to single layout and resets video 1.
  document.querySelector("#next-lesson").click();
  await flush();
  assert.equal(document.querySelector(".screens").dataset.mode, "single");
  assert.equal(document.querySelector("#screen-1").hidden, true);
  assert.equal(videos[1].getAttribute("src"), null);
  assert.equal(videos[0].paused, false);
  assert.match(videos[0].src, /CloudIPC-203-ppt/);
});

test("custom dropdowns, segmented controls, speed popover and timeline progress stay synchronized", async (t) => {
  const lessons = [
    { liveId: "301", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "302", index: 2, title: "第 2 讲", shortDate: "09-09", timeRange: "08:30–10:05", available: true }
  ];
  const progress = {
    "301": { liveId: "301", courseKey: "code:CS301", time: 120, duration: 120, ratio: 1, status: "watched" }
  };
  const { dom, document, videos } = await page({
    labels: ["教室", "课件"],
    playlistResult: { ok: true, supported: true, courseKey: "code:CS301", courseTitle: "操作系统", currentLiveId: "301", lessons, progress, prefs: { autoPlayNext: true } }
  });
  t.after(() => close(dom));

  // Timeline progress CSS custom property updates when seeking.
  const timeline = document.querySelector("#timeline");
  timeline.value = "60";
  timeline.dispatchEvent(new dom.window.Event("input"));
  assert.equal(timeline.style.getPropertyValue("--progress"), "50%");

  // Speed popover opens on trigger click, selects preset pill, updates videos and closes.
  const speedTrigger = document.querySelector("#speed-control .speed-trigger");
  const speedPopover = document.querySelector("#speed-control .speed-popover");
  assert.equal(speedPopover.hidden, true);
  speedTrigger.click();
  assert.equal(speedPopover.hidden, false);
  const preset2x = document.querySelector('#speed-control .speed-preset[data-rate="2"]');
  preset2x.click();
  assert.equal(speedPopover.hidden, true);
  assert.deepEqual(videos.map((v) => v.playbackRate), [2, 2]);
  assert.equal(document.querySelector("#speed-control .speed-trigger-value").textContent, "2×");

  // Playlist filter is enhanced into segmented pill buttons synced with #playlist-filter.
  document.querySelector("#toggle-playlist").click();
  const unwatchedBtn = document.querySelector('#playlist-panel .ui-segmented-btn[data-value="unwatched"]');
  assert.ok(unwatchedBtn);
  unwatchedBtn.click();
  assert.equal(document.querySelector("#playlist-filter").value, "unwatched");
  assert.equal(document.querySelectorAll("#playlist-list .playlist-item").length, 1);

  // Review source is enhanced into segmented buttons synced with #review-source.
  document.querySelector("#toggle-review").click();
  const reviewBtn0 = document.querySelector('#review .ui-segmented-btn[data-value="0"]');
  assert.equal(reviewBtn0.textContent, "教室");
  reviewBtn0.click();
  assert.equal(document.querySelector("#review-source").value, "0");

  // Source dropdown uses custom floating menu synced with #source-0 and closes on Escape.
  const source0Ui = document.querySelector("#source-0").closest(".ui-select");
  const sourceTrigger = source0Ui.querySelector(".ui-select-trigger");
  const sourceMenu = source0Ui.querySelector(".ui-select-menu");
  sourceTrigger.click();
  assert.equal(sourceMenu.hidden, false);
  sourceTrigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(sourceMenu.hidden, true);
});

test("long background idle and expired-source refresh automatically rebuild subtitle tracks without losing transcript search", async (t) => {
  const cues = [
    { startTime: 5, endTime: 12, text: "关系代数简介" },
    { startTime: 20, endTime: 28, text: "自然连接与投影" }
  ];
  const copiesByVideo = new Map();
  let blobCount = 0;
  let refreshCount = 0;
  const makeMedia = (stamp) => [
    { key: mediaKey(mediaUrl("CloudIPC-demo-a", stamp)), label: "课件", url: mediaUrl("CloudIPC-demo-a", stamp) },
    { key: mediaKey(mediaUrl("CloudIPC-demo-b", stamp)), label: "教室", url: mediaUrl("CloudIPC-demo-b", stamp) }
  ];
  const { dom, document, videos } = await page({
    captionResult: () => ({ ok: true, cues }),
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        if (message.refresh) refreshCount++;
        const stamp = message.refresh ? 1700005000 : 1700000000;
        return { ok: true, courseTitle: "数据库系统", currentLiveId: "101", media: makeMedia(stamp) };
      }
    },
    prepareMedia(win) {
      const trackMap = new WeakMap();
      Object.defineProperty(win.HTMLTrackElement.prototype, "track", {
        get() {
          if (!trackMap.has(this)) {
            trackMap.set(this, Object.assign(new win.EventTarget(), { cues, activeCues: [cues[1]], mode: "disabled" }));
          }
          return trackMap.get(this);
        }
      });
      win.URL.createObjectURL = () => "blob:idle-captions/" + ++blobCount;
      win.URL.revokeObjectURL = () => {};
      win.VTTCue = class { constructor(startTime, endTime, text) { Object.assign(this, { startTime, endTime, text }); } };
      win.HTMLMediaElement.prototype.addTextTrack = function() {
        const copy = { cues: [], addCue(c) { this.cues.push(c); }, removeCue(c) { this.cues.splice(this.cues.indexOf(c), 1); } };
        copiesByVideo.set(this, copy);
        return copy;
      };
    }
  });
  t.after(() => close(dom));

  const { Event } = dom.window;
  const loadPendingTracks = () => {
    videos.forEach((video) => {
      const tracks = video.querySelectorAll("track");
      if (tracks.length) tracks[tracks.length - 1].dispatchEvent(new Event("load"));
    });
  };

  loadPendingTracks();
  const offset = document.querySelector("#offset");
  offset.value = "4";
  offset.dispatchEvent(new Event("change"));
  // Course captions anchor to "教室" (index 1), so index 0 ("课件") shifts by -4s.
  assert.deepEqual(copiesByVideo.get(videos[0]).cues.map((c) => c.startTime), [1, 16]);

  // Open review panel and enter a search query.
  document.querySelector("#toggle-review").click();
  const search = document.querySelector("#cue-search");
  search.value = "投影";
  search.dispatchEvent(new Event("input"));
  assert.match(document.querySelector("#cue-count").textContent, /1 \/ 2/);

  // Simulate tab hidden for 60s then returning visible.
  let hidden = true;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  const realNow = dom.window.Date.now;
  let fakeNow = realNow();
  dom.window.Date.now = () => fakeNow;
  t.after(() => { dom.window.Date.now = realNow; });

  document.dispatchEvent(new Event("visibilitychange"));
  fakeNow += 60_000;
  hidden = false;
  const blobsBeforeWake = blobCount;
  document.dispatchEvent(new Event("visibilitychange"));
  assert.ok(blobCount > blobsBeforeWake, "returning from long idle rebuilds caption tracks");
  loadPendingTracks();
  assert.equal(search.value, "投影", "automatic caption resync preserves user search query");
  assert.deepEqual(copiesByVideo.get(videos[0]).cues.map((c) => c.startTime), [1, 16]);

  // Triggering expired-source auto-refresh also rebuilds caption tracks and keeps offset intact.
  const blobsBeforeRefresh = blobCount;
  videos[0].dispatchEvent(new Event("error"));
  await flush();
  assert.equal(refreshCount, 1);
  assert.ok(blobCount > blobsBeforeRefresh, "auto-refresh rebuilds caption tracks after video reload");
  loadPendingTracks();
  assert.equal(offset.value, "4");
  assert.deepEqual(copiesByVideo.get(videos[0]).cues.map((c) => c.startTime), [1, 16]);
  assert.equal(search.value, "投影");
});

test("switching lessons in playlist anchors shared course captions to the classroom camera when cameras have a recording offset", async (t) => {
  const cues = [
    { startTime: 10, endTime: 14, text: "大家好，今天讲数据库" },
    { startTime: 25, endTime: 30, text: "事务的原子性" }
  ];
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "102", index: 2, title: "第 2 讲", shortDate: "09-09", timeRange: "08:30–10:05", available: true }
  ];
  const pptLesson2 = mediaUrl("CloudIPC-102-ppt"); // starts at 1789109401000
  const camLesson2 = mediaUrl("CloudIPC-102-cam").replace("1789109401000", "1789109411000"); // starts 10s later -> offset = -10
  const copiesByVideo = new Map();
  let blobCount = 0;

  const { dom, document, videos } = await page({
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress: {}, prefs: { autoPlayNext: true } },
    captionResult: () => ({ ok: true, cues }),
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        return {
          ok: true, courseTitle: "数据库系统", currentLiveId: "101",
          media: [
            { key: mediaKey(mediaUrl("CloudIPC-101-cam")), label: "画面 1", url: mediaUrl("CloudIPC-101-cam") },
            { key: mediaKey(mediaUrl("CloudIPC-101-ppt")), label: "画面 2", url: mediaUrl("CloudIPC-101-ppt") }
          ]
        };
      }
      if (message.type === "LOAD_LESSON") {
        return {
          ok: true, courseTitle: "数据库系统", lessonTitle: "第 2 讲", currentLiveId: "102",
          media: [
            { key: mediaKey(pptLesson2), label: "课件", role: "slide", url: pptLesson2 },
            { key: mediaKey(camLesson2), label: "教室", role: "classroom", url: camLesson2 }
          ]
        };
      }
    },
    prepareMedia(win) {
      const trackMap = new WeakMap();
      Object.defineProperty(win.HTMLTrackElement.prototype, "track", {
        get() {
          if (!trackMap.has(this)) {
            trackMap.set(this, Object.assign(new win.EventTarget(), { cues, activeCues: [], mode: "disabled" }));
          }
          return trackMap.get(this);
        }
      });
      win.URL.createObjectURL = () => "blob:switch-captions/" + ++blobCount;
      win.URL.revokeObjectURL = () => {};
      win.VTTCue = class { constructor(startTime, endTime, text) { Object.assign(this, { startTime, endTime, text }); } };
      win.HTMLMediaElement.prototype.addTextTrack = function() {
        const copy = { cues: [], mode: "disabled", addCue(c) { this.cues.push(c); }, removeCue(c) { this.cues.splice(this.cues.indexOf(c), 1); } };
        copiesByVideo.set(this, copy);
        return copy;
      };
    }
  });
  t.after(() => close(dom));

  const { Event } = dom.window;
  const loadTracks = () => {
    videos.forEach((video) => {
      const tracks = video.querySelectorAll("track");
      if (tracks.length) tracks[tracks.length - 1].dispatchEvent(new Event("load"));
    });
  };
  loadTracks();

  // Switch to lesson 102 via playlist: [课件 (index 0), 教室 (index 1)] with recordingOffset = -10.
  document.querySelector("#next-lesson").click();
  await flush();
  loadTracks();

  assert.equal(document.querySelector("#offset").value, "-10");
  // Audio defaults to classroom (index 1) on switched [课件, 教室] lessons so voice, leader and captions share the same clock.
  assert.deepEqual(videos.map((v) => v.muted), [true, false]);
  assert.equal(document.querySelector('input[name="audio"][value="1"]').checked, true);
  // Classroom (index 1) owns the unshifted native track; Slide (index 0) gets +10s shifted copy ([20, 35]).
  assert.equal(videos[1].querySelector("track").track.mode, "showing");
  assert.equal(videos[0].querySelector("track").track.mode, "hidden");
  assert.equal(copiesByVideo.get(videos[0]).mode, "showing");
  assert.deepEqual(copiesByVideo.get(videos[0]).cues.map((c) => c.startTime), [20, 35]);

  // Clicking cue at 10s in transcript seeks classroom to 10s and slide to 20s (same wall-clock moment).
  document.querySelector("#toggle-review").click();
  const entries = [...document.querySelectorAll("#cue-list button")];
  assert.equal(entries.length, 2);
  entries[0].click();
  assert.deepEqual(videos.map((v) => v.currentTime), [20, 10]);
});

test("pointer clicks on controls return focus to player while preserving keyboard navigation and text input editing", async (t) => {
  const cues = [
    { startTime: 10, endTime: 15, text: "索引结构" },
    { startTime: 25, endTime: 30, text: "B+树查找" }
  ];
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "102", index: 2, title: "第 2 讲", shortDate: "09-09", timeRange: "08:30–10:05", available: true }
  ];
  const { dom, document, videos } = await page({
    labels: ["教室", "课件"],
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress: {}, prefs: { autoPlayNext: true } },
    captionResult: () => ({ ok: true, cues }),
    prepareMedia(win) {
      const states = new WeakMap();
      Object.defineProperty(win.HTMLMediaElement.prototype, "paused", { get() { return states.get(this) ?? true; } });
      win.HTMLMediaElement.prototype.play = function() { states.set(this, false); return Promise.resolve(); };
      win.HTMLMediaElement.prototype.pause = function() { states.set(this, true); };
      const trackMap = new WeakMap();
      Object.defineProperty(win.HTMLTrackElement.prototype, "track", {
        get() {
          if (!trackMap.has(this)) trackMap.set(this, Object.assign(new win.EventTarget(), { cues, activeCues: [], mode: "disabled" }));
          return trackMap.get(this);
        }
      });
      win.URL.createObjectURL = () => "blob:focus-captions";
      win.URL.revokeObjectURL = () => {};
      win.VTTCue = class { constructor(startTime, endTime, text) { Object.assign(this, { startTime, endTime, text }); } };
      win.HTMLMediaElement.prototype.addTextTrack = () => ({ cues: [], addCue(c) { this.cues.push(c); }, removeCue(c) { this.cues.splice(this.cues.indexOf(c), 1); } });
    }
  });
  t.after(() => close(dom));

  const { Event, MouseEvent, KeyboardEvent } = dom.window;
  const screens = document.querySelector(".screens");
  const pointerClick = (el) => {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 1 }));
    if (typeof el.focus === "function" && el.matches("button, summary, input, a")) el.focus();
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, detail: 1 }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  };
  const press = (code, key = code, target = document.activeElement || document.body) => {
    target.dispatchEvent(new KeyboardEvent("keydown", { code, key, bubbles: true, cancelable: true }));
  };

  videos.forEach((v) => v.querySelector("track")?.dispatchEvent(new Event("load")));

  // Clicking 课程目录 opens it but leaves focus on .screens so Space toggles playback instead of closing the panel.
  const playlistBtn = document.querySelector("#toggle-playlist");
  pointerClick(playlistBtn);
  assert.equal(document.querySelector("#playlist-panel").hidden, false);
  assert.equal(document.activeElement, screens);
  press("Space", " ");
  await flush();
  assert.equal(document.querySelector("#playlist-panel").hidden, false);
  assert.equal(document.querySelector("#play").textContent, "暂停");

  // Clicking close button closes playlist and keeps focus on .screens (not back on #toggle-playlist).
  pointerClick(document.querySelector("#close-playlist"));
  assert.equal(document.querySelector("#playlist-panel").hidden, true);
  assert.equal(document.activeElement, screens);

  // Clicking swap, captions, audio radio, auto-next checkbox and timeline all keep focus on .screens.
  pointerClick(document.querySelector("#swap-views"));
  assert.equal(document.activeElement, screens);
  pointerClick(document.querySelector("#toggle-captions"));
  assert.equal(document.activeElement, screens);
  const audio1 = document.querySelector('input[name="audio"][value="1"]');
  audio1.checked = true;
  pointerClick(audio1);
  audio1.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(document.activeElement, screens);
  // ArrowDown still adjusts volume after clicking radio/buttons.
  press("ArrowDown", "ArrowDown");
  assert.equal(videos[1].volume, 0.9);
  const autoNext = document.querySelector("#auto-next");
  pointerClick(autoNext);
  autoNext.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(document.activeElement, screens);
  const timeline = document.querySelector("#timeline");
  timeline.value = "20";
  pointerClick(timeline);
  timeline.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(document.activeElement, screens);

  // Clicking speed trigger and choosing a preset keeps focus on .screens.
  const speedTrigger = document.querySelector("#speed-control .speed-trigger");
  pointerClick(speedTrigger);
  assert.equal(document.querySelector("#speed-control .speed-popover").hidden, false);
  assert.equal(document.activeElement, screens);
  pointerClick(document.querySelector('#speed-control .speed-preset[data-rate="1.5"]'));
  assert.equal(document.querySelector("#speed-control .speed-popover").hidden, true);
  assert.equal(document.activeElement, screens);
  assert.deepEqual(videos.map((v) => v.playbackRate), [1.5, 1.5]);

  // Custom speed input accepts focus on click and returns focus to .screens on Enter / Escape.
  pointerClick(speedTrigger);
  const speedInput = document.querySelector("#speed-control input");
  pointerClick(speedInput);
  assert.equal(document.activeElement, speedInput);
  speedInput.value = "1.75";
  press("Enter", "Enter", speedInput);
  assert.equal(document.querySelector("#speed-control .speed-popover").hidden, true);
  assert.equal(document.activeElement, screens);
  assert.deepEqual(videos.map((v) => v.playbackRate), [1.75, 1.75]);

  pointerClick(speedTrigger);
  pointerClick(speedInput);
  speedInput.value = "3";
  press("Escape", "Escape", speedInput);
  assert.equal(document.querySelector("#speed-control .speed-popover").hidden, true);
  assert.equal(document.activeElement, screens);
  assert.deepEqual(videos.map((v) => v.playbackRate), [1.75, 1.75]);

  // Custom dropdown (source select) returns focus to .screens on pointer open, choose and Escape.
  const source0Ui = document.querySelector("#source-0").closest(".ui-select");
  const sourceTrigger = source0Ui.querySelector(".ui-select-trigger");
  pointerClick(sourceTrigger);
  assert.equal(source0Ui.querySelector(".ui-select-menu").hidden, false);
  assert.equal(document.activeElement, screens);
  press("Escape", "Escape", document.body);
  assert.equal(source0Ui.querySelector(".ui-select-menu").hidden, true);
  assert.equal(document.activeElement, screens);
  pointerClick(sourceTrigger);
  pointerClick(source0Ui.querySelector(".ui-select-option"));
  assert.equal(source0Ui.querySelector(".ui-select-menu").hidden, true);
  assert.equal(document.activeElement, screens);

  // Offset input keeps focus on click, applies & returns to .screens on Enter, reverts & returns on Escape.
  const offsetInput = document.querySelector("#offset");
  pointerClick(offsetInput);
  assert.equal(document.activeElement, offsetInput);
  offsetInput.value = "3";
  press("Enter", "Enter", offsetInput);
  assert.equal(document.activeElement, screens);
  assert.equal(offsetInput.value, "3");
  pointerClick(offsetInput);
  offsetInput.value = "9";
  press("Escape", "Escape", offsetInput);
  assert.equal(document.activeElement, screens);
  assert.equal(offsetInput.value, "3");

  // Review panel & cue search: pointer open stays on .screens, search input keeps focus, Escape preserves query and returns to .screens, clicking a cue also returns to .screens.
  pointerClick(document.querySelector("#toggle-review"));
  assert.equal(document.querySelector("#review").hidden, false);
  assert.equal(document.activeElement, screens);
  const search = document.querySelector("#cue-search");
  pointerClick(search);
  assert.equal(document.activeElement, search);
  search.value = "索引";
  search.dispatchEvent(new Event("input"));
  press("Escape", "Escape", search);
  assert.equal(document.activeElement, screens);
  assert.equal(search.value, "索引");

  pointerClick(search);
  assert.equal(document.activeElement, search);
  pointerClick(document.querySelector("#cue-list button"));
  assert.equal(document.activeElement, screens);

  // Keyboard activation preserves accessibility focus movement for side panels.
  press("Tab", "Tab", document.body);
  playlistBtn.focus();
  playlistBtn.click();
  assert.equal(document.querySelector("#playlist-panel").hidden, false);
  assert.equal(document.activeElement, document.querySelector('#playlist-panel .ui-segmented-btn[aria-checked="true"]'));
  document.querySelector("#close-playlist").click();
  assert.equal(document.activeElement, playlistBtn);
});

test("extended shortcuts control fullscreen, mute memory, captions, view swap, playlist and preset speed stepping", async (t) => {
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "102", index: 2, title: "第 2 讲", shortDate: "09-09", timeRange: "08:30–10:05", available: true }
  ];
  const createdPlayers = [];
  const { dom, document, videos } = await page({
    labels: ["教室", "课件"],
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress: {}, prefs: { autoPlayNext: true } },
    prepareMedia(win) {
      const origCreate = win.createLecturePlayer;
      win.createLecturePlayer = (...args) => {
        const stub = origCreate(...args);
        createdPlayers.push(stub);
        return stub;
      };
    }
  });
  t.after(() => close(dom));

  const { KeyboardEvent, Event } = dom.window;
  const screens = document.querySelector(".screens");
  screens.focus();
  const press = (code, init = {}, target = document.activeElement || document.body) => {
    target.dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true, cancelable: true, ...init }));
  };

  // F toggles fullscreen on current primary screen (index 1 = 课件 initially) and exits cleanly.
  assert.equal(screens.dataset.primary, "1");
  press("KeyF");
  assert.equal(createdPlayers[1].fullscreen, true);
  assert.equal(createdPlayers[0].fullscreen, false);
  press("KeyF");
  assert.equal(createdPlayers[1].fullscreen, false);

  // S swaps primary and secondary views; F then fullscreens the new primary (index 0).
  press("KeyS");
  assert.equal(screens.dataset.primary, "0");
  press("KeyF");
  assert.equal(createdPlayers[0].fullscreen, true);
  press("KeyF");
  assert.equal(createdPlayers[0].fullscreen, false);

  // M mutes and remembers the previously active audio channel (switch to channel 1 first).
  const audio1 = document.querySelector('input[name="audio"][value="1"]');
  audio1.checked = true;
  audio1.dispatchEvent(new Event("change", { bubbles: true }));
  assert.deepEqual(videos.map((v) => v.muted), [true, false]);
  press("KeyM");
  assert.deepEqual(videos.map((v) => v.muted), [true, true]);
  assert.equal(document.querySelector('input[name="audio"][value="-1"]').checked, true);
  press("KeyM");
  assert.deepEqual(videos.map((v) => v.muted), [true, false]);
  assert.equal(audio1.checked, true);

  // C toggles dual captions.
  assert.equal(document.querySelector("#toggle-captions").getAttribute("aria-pressed"), "true");
  press("KeyC");
  assert.equal(document.querySelector("#toggle-captions").getAttribute("aria-pressed"), "false");
  press("KeyC");
  assert.equal(document.querySelector("#toggle-captions").getAttribute("aria-pressed"), "true");

  // L toggles playlist panel without stealing focus away from .screens.
  assert.equal(document.querySelector("#playlist-panel").hidden, true);
  press("KeyL");
  assert.equal(document.querySelector("#playlist-panel").hidden, false);
  assert.equal(document.activeElement, screens);
  press("KeyL");
  assert.equal(document.querySelector("#playlist-panel").hidden, true);
  assert.equal(document.activeElement, screens);

  // [ / ] and Shift+, (<) / Shift+. (>) step along PRESET_RATES, and \ resets to 1×.
  press("BracketRight");
  assert.deepEqual(videos.map((v) => v.playbackRate), [1.25, 1.25]);
  press("Period", { shiftKey: true });
  assert.deepEqual(videos.map((v) => v.playbackRate), [1.5, 1.5]);
  // Plain '.' without Shift does not change speed.
  press("Period");
  assert.deepEqual(videos.map((v) => v.playbackRate), [1.5, 1.5]);
  // Custom speed (1.37×) steps cleanly to adjacent presets (1.5× up, 1.25× down).
  const speedInput = document.querySelector("#speed-control input");
  speedInput.value = "1.37";
  speedInput.dispatchEvent(new Event("change"));
  assert.deepEqual(videos.map((v) => v.playbackRate), [1.37, 1.37]);
  press("BracketLeft");
  assert.deepEqual(videos.map((v) => v.playbackRate), [1.25, 1.25]);
  press("Comma", { shiftKey: true });
  assert.deepEqual(videos.map((v) => v.playbackRate), [1, 1]);
  press("BracketRight");
  press("BracketRight");
  assert.deepEqual(videos.map((v) => v.playbackRate), [1.5, 1.5]);
  press("Backslash");
  assert.deepEqual(videos.map((v) => v.playbackRate), [1, 1]);

  // Typing inside editable inputs does not trigger any of the new shortcuts.
  const search = document.querySelector("#cue-search");
  press("KeyF", {}, search);
  press("KeyM", {}, search);
  press("KeyS", {}, search);
  press("KeyL", {}, search);
  press("BracketRight", {}, search);
  assert.equal(createdPlayers[0].fullscreen, false);
  assert.deepEqual(videos.map((v) => v.muted), [true, false]);
  assert.equal(screens.dataset.primary, "0");
  assert.equal(document.querySelector("#playlist-panel").hidden, true);
  assert.deepEqual(videos.map((v) => v.playbackRate), [1, 1]);
});

test("lesson switch recovers from concurrent dual-stream media errors before metadata and preserves autoplay and resume point", async (t) => {
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "102", index: 2, title: "第 2 讲", shortDate: "09-09", timeRange: "08:30–10:05", available: true },
    { liveId: "103", index: 3, title: "第 3 讲", shortDate: "09-11", timeRange: "08:30–10:05", available: true }
  ];
  const progress = {
    "102": { liveId: "102", courseKey: "code:CS101", time: 35, duration: 120, ratio: 35 / 120, status: "watching", manual: false }
  };
  let videoStates;
  let refreshCalls = 0;
  let resolveRefresh;
  const { dom, document, videos } = await page({
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress, prefs: { autoPlayNext: true } },
    onMessage(message) {
      if (message.type === "GET_PLAYER" && !message.refresh) {
        return {
          ok: true, courseTitle: "数据库系统", currentLiveId: "101",
          media: [
            { key: mediaKey(mediaUrl("CloudIPC-101-a", 1700000100)), label: "课件", url: mediaUrl("CloudIPC-101-a", 1700000100) },
            { key: mediaKey(mediaUrl("CloudIPC-101-b", 1700000100)), label: "教室", url: mediaUrl("CloudIPC-101-b", 1700000100) }
          ]
        };
      }
      if (message.type === "LOAD_LESSON") {
        return {
          ok: true, courseTitle: "数据库系统", lessonTitle: `第 ${message.liveId === "102" ? 2 : 3} 讲`, currentLiveId: message.liveId,
          media: [
            { key: mediaKey(mediaUrl(`CloudIPC-${message.liveId}-a`, 1700000200)), label: "课件", url: mediaUrl(`CloudIPC-${message.liveId}-a`, 1700000200) },
            { key: mediaKey(mediaUrl(`CloudIPC-${message.liveId}-b`, 1700000200)), label: "教室", url: mediaUrl(`CloudIPC-${message.liveId}-b`, 1700000200) }
          ]
        };
      }
      if (message.type === "GET_PLAYER" && message.refresh) {
        refreshCalls += 1;
        return new Promise((resolve) => { resolveRefresh = resolve; });
      }
    },
    prepareMedia(win) {
      videoStates = new WeakMap();
      const stateOf = (el) => {
        if (!videoStates.has(el)) videoStates.set(el, { duration: NaN, readyState: 0, paused: true });
        return videoStates.get(el);
      };
      win.HTMLMediaElement.prototype.load = function() {
        const st = stateOf(this);
        st.duration = NaN;
        st.readyState = 0;
        st.paused = true;
        this.currentTime = 0;
      };
      win.HTMLMediaElement.prototype.play = function() { stateOf(this).paused = false; return Promise.resolve(); };
      win.HTMLMediaElement.prototype.pause = function() { stateOf(this).paused = true; };
      for (const video of win.document.querySelectorAll("video")) {
        Object.defineProperty(video, "duration", { configurable: true, get() { return stateOf(this).duration; } });
        Object.defineProperty(video, "readyState", { configurable: true, get() { return stateOf(this).readyState; } });
        Object.defineProperty(video, "paused", { configurable: true, get() { return stateOf(this).paused; } });
      }
    }
  });
  t.after(() => close(dom));

  const readyAll = () => {
    for (const video of videos) {
      const st = videoStates.get(video);
      st.duration = 120;
      st.readyState = 4;
      video.dispatchEvent(new dom.window.Event("loadedmetadata"));
    }
  };
  readyAll();
  await flush();

  // Switch to lesson 102 (autoplay: true, resumeAt: 35). Before metadata arrives, BOTH videos fire error.
  document.querySelector("#next-lesson").click();
  await flush();
  videos[0].dispatchEvent(new dom.window.Event("error"));
  videos[1].dispatchEvent(new dom.window.Event("error"));
  await flush();

  // Only one refresh is triggered, and the 2nd video's concurrent error does NOT overwrite the recovery message.
  assert.equal(refreshCalls, 1);
  assert.match(document.querySelector("#message-text").textContent, /正在自动续签/);

  resolveRefresh({
    ok: true, courseTitle: "数据库系统", currentLiveId: "102",
    media: [
      { key: mediaKey(mediaUrl("CloudIPC-102-a", 1700000900)), label: "课件", url: mediaUrl("CloudIPC-102-a", 1700000900) },
      { key: mediaKey(mediaUrl("CloudIPC-102-b", 1700000900)), label: "教室", url: mediaUrl("CloudIPC-102-b", 1700000900) }
    ]
  });
  await flush();
  readyAll();
  await flush();

  // Playback resumes automatically at the saved 35s position.
  assert.deepEqual(videos.map((v) => v.currentTime), [35, 35]);
  assert.ok(videos.every((v) => !v.paused));
});

test("persistent single-camera failure retries twice, pauses without silent degradation and offers retry/next actions", async (t) => {
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "102", index: 2, title: "第 2 讲（坏源）", shortDate: "09-09", timeRange: "08:30–10:05", available: true },
    { liveId: "103", index: 3, title: "第 3 讲（正常）", shortDate: "09-11", timeRange: "08:30–10:05", available: true }
  ];
  let autoRefreshCalls = 0;
  const loadedLessons = [];
  const { dom, document, videos } = await page({
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress: {}, prefs: { autoPlayNext: true } },
    onMessage(message) {
      if (message.type === "GET_PLAYER" && !message.refresh) {
        return {
          ok: true, courseTitle: "数据库系统", currentLiveId: "101",
          media: [
            { key: mediaKey(mediaUrl("CloudIPC-101-a", 1700000100)), label: "课件", url: mediaUrl("CloudIPC-101-a", 1700000100) },
            { key: mediaKey(mediaUrl("CloudIPC-101-b", 1700000100)), label: "教室", url: mediaUrl("CloudIPC-101-b", 1700000100) }
          ]
        };
      }
      if (message.type === "LOAD_LESSON") {
        loadedLessons.push(message.liveId);
        return {
          ok: true, courseTitle: "数据库系统", lessonTitle: `第 ${message.liveId} 讲`, currentLiveId: message.liveId,
          media: [
            { key: mediaKey(mediaUrl(`CloudIPC-${message.liveId}-a`, 1700000200)), label: "课件", url: mediaUrl(`CloudIPC-${message.liveId}-a`, 1700000200) },
            { key: mediaKey(mediaUrl(`CloudIPC-${message.liveId}-b`, 1700000200)), label: "教室", url: mediaUrl(`CloudIPC-${message.liveId}-b`, 1700000200) }
          ]
        };
      }
      if (message.type === "GET_PLAYER" && message.refresh) {
        if (message.auto) autoRefreshCalls += 1;
        return {
          ok: true, courseTitle: "数据库系统", currentLiveId: "102",
          media: [
            { key: mediaKey(mediaUrl("CloudIPC-102-a", 1700000300 + autoRefreshCalls)), label: "课件", url: mediaUrl("CloudIPC-102-a", 1700000300 + autoRefreshCalls) },
            { key: mediaKey(mediaUrl("CloudIPC-102-b", 1700000300 + autoRefreshCalls)), label: "教室", url: mediaUrl("CloudIPC-102-b", 1700000300 + autoRefreshCalls) }
          ]
        };
      }
    },
    prepareMedia(win) {
      const states = new WeakMap();
      Object.defineProperty(win.HTMLMediaElement.prototype, "paused", { configurable: true, get() { return states.get(this) ?? true; } });
      win.HTMLMediaElement.prototype.play = function() { states.set(this, false); return Promise.resolve(); };
      win.HTMLMediaElement.prototype.pause = function() { states.set(this, true); };
      // Shorten the 2nd-attempt backoff timer so the test exercises the real setTimeout path quickly.
      const origDecide = win.decideMediaRecovery;
      win.decideMediaRecovery = (opts) => origDecide({ ...opts, retryDelayMs: 25 });
    }
  });
  t.after(() => close(dom));

  // Switch to lesson 102 and fail video 1 persistently across both recovery attempts.
  document.querySelector("#next-lesson").click();
  await flush();
  // Attempt 1 (immediate)
  videos[1].dispatchEvent(new dom.window.Event("error"));
  await flush();
  assert.equal(autoRefreshCalls, 1);

  // Error again after attempt 1 -> schedules delayed attempt 2 (25ms); concurrent error during wait is ignored.
  videos[1].dispatchEvent(new dom.window.Event("error"));
  videos[0].dispatchEvent(new dom.window.Event("error"));
  assert.match(document.querySelector("#message-text").textContent, /稍后自动重试/);
  await new Promise((done) => setTimeout(done, 45));
  assert.equal(autoRefreshCalls, 2);

  // Error again after attempt 2 -> stops retrying, keeps dual mode paused, and renders Retry + Next buttons.
  videos[1].dispatchEvent(new dom.window.Event("error"));
  await flush();
  assert.equal(autoRefreshCalls, 2);
  assert.equal(document.querySelector(".screens").dataset.mode, "dual");
  assert.ok(videos.every((v) => v.paused));
  assert.match(document.querySelector("#message-text").textContent, /画面 2 加载失败/);
  const retryBtn = document.querySelector("#message .message-retry");
  const nextBtn = document.querySelector("#message .message-next");
  assert.ok(retryBtn && nextBtn);

  // Clicking "跳到下一节" smoothly switches to lesson 103 and plays.
  nextBtn.click();
  await flush();
  assert.deepEqual(loadedLessons, ["102", "103"]);
  assert.match(videos[0].src, /CloudIPC-103-a/);
  assert.ok(videos.every((v) => !v.paused));
});

test("LOAD_LESSON failure offers retry for the failed lesson and skips past it on 跳到下一节 without cross-writing progress", async (t) => {
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "102", index: 2, title: "第 2 讲（生成中）", shortDate: "09-09", timeRange: "08:30–10:05", available: true },
    { liveId: "103", index: 3, title: "第 3 讲", shortDate: "09-11", timeRange: "08:30–10:05", available: true }
  ];
  const requestedLessons = [];
  let resolveSlowSave;
  const savedTargets = [];
  const { dom, document, videos } = await page({
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress: {}, prefs: { autoPlayNext: true } },
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        return {
          ok: true, courseTitle: "数据库系统", currentLiveId: "101",
          media: [
            { key: mediaKey(mediaUrl("CloudIPC-101-a")), label: "课件", url: mediaUrl("CloudIPC-101-a") },
            { key: mediaKey(mediaUrl("CloudIPC-101-b")), label: "教室", url: mediaUrl("CloudIPC-101-b") }
          ]
        };
      }
      if (message.type === "SAVE_PROGRESS") {
        savedTargets.push(message.liveId);
        if (message.liveId === "101" && !resolveSlowSave) {
          return new Promise((resolve) => {
            resolveSlowSave = () => resolve({ ok: true, record: { liveId: "101", time: 50, duration: 120, ratio: 50 / 120, status: "watching" } });
          });
        }
        return { ok: true, record: { liveId: message.liveId, time: message.time, duration: message.duration, ratio: 0.2, status: "watching" } };
      }
      if (message.type === "LOAD_LESSON") {
        requestedLessons.push(message.liveId);
        if (message.liveId === "102") {
          return { ok: false, reason: "generating", error: "该课次的视频回看仍在生成中，暂时无法播放。" };
        }
        return {
          ok: true, courseTitle: "数据库系统", lessonTitle: "第 3 讲", currentLiveId: "103",
          media: [
            { key: mediaKey(mediaUrl("CloudIPC-103-a")), label: "课件", url: mediaUrl("CloudIPC-103-a") },
            { key: mediaKey(mediaUrl("CloudIPC-103-b")), label: "教室", url: mediaUrl("CloudIPC-103-b") }
          ]
        };
      }
    },
    prepareMedia(win) {
      const states = new WeakMap();
      Object.defineProperty(win.HTMLMediaElement.prototype, "paused", { configurable: true, get() { return states.get(this) ?? true; } });
      win.HTMLMediaElement.prototype.play = function() { states.set(this, false); return Promise.resolve(); };
      win.HTMLMediaElement.prototype.pause = function() { states.set(this, true); };
    }
  });
  t.after(() => close(dom));

  // Trigger a save on 101 that resolves slowly, then switch to 102 (which fails with generating).
  videos[0].currentTime = 50;
  videos[1].currentTime = 50;
  document.querySelector("#next-lesson").click();
  resolveSlowSave?.();
  await flush();

  assert.deepEqual(requestedLessons, ["102"]);
  assert.match(document.querySelector("#message-text").textContent, /视频回看仍在生成中/);
  assert.ok(document.querySelector("#message .message-retry"));
  assert.ok(document.querySelector("#message .message-next"));

  // Clicking retry retries lesson 102.
  document.querySelector("#message .message-retry").click();
  await flush();
  assert.deepEqual(requestedLessons, ["102", "102"]);

  // Clicking "跳到下一节" skips past failed lesson 102 directly to lesson 103.
  document.querySelector("#message .message-next").click();
  await flush();
  assert.deepEqual(requestedLessons, ["102", "102", "103"]);
  assert.match(videos[0].src, /CloudIPC-103-a/);

  // Lesson 101's progress badge was saved under 101, not leaked onto lesson 103.
  const item101 = document.querySelector('#playlist-list .playlist-item[data-live-id="101"]');
  const item103 = document.querySelector('#playlist-list .playlist-item[data-live-id="103"]');
  assert.equal(item101.dataset.status, "watching");
  assert.equal(item103.dataset.status, "unwatched");
});

test("reusing Artplayer-style url setter forces synchronous load reset, NotSupportedError auto-recovers, negative-offset resume works, and duplicate/stale refresh races are prevented", async (t) => {
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "102", index: 2, title: "第 2 讲", shortDate: "09-09", timeRange: "08:30–10:05", available: true }
  ];
  const progress = {
    "101": { liveId: "101", courseKey: "code:CS101", time: 40, duration: 120, ratio: 40 / 120, status: "watching", manual: false }
  };
  const url101A = mediaUrl("CloudIPC-101-a", 1700000100);
  const url101B = mediaUrl("CloudIPC-101-b", 1700000100).replace("1789109401000", "1789109411000"); // offset = -10
  let refreshCalls = 0;
  let loadCalls = 0;
  let resolveSlowManualRefresh = null;
  let failPlayOnce = true;

  const { dom, document, videos } = await page({
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress, prefs: { autoPlayNext: true } },
    onMessage(message) {
      if (message.type === "GET_PLAYER" && !message.refresh) {
        return {
          ok: true, courseTitle: "数据库系统", currentLiveId: "101",
          media: [
            { key: mediaKey(url101A), label: "课件", url: url101A },
            { key: mediaKey(url101B), label: "教室", url: url101B }
          ]
        };
      }
      if (message.type === "GET_PLAYER" && message.refresh && message.auto) {
        refreshCalls += 1;
        // Shift camera order and replace key A with C while B moves to index 0 to test duplicate-selection guard!
        const urlB = mediaUrl("CloudIPC-101-b", 1700009999).replace("1789109401000", "1789109411000");
        const urlC = mediaUrl("CloudIPC-101-c", 1700009999);
        return {
          ok: true, courseTitle: "数据库系统", currentLiveId: "101",
          media: [
            { key: mediaKey(urlB), label: "教室", url: urlB },
            { key: mediaKey(urlC), label: "课件", url: urlC }
          ]
        };
      }
      if (message.type === "GET_PLAYER" && message.refresh && !message.auto) {
        return new Promise((resolve) => {
          resolveSlowManualRefresh = () => resolve({
            ok: true, courseTitle: "数据库系统", currentLiveId: "101",
            media: [
              { key: mediaKey(url101A), label: "课件", url: url101A },
              { key: mediaKey(url101B), label: "教室", url: url101B }
            ]
          });
        });
      }
      if (message.type === "LOAD_LESSON") {
        return {
          ok: true, courseTitle: "数据库系统", lessonTitle: "第 2 讲", currentLiveId: message.liveId,
          media: [
            { key: mediaKey(mediaUrl("CloudIPC-102-a", 1700008000)), label: "课件", url: mediaUrl("CloudIPC-102-a", 1700008000) },
            { key: mediaKey(mediaUrl("CloudIPC-102-b", 1700008000)), label: "教室", url: mediaUrl("CloudIPC-102-b", 1700008000) }
          ]
        };
      }
    },
    prepareMedia(win) {
      const states = new WeakMap();
      const stateOf = (el) => {
        if (!states.has(el)) states.set(el, { duration: 120, readyState: 4, paused: true });
        return states.get(el);
      };
      // Emulate real Artplayer: setting player.url ONLY sets video.src WITHOUT calling video.load().
      win.createLecturePlayer = (video, url) => {
        video.src = url;
        return {
          fullscreen: false,
          set url(value) { video.src = value; },
          reset() { video.removeAttribute("src"); video.load(); },
          destroy() { this.reset(); }
        };
      };
      win.HTMLMediaElement.prototype.load = function() {
        loadCalls += 1;
        const st = stateOf(this);
        st.duration = NaN;
        st.readyState = 0;
        st.paused = true;
        this.currentTime = 0;
        queueMicrotask(() => {
          st.duration = 120;
          st.readyState = 4;
          this.dispatchEvent(new win.Event("loadedmetadata"));
        });
      };
      win.HTMLMediaElement.prototype.play = function() {
        if (failPlayOnce) {
          failPlayOnce = false;
          return Promise.reject(Object.assign(new Error("no supported source"), { name: "NotSupportedError" }));
        }
        stateOf(this).paused = false;
        return Promise.resolve();
      };
      win.HTMLMediaElement.prototype.pause = function() { stateOf(this).paused = true; };
      for (const video of win.document.querySelectorAll("video")) {
        Object.defineProperty(video, "duration", { configurable: true, get() { return stateOf(video).duration; } });
        Object.defineProperty(video, "readyState", { configurable: true, get() { return stateOf(video).readyState; } });
        Object.defineProperty(video, "paused", { configurable: true, get() { return stateOf(video).paused; } });
      }
    }
  });
  t.after(() => close(dom));

  // Initial resume works even when offset = -10 (range.start = 10 >= 2): seeks to 10 + 40 = 50 (video0=50, video1=40).
  assert.equal(document.querySelector("#offset").value, "-10");
  assert.deepEqual(videos.map((v) => v.currentTime), [50, 40]);

  // Clicking Play hits NotSupportedError -> triggers auto-refresh, forces video.load(), avoids duplicate dropdown selection, and resumes!
  const loadsBefore = loadCalls;
  document.querySelector("#play").click();
  await flush();
  assert.equal(refreshCalls, 1, "NotSupportedError from play() must trigger auto-refresh");
  assert.ok(loadCalls >= loadsBefore + 2, "setVideoSource must synchronously call video.load() when reusing Artplayer");
  assert.notEqual(document.querySelector("#source-0").value, document.querySelector("#source-1").value, "shifted camera keys must never duplicate selection");
  assert.ok(videos.every((v) => !v.paused));

  // Empty offset input reverts to current offset instead of applying 0.
  const offsetInput = document.querySelector("#offset");
  offsetInput.value = "";
  offsetInput.dispatchEvent(new dom.window.Event("change"));
  assert.equal(offsetInput.value, "-10");

  // Slow manual refresh superseded by switching to lesson 102 must NOT clobber lesson 102.
  document.querySelector("#refresh").click();
  document.querySelector("#next-lesson").click();
  await flush();
  resolveSlowManualRefresh?.();
  await flush();
  assert.match(videos[0].src, /CloudIPC-102-a/, "late manual refresh must not overwrite newer lesson switch");
});

test("Fix #3: #refresh during in-flight persistProgress/LOAD_LESSON stays disabled, does not clobber switch, and resets lastProgressSavedAt", async (t) => {
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "102", index: 2, title: "第 2 讲", shortDate: "09-09", timeRange: "08:30–10:05", available: true }
  ];
  let resolveSlowSave;
  let resolveLoadLesson;
  let refreshGetPlayerCalls = 0;
  const savedMessages = [];
  const { dom, document, videos } = await page({
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress: {}, prefs: { autoPlayNext: true } },
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        if (message.refresh) refreshGetPlayerCalls += 1;
        return {
          ok: true, courseTitle: "数据库系统", currentLiveId: "101",
          media: [
            { key: mediaKey(mediaUrl("CloudIPC-101-a", 1700000100)), label: "课件", url: mediaUrl("CloudIPC-101-a", 1700000100) },
            { key: mediaKey(mediaUrl("CloudIPC-101-b", 1700000100)), label: "教室", url: mediaUrl("CloudIPC-101-b", 1700000100) }
          ]
        };
      }
      if (message.type === "SAVE_PROGRESS") {
        savedMessages.push(message);
        if (message.liveId === "101" && !resolveSlowSave) {
          return new Promise((resolve) => {
            resolveSlowSave = () => resolve({ ok: true, record: { liveId: "101", time: message.time, duration: 120, ratio: message.time / 120, status: "watching" } });
          });
        }
        return { ok: true, record: { liveId: message.liveId, time: message.time, duration: 120, ratio: message.time / 120, status: "watching" } };
      }
      if (message.type === "LOAD_LESSON") {
        return new Promise((resolve) => {
          resolveLoadLesson = () => resolve({
            ok: true, courseTitle: "数据库系统", lessonTitle: "第 2 讲", currentLiveId: "102",
            media: [
              { key: mediaKey(mediaUrl("CloudIPC-102-a", 1700000200)), label: "课件", url: mediaUrl("CloudIPC-102-a", 1700000200) },
              { key: mediaKey(mediaUrl("CloudIPC-102-b", 1700000200)), label: "教室", url: mediaUrl("CloudIPC-102-b", 1700000200) }
            ]
          });
        });
      }
    },
    prepareMedia(win) {
      const states = new WeakMap();
      Object.defineProperty(win.HTMLMediaElement.prototype, "paused", { configurable: true, get() { return states.get(this) ?? true; } });
      win.HTMLMediaElement.prototype.play = function() { states.set(this, false); return Promise.resolve(); };
      win.HTMLMediaElement.prototype.pause = function() { states.set(this, true); };
    }
  });
  t.after(() => close(dom));

  const refreshBtn = document.querySelector("#refresh");
  // Save progress on lesson 101 first so lastProgressSavedAt is populated right before switching.
  document.querySelector("#play").click();
  await flush();
  document.querySelector("#timeline").value = "15";
  document.querySelector("#timeline").dispatchEvent(new dom.window.Event("change"));
  document.querySelector("#play").click();
  await flush();
  assert.ok(savedMessages.some((m) => m.liveId === "101" && m.time >= 15));
  savedMessages.length = 0;

  document.querySelector("#next-lesson").click();
  // During in-flight persistProgress, #refresh is disabled and clicking it is ignored.
  assert.equal(refreshBtn.disabled, true);
  refreshBtn.click();
  assert.equal(refreshGetPlayerCalls, 0);

  resolveSlowSave?.();
  await flush();
  // Still waiting for LOAD_LESSON -> #refresh remains disabled.
  assert.equal(refreshBtn.disabled, true);
  refreshBtn.click();
  assert.equal(refreshGetPlayerCalls, 0);

  resolveLoadLesson?.();
  await flush();
  assert.equal(refreshBtn.disabled, false);
  assert.match(videos[0].src, /CloudIPC-102-a/);

  // Because lastProgressSavedAt reset on lesson switch, lesson 102 saves immediately (<5s after lesson 101) when autoplay starts.
  assert.ok(savedMessages.some((m) => m.liveId === "102"));
});

test("Fix #4: SAVE_PROGRESS updates playlist row in place and preserves focused .lesson-select / .lesson-mark DOM nodes", async (t) => {
  const lessons = [
    { liveId: "101", index: 1, title: "第 1 讲", shortDate: "09-07", timeRange: "08:30–10:05", available: true },
    { liveId: "102", index: 2, title: "第 2 讲", shortDate: "09-09", timeRange: "08:30–10:05", available: true }
  ];
  const { dom, document } = await page({
    playlistResult: { ok: true, supported: true, courseKey: "code:CS101", courseTitle: "数据库系统", currentLiveId: "101", lessons, progress: {}, prefs: { autoPlayNext: true } },
    prepareMedia(win) {
      const states = new WeakMap();
      Object.defineProperty(win.HTMLMediaElement.prototype, "paused", { configurable: true, get() { return states.get(this) ?? true; } });
      win.HTMLMediaElement.prototype.play = function() { states.set(this, false); return Promise.resolve(); };
      win.HTMLMediaElement.prototype.pause = function() { states.set(this, true); };
    }
  });
  t.after(() => close(dom));

  document.querySelector("#toggle-playlist").click();
  const rowBefore = document.querySelector('#playlist-list .playlist-item[data-live-id="101"]');
  const markBtnBefore = rowBefore.querySelector(".lesson-mark");
  const selectBtnBefore = rowBefore.querySelector(".lesson-select");

  // Focus .lesson-mark, then play -> seek -> pause to trigger SAVE_PROGRESS.
  markBtnBefore.focus();
  assert.equal(document.activeElement, markBtnBefore);
  document.querySelector("#play").click();
  await flush();
  document.querySelector("#timeline").value = "30";
  document.querySelector("#timeline").dispatchEvent(new dom.window.Event("change"));
  document.querySelector("#play").click();
  await flush();

  assert.equal(document.querySelector('#playlist-list .playlist-item[data-live-id="101"]'), rowBefore);
  assert.equal(rowBefore.querySelector(".lesson-mark"), markBtnBefore);
  assert.equal(document.activeElement, markBtnBefore);
  assert.equal(rowBefore.dataset.status, "watching");

  // Focus .lesson-select, then play -> seek -> pause again to trigger SAVE_PROGRESS.
  selectBtnBefore.focus();
  assert.equal(document.activeElement, selectBtnBefore);
  document.querySelector("#play").click();
  await flush();
  document.querySelector("#timeline").value = "60";
  document.querySelector("#timeline").dispatchEvent(new dom.window.Event("change"));
  document.querySelector("#play").click();
  await flush();

  assert.equal(rowBefore.querySelector(".lesson-select"), selectBtnBefore);
  assert.equal(document.activeElement, selectBtnBefore);
  assert.match(rowBefore.querySelector(".lesson-state").textContent, /50%/);
});

test("Dark theater theme toggle persists xdzk:player-theme and single-stream transcript uses updated out-of-range tooltip", async (t) => {
  const cues = [
    { startTime: 10, endTime: 15, text: "有效范围字幕" },
    { startTime: 150, endTime: 160, text: "超出范围字幕" }
  ];
  const singleFixture = await page({
    labels: ["课件"],
    captionResult: () => ({ ok: true, cues }),
    onMessage(message) {
      if (message.type === "GET_PLAYER") {
        return {
          ok: true,
          courseTitle: "数据库系统",
          currentLiveId: "101",
          media: [{ key: mediaKey(mediaUrl("CloudIPC-single-a")), label: "课件", url: mediaUrl("CloudIPC-single-a") }]
        };
      }
    },
    prepareMedia(win) {
      const track = Object.assign(new win.EventTarget(), { cues, activeCues: [], mode: "disabled" });
      Object.defineProperty(win.HTMLTrackElement.prototype, "track", { get: () => track });
      win.URL.createObjectURL = () => "blob:single-captions";
      win.URL.revokeObjectURL = () => {};
      win.VTTCue = class { constructor(startTime, endTime, text) { Object.assign(this, { startTime, endTime, text }); } };
      win.HTMLMediaElement.prototype.addTextTrack = () => ({ cues: [], addCue(c) { this.cues.push(c); }, removeCue(c) { this.cues.splice(this.cues.indexOf(c), 1); } });
    }
  });
  t.after(() => close(singleFixture.dom));

  const doc = singleFixture.document;
  assert.equal(doc.documentElement.dataset.theme, "light");
  doc.querySelector("#toggle-theme").click();
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.equal(singleFixture.dom.window.localStorage.getItem("xdzk:player-theme"), "dark");
  assert.equal(doc.querySelector("#toggle-theme").getAttribute("aria-pressed"), "true");

  // Single-stream out-of-range cue tooltip uses "超出当前有效播放范围"
  doc.querySelector("#toggle-review").click();
  await flush();
  singleFixture.videos[0].querySelector("track").dispatchEvent(new singleFixture.dom.window.Event("load"));
  const cueButtons = [...doc.querySelectorAll("#cue-list button")];
  assert.equal(cueButtons.length, 2);
  assert.equal(cueButtons[0].disabled, false);
  assert.equal(cueButtons[0].title, "");
  assert.equal(cueButtons[1].disabled, true);
  assert.equal(cueButtons[1].title, "超出当前有效播放范围");

  // Fresh boot reads persisted "dark" theme from localStorage on load
  const darkBoot = await page({
    prepareMedia(win) {
      win.localStorage.setItem("xdzk:player-theme", "dark");
    }
  });
  t.after(() => close(darkBoot.dom));
  assert.equal(darkBoot.document.documentElement.dataset.theme, "dark");
  darkBoot.document.querySelector("#toggle-theme").click();
  assert.equal(darkBoot.document.documentElement.dataset.theme, "light");
  assert.equal(darkBoot.dom.window.localStorage.getItem("xdzk:player-theme"), "light");
});
