import test from "node:test";
import assert from "node:assert/strict";
import {
  extractLiveId,
  extractWorkDetailId,
  parseCourseLessons,
  parsePlaylistResponseText,
  parsePlayVideoHtml,
  parseSubtitleResponseText
} from "../extension/lib/course-playlist.js";
import {
  computeWatchStatus,
  createProgressStore,
  mergeWatchProgress,
  resumeTimeFor,
  toggleManualWatched
} from "../extension/lib/watch-progress.js";
import {
  AUTO_RECOVERY_RETRY_DELAY_MS,
  buildFailureActions,
  decideMediaRecovery
} from "../extension/lib/source-recovery.js";
import {
  buildAudioPref,
  channelRole,
  mediaRole,
  mergePlayerPrefs,
  normalizePlayerPrefs,
  resolveAudioPref,
  resolveOffsetPref
} from "../extension/lib/player-prefs.js";
import { createController } from "../extension/lib/controller.js";
import { createApi, mediaUrl, pageSender, popupSender, snapshot } from "./fixtures.mjs";

test("extracts liveIds and parses sorted course lessons with availability", () => {
  assert.equal(extractLiveId("http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=12771543"), "12771543");
  assert.equal(extractLiveId("https://example.com/?liveId=123"), "");

  const now = Date.parse("2026-09-15T12:00:00+08:00");
  const parsed = parseCourseLessons([
    {
      id: 202, courseCode: "CS101", courseName: "数据库系统", days: 2, jie: "1-2",
      startTime: { time: Date.parse("2026-09-16T08:30:00+08:00") },
      endTime: { time: Date.parse("2026-09-16T10:05:00+08:00") }
    },
    {
      id: 201, courseCode: "CS101", courseName: "数据库系统", days: 1, jie: "3-4",
      startTime: { time: Date.parse("2026-09-09T10:25:00+08:00") },
      endTime: { time: Date.parse("2026-09-09T12:00:00+08:00") }
    },
    { id: 201, courseCode: "CS101", courseName: "数据库系统" }
  ], now);

  assert.equal(parsed.courseKey, "code:CS101");
  assert.equal(parsed.courseTitle, "数据库系统");
  assert.equal(parsed.lessons.length, 2);
  assert.deepEqual(parsed.lessons.map((l) => [l.index, l.liveId, l.available]), [
    [1, "201", true],
    [2, "202", false]
  ]);
  assert.match(parsed.lessons[0].title, /第 1 周.*第 3-4 节/);
  assert.equal(parsed.lessons[0].shortDate, "09-09");
  assert.equal(parsed.lessons[0].timeRange, "10:25–12:00");
});

test("parses playVideo2Keda infostr into dual camera media and handles error pages", () => {
  const ppt = mediaUrl("CloudIPC-ppt", 1700000100);
  const teacher = mediaUrl("CloudIPC-teacher", 1700000100);
  const encoded = encodeURIComponent(JSON.stringify({ videoPath: { pptVideo: ppt, teacherTrack: teacher } }));
  const html = `<script>var infostr = "${encoded}";</script>`;
  const parsed = parsePlayVideoHtml(html, "12771543");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.media.length, 2);
  assert.deepEqual(parsed.media.map((m) => m.label), ["课件", "教室"]);
  assert.equal(parsed.media[0].liveId, "12771543");

  assert.equal(parsePlayVideoHtml("请先登录").reason, "login");
  assert.equal(parsePlayVideoHtml("视频回看生成中，需要1-3天处理完成").reason, "generating");
  assert.equal(extractWorkDetailId(`var workDetailId = '998877';`), "998877");
  assert.equal(parsePlaylistResponseText("请先登录").loginRequired, true);
  assert.deepEqual(parsePlaylistResponseText('[{"id":1}]'), { ok: true, items: [{ id: 1 }] });
  assert.deepEqual(parseSubtitleResponseText('{"vtt":"WEBVTT\\n\\n00:01.000 --> 00:02.000\\n内容"}'), { text: "WEBVTT\n\n00:01.000 --> 00:02.000\n内容" });
  assert.deepEqual(parseSubtitleResponseText("<html>请先登录</html>"), { failed: true });
});

test("watch progress transitions unwatched -> watching -> watched only on ended or manual toggle, and preserves legacy watched records", async () => {
  assert.equal(computeWatchStatus(null), "unwatched");
  const watching = mergeWatchProgress(null, { liveId: "101", courseKey: "code:CS101", time: 120, duration: 600, now: 1000 });
  assert.equal(watching.status, "watching");
  assert.equal(resumeTimeFor(watching, 600), 120);

  // Reaching 90%+ or 99% without ending stays "watching" and supports resume.
  const nearEnd = mergeWatchProgress(watching, { liveId: "101", courseKey: "code:CS101", time: 545, duration: 600, now: 2000 });
  assert.equal(nearEnd.status, "watching");
  assert.equal(resumeTimeFor(nearEnd, 600), 545);

  const veryNearEnd = mergeWatchProgress(nearEnd, { liveId: "101", courseKey: "code:CS101", time: 595, duration: 600, now: 2100 });
  assert.equal(veryNearEnd.status, "watching");
  assert.equal(resumeTimeFor(veryNearEnd, 600), 595);

  const lastSecond = mergeWatchProgress(veryNearEnd, { liveId: "101", courseKey: "code:CS101", time: 599, duration: 600, now: 2200 });
  assert.equal(lastSecond.status, "watching");
  assert.equal(resumeTimeFor(lastSecond, 600), 0);

  // Only actually reaching playback end marks the lesson as watched.
  const autoWatched = mergeWatchProgress(lastSecond, { liveId: "101", courseKey: "code:CS101", time: 600, duration: 600, ended: true, now: 2500 });
  assert.equal(autoWatched.status, "watched");
  assert.equal(autoWatched.ratio, 1);
  assert.equal(resumeTimeFor(autoWatched, 600), 0);

  // Legacy records already stored with status: "watched" stay watched.
  assert.equal(computeWatchStatus({ liveId: "old", status: "watched", ratio: 0.91, time: 546, duration: 600 }), "watched");

  // Re-watching from the start preserves watched status.
  const rewatching = mergeWatchProgress(autoWatched, { liveId: "101", courseKey: "code:CS101", time: 30, duration: 600, now: 3000 });
  assert.equal(rewatching.status, "watched");

  const manualUnwatched = toggleManualWatched(rewatching, { liveId: "101", courseKey: "code:CS101", now: 4000 });
  assert.equal(manualUnwatched.status, "unwatched");
  const manualWatched = toggleManualWatched(manualUnwatched, { liveId: "101", courseKey: "code:CS101", now: 5000 });
  assert.equal(manualWatched.status, "watched");

  const { api } = createApi();
  const store = createProgressStore(api.storage.local);
  await store.save({ liveId: "101", courseKey: "code:CS101", time: 60, duration: 600 });
  const toggled = await store.toggleWatched("101", "code:CS101");
  assert.equal(toggled.status, "watched");
  assert.equal((await store.getPrefs()).autoPlayNext, true);
  assert.equal((await store.setPrefs({ autoPlayNext: false })).autoPlayNext, false);
});

test("controller fetches course playlist, switches lessons seamlessly and loads subtitles for switched lessons", async () => {
  const { api, createdTabs } = createApi({
    url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100"
  });
  const pptNext = mediaUrl("CloudIPC-102-ppt", 1700000500);
  const camNext = mediaUrl("CloudIPC-102-cam", 1700000500);
  const encodedNext = encodeURIComponent(JSON.stringify({ videoPath: { pptVideo: pptNext, teacherTrack: camNext } }));

  // Simulate source tab executeScript for playlist, lesson switch, and subtitles.
  api.scripting.executeScript = async ({ func, args }) => {
    const name = func.name;
    if (name === "fetchCoursePlaylistInPage") {
      return [{
        result: {
          ok: true,
          items: [
            { id: 100, courseCode: "CS101", courseName: "数据库系统", days: 1, jie: "1-2", startTime: { time: 1700000000000 }, endTime: { time: 1700003600000 } },
            { id: 102, courseCode: "CS101", courseName: "数据库系统", days: 1, jie: "3-4", startTime: { time: 1700007200000 }, endTime: { time: 1700010800000 } }
          ]
        }
      }];
    }
    if (name === "fetchLessonPageInPage") {
      assert.equal(args[0], "102");
      return [{ result: { ok: true, html: `<script>var infostr = "${encodedNext}";</script>` } }];
    }
    if (name === "fetchLessonSubtitlesInPage") {
      assert.equal(args[0], "102");
      return [{ result: { text: "WEBVTT\n\n00:01.000 --> 00:03.000\n下一节课字幕" } }];
    }
    return [];
  };

  const controller = createController(api);
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: { ...snapshot, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" }
  }, { ...pageSender, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" });

  await controller.dispatch({ type: "OPEN_PLAYER", tabId: 1 }, popupSender);
  const playerId = new URL(createdTabs[0].url).searchParams.get("id");
  const playerSender = { id: "test-extension", url: createdTabs[0].url };

  const playlist = await controller.dispatch({ type: "GET_PLAYLIST", id: playerId }, playerSender);
  assert.equal(playlist.supported, true);
  assert.equal(playlist.lessons.length, 2);
  assert.equal(playlist.currentLiveId, "100");

  const switched = await controller.dispatch({ type: "LOAD_LESSON", id: playerId, liveId: "102" }, playerSender);
  assert.equal(switched.ok, true);
  assert.equal(switched.currentLiveId, "102");
  assert.deepEqual(switched.media.map((m) => m.label), ["课件", "教室"]);

  // Both cameras requesting switched-lesson subtitles concurrently share one platform fetch.
  let subtitleFetches = 0;
  const origExec = api.scripting.executeScript;
  api.scripting.executeScript = async (options) => {
    if (options.func.name === "fetchLessonSubtitlesInPage") {
      subtitleFetches++;
      await new Promise((done) => setTimeout(done, 5));
    }
    return origExec(options);
  };
  const [sub0, sub1] = await Promise.all([
    controller.dispatch({ type: "GET_SUBTITLES", id: playerId, key: switched.media[0].key }, playerSender),
    controller.dispatch({ type: "GET_SUBTITLES", id: playerId, key: switched.media[1].key }, playerSender)
  ]);
  assert.equal(sub0.ok, true);
  assert.equal(sub1.ok, true);
  assert.equal(sub0.text, sub1.text);
  assert.match(sub0.text, /下一节课字幕/);
  assert.equal(subtitleFetches, 1);

  const partialSaved = await controller.dispatch({
    type: "SAVE_PROGRESS", liveId: "102", courseKey: playlist.courseKey, time: 950, duration: 1000, ended: false
  }, playerSender);
  assert.equal(partialSaved.record.status, "watching");

  const saved = await controller.dispatch({
    type: "SAVE_PROGRESS", liveId: "102", courseKey: playlist.courseKey, time: 1000, duration: 1000, ended: true
  }, playerSender);
  assert.equal(saved.record.status, "watched");

  const toggled = await controller.dispatch({
    type: "TOGGLE_WATCHED", liveId: "102", courseKey: playlist.courseKey
  }, playerSender);
  assert.equal(toggled.record.status, "unwatched");
});

test("controller falls back to authenticated fetch when the source replay tab is closed", async () => {
  const { api, createdTabs } = createApi({
    url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100"
  });
  const pptNext = mediaUrl("CloudIPC-105-ppt", 1700000900);
  const camNext = mediaUrl("CloudIPC-105-cam", 1700000900);
  const encodedNext = encodeURIComponent(JSON.stringify({ videoPath: { pptVideo: pptNext, teacherTrack: camNext } }));

  const fakeFetch = async (url) => {
    if (url.includes("/listSignleCourse")) {
      return {
        ok: true,
        text: async () => JSON.stringify([
          { id: 100, courseCode: "CS101", courseName: "数据库系统", days: 1, jie: "1-2", startTime: { time: 1700000000000 }, endTime: { time: 1700003600000 } },
          { id: 105, courseCode: "CS101", courseName: "数据库系统", days: 2, jie: "1-2", startTime: { time: 1700007200000 }, endTime: { time: 1700010800000 } }
        ])
      };
    }
    if (url.includes("/playVideo2Keda")) {
      return { ok: true, text: async () => `<script>var infostr = "${encodedNext}";</script>` };
    }
    return { ok: false, status: 404, text: async () => "" };
  };

  const controller = createController(api, { fetch: fakeFetch });
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: { ...snapshot, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" }
  }, { ...pageSender, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" });

  await controller.dispatch({ type: "OPEN_PLAYER", tabId: 1 }, popupSender);
  const playerId = new URL(createdTabs[0].url).searchParams.get("id");
  const playerSender = { id: "test-extension", url: createdTabs[0].url };

  // Close the source tab so executeScript fails and fallback fetch handles playlist + lesson switch.
  api.tabs.get = async () => { throw new Error("No tab with id"); };
  const playlist = await controller.dispatch({ type: "GET_PLAYLIST", id: playerId }, playerSender);
  assert.equal(playlist.lessons.length, 2);

  const switched = await controller.dispatch({ type: "LOAD_LESSON", id: playerId, liveId: "105" }, playerSender);
  assert.equal(switched.currentLiveId, "105");
  assert.equal(switched.media.length, 2);
});

test("auto-refresh re-signs expired URLs via playVideo2Keda, keeps labels and tags failure reasons", async () => {
  const { api, createdTabs } = createApi({
    url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100"
  });
  const freshA = mediaUrl("CloudIPC-demo-a", 1700009999);
  const freshB = mediaUrl("CloudIPC-demo-b", 1700009999);
  let htmlMode = "ok";
  api.scripting.executeScript = async ({ func }) => {
    if (func.name === "fetchLessonPageInPage") {
      if (htmlMode === "ok") {
        const encoded = encodeURIComponent(JSON.stringify({ videoPath: { pptVideo: freshA, teacherTrack: freshB } }));
        return [{ result: { ok: true, html: `<script>var infostr = "${encoded}";</script>` } }];
      }
      if (htmlMode === "login") return [{ result: { ok: true, html: "请先登录" } }];
      if (htmlMode === "network") return [{ result: { ok: false, reason: "network", error: "网络连接失败" } }];
    }
    return [];
  };

  const controller = createController(api);
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: { ...snapshot, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" }
  }, { ...pageSender, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" });
  await controller.dispatch({ type: "RENAME_MEDIA", tabId: 1, key: mediaUrl("CloudIPC-demo-a").split("?")[0], value: "自定义课件" }, popupSender);
  await controller.dispatch({ type: "OPEN_PLAYER", tabId: 1 }, popupSender);
  const playerId = new URL(createdTabs[0].url).searchParams.get("id");
  const playerSender = { id: "test-extension", url: createdTabs[0].url };

  // Source tab still holds the old 1700000000 URL; auto refresh fetches fresh 1700009999 directly.
  const refreshed = await controller.dispatch({ type: "GET_PLAYER", id: playerId, refresh: true, auto: true }, playerSender);
  assert.equal(refreshed.ok, true);
  assert.match(refreshed.media[0].url, /1700009999/);
  assert.equal(refreshed.media[0].label, "自定义课件");

  htmlMode = "login";
  await assert.rejects(
    controller.dispatch({ type: "GET_PLAYER", id: playerId, refresh: true, auto: true }, playerSender),
    (err) => err.reason === "login"
  );

  htmlMode = "network";
  await assert.rejects(
    controller.dispatch({ type: "GET_PLAYER", id: playerId, refresh: true, auto: true }, playerSender),
    (err) => err.reason === "network"
  );
});

test("player-prefs normalizes, layers global/course preferences, matches camera roles and persists via controller", async () => {
  assert.equal(channelRole("课件画面"), "slide");
  assert.equal(channelRole("教室全景"), "classroom");
  assert.equal(channelRole("画面 1"), "");
  assert.equal(mediaRole({ label: "自定义名称", role: "classroom" }), "classroom");
  assert.equal(mediaRole({ label: "课件" }), "slide");

  let prefs = normalizePlayerPrefs();
  assert.deepEqual(prefs, { autoPlayNext: true, rate: 1, volume: 1, captionsEnabled: true, audio: null, courses: {} });
  // Without an explicit audio preference, default to the classroom camera when present.
  assert.equal(resolveAudioPref(prefs, "code:CS101", [{ label: "课件", role: "slide" }, { label: "教室", role: "classroom" }]), 1);
  assert.equal(resolveAudioPref(prefs, "code:CS101", [{ label: "画面 1" }, { label: "画面 2" }]), 0);

  const classroomAudio = buildAudioPref(1, [{ label: "课件" }, { label: "教室" }]);
  assert.deepEqual(classroomAudio, { mode: "channel", role: "classroom", index: 1 });

  prefs = mergePlayerPrefs(prefs, { rate: 2, volume: 0.75, captionsEnabled: false, audio: classroomAudio, courseKey: "code:CS101", offset: 1.5 }, 100);
  // Role matching finds "教室" even when swapped to index 0, and falls back to index when labels are generic.
  assert.equal(resolveAudioPref(prefs, "code:CS101", [{ label: "教室" }, { label: "课件" }]), 0);
  assert.equal(resolveAudioPref(prefs, "code:OTHER", [{ label: "画面 1" }, { label: "画面 2" }]), 1);
  assert.equal(resolveOffsetPref(prefs, "code:CS101"), 1.5);
  assert.equal(resolveOffsetPref(prefs, "code:OTHER"), undefined);

  // Clearing course offset removes only the offset while preserving audio.
  prefs = mergePlayerPrefs(prefs, { courseKey: "code:CS101", offset: null }, 200);
  assert.equal(resolveOffsetPref(prefs, "code:CS101"), undefined);
  assert.equal(resolveAudioPref(prefs, "code:CS101", [{ label: "教室" }, { label: "课件" }]), 0);

  // Verify controller round-trip via SET_PLAYER_PREFS and GET_PLAYER.
  const { api, createdTabs } = createApi();
  const controller = createController(api);
  await controller.dispatch({ type: "PAGE_SNAPSHOT", snapshot }, pageSender);
  await controller.dispatch({ type: "OPEN_PLAYER", tabId: 1 }, popupSender);
  const playerId = new URL(createdTabs[0].url).searchParams.get("id");
  const playerSender = { id: "test-extension", url: createdTabs[0].url };

  const updated = await controller.dispatch({
    type: "SET_PLAYER_PREFS",
    rate: 1.75,
    volume: 0.8,
    captionsEnabled: false,
    audio: { mode: "muted" },
    courseKey: "code:CS101",
    offset: -1.2
  }, playerSender);
  assert.equal(updated.prefs.rate, 1.75);
  assert.equal(updated.prefs.volume, 0.8);
  assert.equal(updated.prefs.captionsEnabled, false);
  assert.deepEqual(updated.prefs.audio, { mode: "muted" });
  assert.equal(updated.prefs.courses["code:CS101"].offset, -1.2);

  const loaded = await controller.dispatch({ type: "GET_PLAYER", id: playerId }, playerSender);
  assert.equal(loaded.prefs.rate, 1.75);
  assert.equal(loaded.prefs.volume, 0.8);
});

test("controller switches into a single-camera lesson without failing continuous playback", async () => {
  const { api, createdTabs } = createApi({
    url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100"
  });
  const pptOnly = mediaUrl("CloudIPC-103-ppt", 1700000800);
  const encodedSingle = encodeURIComponent(JSON.stringify({ videoPath: { pptVideo: pptOnly, teacherTrack: "" } }));
  api.scripting.executeScript = async ({ func }) => {
    if (func.name === "fetchLessonPageInPage") {
      return [{ result: { ok: true, html: `<script>var infostr = "${encodedSingle}";</script>` } }];
    }
    return [];
  };
  const controller = createController(api);
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: { ...snapshot, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" }
  }, { ...pageSender, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" });
  await controller.dispatch({ type: "OPEN_PLAYER", tabId: 1 }, popupSender);
  const playerId = new URL(createdTabs[0].url).searchParams.get("id");
  const playerSender = { id: "test-extension", url: createdTabs[0].url };

  const switched = await controller.dispatch({ type: "LOAD_LESSON", id: playerId, liveId: "103" }, playerSender);
  assert.equal(switched.ok, true);
  assert.equal(switched.media.length, 1);
  assert.equal(switched.media[0].label, "课件");
});

test("refreshing an idle player ignores a source tab that navigated to another lesson", async () => {
  const { api, createdTabs } = createApi({
    url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100"
  });
  const freshLesson100A = mediaUrl("CloudIPC-demo-a", 1700008888);
  const freshLesson100B = mediaUrl("CloudIPC-demo-b", 1700008888);
  const encoded100 = encodeURIComponent(JSON.stringify({ videoPath: { pptVideo: freshLesson100A, teacherTrack: freshLesson100B } }));
  api.scripting.executeScript = async ({ func, args }) => {
    if (func.name === "fetchLessonPageInPage") {
      assert.equal(args[0], "100");
      return [{ result: { ok: true, html: `<script>var infostr = "${encoded100}";</script>` } }];
    }
    return [];
  };

  const controller = createController(api);
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: { ...snapshot, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" }
  }, { ...pageSender, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" });
  await controller.dispatch({ type: "OPEN_PLAYER", tabId: 1 }, popupSender);
  const playerId = new URL(createdTabs[0].url).searchParams.get("id");
  const playerSender = { id: "test-extension", url: createdTabs[0].url };

  // Source tab later navigates to lesson 200 with newer signatures.
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: {
      ...snapshot,
      url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=200",
      media: [
        { url: mediaUrl("CloudIPC-200-a", 1700009999), videoIndex: 0 },
        { url: mediaUrl("CloudIPC-200-b", 1700009999), videoIndex: 1 }
      ]
    }
  }, { ...pageSender, documentId: "doc-lesson-200", url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=200" });

  const refreshed = await controller.dispatch({ type: "GET_PLAYER", id: playerId, refresh: true, auto: true }, playerSender);
  assert.equal(refreshed.currentLiveId, "100");
  assert.match(refreshed.media[0].url, /CloudIPC-demo-a.*1700008888/);
});

test("source recovery state machine handles concurrent errors, bounded delayed retry and failure actions", () => {
  const mediaDetail = { kind: "media", index: 0, wasPlaying: true };
  // First error triggers immediate auto-refresh (attempt 1).
  assert.deepEqual(decideMediaRecovery({
    detail: mediaDetail,
    currentLiveId: "102",
    recoveryAttempts: 0,
    lastAutoRefreshSuccessAt: 0,
    now: 50_000
  }), { action: "recover", delayMs: 0, attempt: 1 });

  // Concurrent error while refreshing, waiting for delayed retry, or fetching lesson is ignored.
  assert.deepEqual(decideMediaRecovery({ detail: mediaDetail, currentLiveId: "102", autoRefreshing: true }), { action: "ignore" });
  assert.deepEqual(decideMediaRecovery({ detail: mediaDetail, currentLiveId: "102", retryScheduled: true }), { action: "ignore" });
  assert.deepEqual(decideMediaRecovery({ detail: mediaDetail, currentLiveId: "102", fetchingLesson: true }), { action: "ignore" });

  // Second error after attempt 1 schedules short delayed retry (attempt 2).
  assert.deepEqual(decideMediaRecovery({
    detail: mediaDetail,
    currentLiveId: "102",
    recoveryAttempts: 1,
    lastAutoRefreshSuccessAt: 50_000,
    now: 50_500
  }), { action: "recover", delayMs: AUTO_RECOVERY_RETRY_DELAY_MS, attempt: 2 });

  // Exhausted attempts within the same incident or prior fatal refresh failure stops retrying.
  assert.deepEqual(decideMediaRecovery({
    detail: mediaDetail,
    currentLiveId: "102",
    recoveryAttempts: 2,
    lastAutoRefreshSuccessAt: 50_000,
    now: 52_000
  }), { action: "fail" });
  assert.deepEqual(decideMediaRecovery({ detail: mediaDetail, currentLiveId: "102", autoRefreshFailedFor: "102" }), { action: "fail" });

  // After cooldown elapses with stable playback, a new incident can recover again from attempt 1.
  assert.deepEqual(decideMediaRecovery({
    detail: mediaDetail,
    currentLiveId: "102",
    recoveryAttempts: 2,
    lastAutoRefreshSuccessAt: 50_000,
    now: 85_000
  }), { action: "recover", delayMs: 0, attempt: 1 });

  const loginActions = buildFailureActions({ reason: "login", onRetry: () => {}, onNext: () => {} });
  assert.deepEqual(loginActions.map((a) => a.type), ["link", "button", "button"]);
  assert.equal(loginActions[1].role, "retry");
  assert.equal(loginActions[2].role, "next");

  const mediaActions = buildFailureActions({ reason: "media", onRetry: () => {}, onNext: null });
  assert.equal(mediaActions.length, 1);
  assert.equal(mediaActions[0].label, "重试当前节");
});

test("parsePlayVideoHtml extracts valid infostr even when scripts mention login/generating keywords and handles flexible formats", () => {
  const ppt = mediaUrl("CloudIPC-ppt-flex", 1700001111);
  const cam = mediaUrl("CloudIPC-cam-flex", 1700001111);
  const encoded = encodeURIComponent(JSON.stringify({ videoPath: { pptVideo: ppt, teacherTrack: cam } }));
  // Valid page whose inline JS contains login/generating/permission error handlers.
  const htmlWithErrorTemplates = `
    <html><body>
    <a href="https://passport2.chaoxing.com/logout">退出</a>
    <script>
      if (!ok) alert("请先登录");
      var tip = "视频回看生成中";
      var deny = "没有权限";
      var infostr = "${encoded}";
    </script></body></html>`;
  const parsed = parsePlayVideoHtml(htmlWithErrorTemplates, "555");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.media.length, 2);
  assert.equal(parsed.media[0].url, ppt);
  assert.equal(parsed.media[1].url, cam);

  // Single-quoted infostr without var, protocol-relative URL, and teacherFull fallback.
  const protoRel = ppt.replace(/^https:/, "");
  const rawJson = JSON.stringify({ videoPath: { pptVideo: protoRel, teacherFull: cam } });
  const parsedSingle = parsePlayVideoHtml(`<script>window.infostr = '${rawJson}';</script>`, "556");
  assert.equal(parsedSingle.ok, true);
  assert.equal(parsedSingle.media[0].url, ppt);
  assert.equal(parsedSingle.media[1].url, cam);

  // Escaped JSON string and raw nested object literal without trailing semicolon.
  const escapedStr = JSON.stringify(rawJson);
  assert.equal(parsePlayVideoHtml(`<script>var infostr = ${escapedStr};</script>`, "557").media.length, 2);
  assert.equal(parsePlayVideoHtml(`<script>var infostr = ${rawJson}\nconsole.log(1);</script>`, "558").media.length, 2);

  // Case-insensitive liveId extraction and single-stream resolveAudioPref clamping.
  assert.equal(extractLiveId("https://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?liveid=98765"), "98765");
  assert.equal(resolveAudioPref({ audio: { mode: "channel", index: 1 } }, "", [{ label: "画面 1" }]), 0);
});

test("concurrent GET_PLAYLIST does not clobber LOAD_LESSON media and manual refresh guards sameLesson on fallback", async () => {
  const { api, createdTabs, session } = createApi({
    url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100"
  });
  let resolvePlaylist;
  let lessonHtmlFail = false;
  const ppt102 = mediaUrl("CloudIPC-102-ppt", 1700009000);
  const cam102 = mediaUrl("CloudIPC-102-cam", 1700009000);
  const encoded102 = encodeURIComponent(JSON.stringify({ videoPath: { pptVideo: ppt102, teacherTrack: cam102 } }));

  api.scripting.executeScript = async ({ func, args }) => {
    if (func.name === "fetchCoursePlaylistInPage") {
      return new Promise((resolve) => {
        resolvePlaylist = () => resolve([{
          result: {
            ok: true,
            items: [
              { id: 100, courseCode: "CS101", courseName: "数据库系统", days: 1, jie: "1-2", startTime: { time: 1700000000000 }, endTime: { time: 1700003600000 } },
              { id: 102, courseCode: "CS101", courseName: "数据库系统", days: 1, jie: "3-4", startTime: { time: 1700007200000 }, endTime: { time: 1700010800000 } }
            ]
          }
        }]);
      });
    }
    if (func.name === "fetchLessonPageInPage") {
      if (lessonHtmlFail) return [{ result: { ok: false, reason: "network", error: "网络异常" } }];
      assert.equal(args[0], "102");
      return [{ result: { ok: true, html: `<script>var infostr = "${encoded102}";</script>` } }];
    }
    return [];
  };

  const controller = createController(api);
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: { ...snapshot, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" }
  }, { ...pageSender, url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=100" });
  await controller.dispatch({ type: "OPEN_PLAYER", tabId: 1 }, popupSender);
  const playerId = new URL(createdTabs[0].url).searchParams.get("id");
  const playerSender = { id: "test-extension", url: createdTabs[0].url };

  // Start slow GET_PLAYLIST, switch to lesson 102 while it is in flight, then finish GET_PLAYLIST.
  const playlistPromise = controller.dispatch({ type: "GET_PLAYLIST", id: playerId }, playerSender);
  await controller.dispatch({ type: "LOAD_LESSON", id: playerId, liveId: "102" }, playerSender);
  resolvePlaylist();
  await playlistPromise;

  const stored = session[`player:${playerId}`];
  assert.equal(stored.currentLiveId, "102", "late GET_PLAYLIST must not overwrite currentLiveId");
  assert.equal(stored.media[0].url, ppt102, "late GET_PLAYLIST must not overwrite refreshed media");
  assert.equal(stored.courseKey, "code:CS101", "GET_PLAYLIST metadata is still merged");
  assert.equal(stored.playerTabId, createdTabs[0].id, "playerTabId is preserved");

  // Manual refresh when source tab navigated to another lesson (200) and loadLesson fails must NOT replace media with lesson 200.
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: {
      ...snapshot,
      url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=200",
      media: [{ url: mediaUrl("CloudIPC-200-a", 1700009999), videoIndex: 0 }]
    }
  }, { ...pageSender, documentId: "doc-200", url: "http://newes.chaoxing.com/xidianpj/live/viewNewCourseLive1?isStudent=1&liveId=200" });
  session[`player:${playerId}`].liveId = "102";
  lessonHtmlFail = true;
  const manual = await controller.dispatch({ type: "GET_PLAYER", id: playerId, refresh: true, auto: false }, playerSender);
  assert.equal(manual.media[0].url, ppt102, "failed manual refresh must not pull a different lesson from source tab");
  assert.match(manual.notice, /网络异常/);
});

test("R4 backward compatibility preserves legacy watchProgress:v1 and playerPrefs:v1 records without dropping data", async () => {
  const { api, local } = createApi();
  // Seed legacy watchProgress:v1 missing manual, ratio, courseKey, updatedAt
  local["watchProgress:v1"] = {
    "legacy-watched": { liveId: "legacy-watched", time: 540, duration: 1000, status: "watched" },
    "legacy-watching": { liveId: "legacy-watching", time: 210, duration: 1000 },
    "legacy-unwatched": { liveId: "legacy-unwatched", time: 2, duration: 1000 }
  };
  // Seed legacy playerPrefs:v1 missing rate, volume, captionsEnabled, audio, and updatedAt inside courses
  local["playerPrefs:v1"] = {
    autoPlayNext: false,
    courses: {
      "code:OLD101": { offset: -2.5 },
      "name:数字逻辑": { audio: { mode: "channel", index: 1 } }
    }
  };

  const store = createProgressStore(api.storage.local);
  const progress = await store.getAll();
  assert.equal(computeWatchStatus(progress["legacy-watched"]), "watched");
  assert.equal(computeWatchStatus(progress["legacy-watching"]), "watching");
  assert.equal(resumeTimeFor(progress["legacy-watching"]), 210);
  assert.equal(computeWatchStatus(progress["legacy-unwatched"]), "unwatched");

  // Rewatching legacy-watched preserves watched status cleanly
  const updatedWatched = await store.save({ liveId: "legacy-watched", time: 25, duration: 1000 });
  assert.equal(updatedWatched.status, "watched");
  assert.equal(updatedWatched.manual, false);

  // Saving progress on legacy-watching keeps legacy-watched intact
  const updatedWatching = await store.save({ liveId: "legacy-watching", courseKey: "code:OLD101", time: 300, duration: 1000 });
  assert.equal(updatedWatching.status, "watching");
  assert.equal((await store.getAll())["legacy-watched"].status, "watched");

  // Reading and updating legacy playerPrefs:v1 fills new defaults and preserves old courses entries
  const prefs = await store.getPrefs();
  assert.equal(prefs.autoPlayNext, false);
  assert.equal(prefs.rate, 1);
  assert.equal(prefs.volume, 1);
  assert.equal(prefs.captionsEnabled, true);
  assert.equal(prefs.audio, null);
  assert.equal(resolveOffsetPref(prefs, "code:OLD101"), -2.5);
  assert.equal(resolveAudioPref(prefs, "name:数字逻辑", [{ label: "课件" }, { label: "教室" }]), 1);

  const mergedPrefs = await store.setPrefs({ rate: 1.5 });
  assert.equal(mergedPrefs.autoPlayNext, false);
  assert.equal(mergedPrefs.rate, 1.5);
  assert.equal(resolveOffsetPref(mergedPrefs, "code:OLD101"), -2.5);
  assert.equal(resolveAudioPref(mergedPrefs, "name:数字逻辑", [{ label: "课件" }, { label: "教室" }]), 1);
});
