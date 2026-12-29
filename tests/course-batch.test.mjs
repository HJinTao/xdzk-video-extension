import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { createController } from "../extension/lib/controller.js";
import {
  buildCourseManifest,
  buildLessonFileNames,
  compactLessonTitle,
  extractCourseExportPrefs,
  mergeCourseManifests,
  summarizeBatch
} from "../extension/lib/course-batch.js";
import { formatBytes, formatDuration, recordingInfo } from "../extension/lib/media.js";
import { bindSubtitles } from "../extension/lib/subtitles.js";
import { bindPlaybackSpeed } from "../extension/lib/playback-speed.js";
import { computeWatchStatus } from "../extension/lib/watch-progress.js";
import { createApi, createPlayerStub, mediaUrl, pageSender, popupSender, snapshot } from "./fixtures.mjs";

const popupHtml = await readFile(new URL("../extension/popup.html", import.meta.url), "utf8");
const popupCode = (await readFile(new URL("../extension/popup.js", import.meta.url), "utf8")).replace(/^import .+;\r?$/gm, "");

function makePlayVideoHtml(liveId, { single = false, generating = false, login = false } = {}) {
  if (login) return "<html>请先登录 passport2.chaoxing.com</html>";
  if (generating) return "<html>视频回看生成中，需要1-3天处理完成</html>";
  const videoPath = single
    ? { pptVideo: mediaUrl(`slide-${liveId}`, 1700001000 + Number(liveId)) }
    : {
        pptVideo: mediaUrl(`slide-${liveId}`, 1700001000 + Number(liveId)),
        teacherTrack: mediaUrl(`room-${liveId}`, 1700002000 + Number(liveId))
      };
  const encoded = encodeURIComponent(JSON.stringify({ videoPath }));
  return `<script>var infostr = "${encoded}";</script>`;
}

const sampleLessonsRaw = [
  { id: 101, courseCode: "EE201", courseName: "微机原理与系统设计", days: 1, jie: "1-2", startTime: Date.parse("2026-09-07T08:30:00+08:00"), endTime: Date.parse("2026-09-07T10:05:00+08:00") },
  { id: 102, courseCode: "EE201", courseName: "微机原理与系统设计", days: 1, jie: "3-4", startTime: Date.parse("2026-09-09T10:25:00+08:00"), endTime: Date.parse("2026-09-09T12:00:00+08:00") },
  { id: 103, courseCode: "EE201", courseName: "微机原理与系统设计", days: 2, jie: "1-2", startTime: Date.parse("2026-09-14T08:30:00+08:00"), endTime: Date.parse("2026-09-14T10:05:00+08:00") },
  { id: 104, courseCode: "EE201", courseName: "微机原理与系统设计", days: 18, jie: "1-2", startTime: Date.parse("2099-09-14T08:30:00+08:00"), endTime: Date.parse("2099-09-14T10:05:00+08:00") }
];

test("course-batch helpers format compact filenames and preserve course preferences", () => {
  assert.equal(compactLessonTitle("第 1 周 周一 第 1-2 节"), "第1周_周一_第1-2节");
  const names = buildLessonFileNames({
    courseTitle: "微机原理与系统设计",
    index: 3,
    totalLessons: 32,
    title: "第 2 周 周一 第 1-2 节"
  });
  assert.equal(names.seq, "03");
  assert.equal(names.lessonPrefix, "03_第2周_周一_第1-2节");
  assert.equal(names.outputStem, "03_微机原理与系统设计_第2周_周一_第1-2节");

  const prefs = extractCourseExportPrefs({
    courses: {
      "code:EE201": { audio: { mode: "channel", role: "slide" }, offset: -1.5 }
    }
  }, "code:EE201");
  assert.deepEqual(prefs, { audioMode: "channel", audioRole: "slide", offsetSeconds: -1.5 });
});

test("course batch queue resolves signed URLs just-in-time per lesson, skips generating lessons and exports course-manifest.json", async () => {
  const { api, downloadCalls, jobs } = createApi({ url: "http://newes.chaoxing.com/xidianpj/frontLive/playVideo2Keda?liveId=101" });
  const lessonFetches = [];
  api.scripting.executeScript = async ({ func, args }) => {
    if (func.name === "fetchCoursePlaylistInPage") {
      return [{ result: { ok: true, items: sampleLessonsRaw } }];
    }
    if (func.name === "fetchLessonPageInPage") {
      const liveId = String(args[0]);
      lessonFetches.push(liveId);
      if (liveId === "102") return [{ result: { ok: true, html: makePlayVideoHtml(liveId, { generating: true }) } }];
      if (liveId === "103") return [{ result: { ok: true, html: makePlayVideoHtml(liveId, { single: true }) } }];
      return [{ result: { ok: true, html: makePlayVideoHtml(liveId) } }];
    }
    if (func.name === "fetchLessonSubtitlesInPage") {
      return [{ result: { text: "WEBVTT\n\n00:00.000 --> 00:02.000\n测试课程字幕" } }];
    }
    return [];
  };

  const controller = createController(api);
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: { ...snapshot, url: "http://newes.chaoxing.com/xidianpj/frontLive/playVideo2Keda?liveId=101" }
  }, pageSender);
  await controller.dispatch({
    type: "SET_PLAYER_PREFS",
    courseKey: "code:EE201",
    audio: { mode: "channel", role: "classroom" },
    offset: 1.2
  }, popupSender);

  const started = await controller.dispatch({
    type: "START_COURSE_BATCH",
    tabId: 1,
    liveIds: ["101", "102", "103"],
    includeSubtitles: true
  }, popupSender);

  // Just-in-time: only lesson 101 was fetched initially!
  assert.deepEqual(lessonFetches, ["101"]);
  assert.equal(started.batch.state, "running");
  assert.equal(started.batch.items[0].status, "downloading");
  assert.equal(started.batch.items[1].status, "queued");
  // 2 video MP4s + 1 VTT subtitle for lesson 101
  assert.equal(downloadCalls.length, 3);
  assert.equal(downloadCalls[0].filename, "西电智课/微机原理与系统设计/01_第1周_周一_第1-2节_课件.mp4");
  assert.equal(downloadCalls[1].filename, "西电智课/微机原理与系统设计/01_第1周_周一_第1-2节_教室.mp4");
  assert.equal(downloadCalls[2].filename, "西电智课/微机原理与系统设计/01_第1周_周一_第1-2节.vtt");

  // Complete lesson 101's two video downloads -> advances past 102 (generating -> skipped) right into 103!
  jobs.get(1).state = "complete";
  jobs.get(2).state = "complete";
  await controller.downloadChanged({ id: 2, state: { current: "complete" } });

  assert.deepEqual(lessonFetches, ["101", "102", "103"]);
  let state = (await controller.dispatch({ type: "GET_COURSE_BATCH" }, popupSender)).batch;
  assert.equal(state.items[0].status, "complete");
  assert.equal(state.items[1].status, "skipped");
  assert.equal(state.items[2].status, "downloading");

  // Complete lesson 103's single video download (id 4)
  jobs.get(4).state = "complete";
  await controller.downloadChanged({ id: 4, state: { current: "complete" } });

  state = (await controller.dispatch({ type: "GET_COURSE_BATCH" }, popupSender)).batch;
  assert.equal(state.state, "completed");
  assert.equal(state.manifestWritten, true);

  const manifestCall = downloadCalls.find((call) => call.filename.endsWith("/course-manifest.json"));
  assert.ok(manifestCall, "course-manifest.json should be exported upon batch completion");
  const jsonText = decodeURIComponent(manifestCall.url.split(",")[1]);
  const manifest = JSON.parse(jsonText);
  assert.equal(manifest.courseTitle, "微机原理与系统设计");
  assert.equal(manifest.preferences.offsetSeconds, 1.2);
  assert.equal(manifest.lessons.length, 2);
  assert.equal(manifest.lessons[0].outputStem, "01_微机原理与系统设计_第1周_周一_第1-2节");
  assert.equal(manifest.lessons[0].files.subtitle, "01_第1周_周一_第1-2节.vtt");
});

test("course batch queue auto-pauses when login expires and resumes cleanly", async () => {
  const { api, jobs } = createApi({ url: "http://newes.chaoxing.com/xidianpj/frontLive/playVideo2Keda?liveId=101" });
  let loggedIn = false;
  api.scripting.executeScript = async ({ func, args }) => {
    if (func.name === "fetchCoursePlaylistInPage") return [{ result: { ok: true, items: sampleLessonsRaw.slice(0, 2) } }];
    if (func.name === "fetchLessonPageInPage") {
      return [{ result: { ok: true, html: makePlayVideoHtml(args[0], { login: !loggedIn }) } }];
    }
    return [{ result: { failed: false } }];
  };

  const controller = createController(api);
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: { ...snapshot, url: "http://newes.chaoxing.com/xidianpj/frontLive/playVideo2Keda?liveId=101" }
  }, pageSender);

  const paused = await controller.dispatch({
    type: "START_COURSE_BATCH",
    tabId: 1,
    liveIds: ["101", "102"],
    includeSubtitles: false
  }, popupSender);
  assert.equal(paused.batch.state, "paused");
  assert.match(paused.batch.error, /登录已过期/);
  assert.equal(paused.batch.items[0].status, "queued");

  loggedIn = true;
  const resumed = await controller.dispatch({ type: "CONTROL_COURSE_BATCH", action: "resume" }, popupSender);
  assert.equal(resumed.batch.state, "running");
  assert.equal(resumed.batch.items[0].status, "downloading");

  const pausedManual = await controller.dispatch({ type: "CONTROL_COURSE_BATCH", action: "pause" }, popupSender);
  assert.equal(pausedManual.batch.state, "paused");
  assert.equal(jobs.get(1).paused, true);

  const canceled = await controller.dispatch({ type: "CONTROL_COURSE_BATCH", action: "cancel" }, popupSender);
  assert.equal(canceled.batch.state, "canceled");
  const cleared = await controller.dispatch({ type: "CONTROL_COURSE_BATCH", action: "clear" }, popupSender);
  assert.equal(cleared.batch, null);
});

test("popup course tab displays playlist lessons, starts batch queue and copies merge command", async () => {
  const fixture = createApi({ url: "http://newes.chaoxing.com/xidianpj/frontLive/playVideo2Keda?liveId=101" });
  const controller = createController(fixture.api);
  const dom = new JSDOM(popupHtml, { url: popupSender.url, runScripts: "outside-only", pretendToBeVisual: true });
  fixture.api.runtime.sendMessage = (message) => controller.dispatch(message, popupSender);
  fixture.api.scripting.executeScript = async ({ func, args }) => {
    if (func?.name === "fetchCoursePlaylistInPage") return [{ result: { ok: true, items: sampleLessonsRaw } }];
    if (func?.name === "fetchLessonPageInPage") return [{ result: { ok: true, html: makePlayVideoHtml(args[0]) } }];
    if (func?.name === "fetchLessonSubtitlesInPage") return [{ result: { failed: false } }];
    await controller.dispatch({
      type: "PAGE_SNAPSHOT",
      snapshot: { ...snapshot, url: "http://newes.chaoxing.com/xidianpj/frontLive/playVideo2Keda?liveId=101" }
    }, pageSender);
    return [];
  };

  let copied = "";
  Object.assign(dom.window, {
    chrome: fixture.api,
    formatBytes,
    formatDuration,
    recordingInfo,
    bindSubtitles,
    bindPlaybackSpeed,
    computeWatchStatus,
    createLecturePlayer: createPlayerStub
  });
  dom.window.HTMLMediaElement.prototype.play = () => Promise.resolve();
  dom.window.HTMLMediaElement.prototype.pause = () => {};
  dom.window.HTMLMediaElement.prototype.load = () => {};
  Object.defineProperty(dom.window.navigator, "clipboard", { value: { async writeText(v) { copied = v; } } });
  dom.window.eval(popupCode);

  const doc = dom.window.document;
  const waitUntil = async (pred) => {
    const end = Date.now() + 3000;
    while (!pred()) {
      if (Date.now() > end) throw new Error("Timed out waiting for popup course UI");
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  try {
    await waitUntil(() => !doc.querySelector("#playlist-progress").hidden);
    assert.match(doc.querySelector("#playlist-progress").textContent, /同课程 3 节/);

    doc.querySelector("#tab-course").click();
    await waitUntil(() => doc.querySelectorAll(".course-lesson-item").length === 4);
    assert.equal(doc.querySelector("#panel-course").hidden, false);
    assert.equal(doc.querySelector("#course-selection-total").textContent, "已选 3 / 3 节课");

    doc.querySelector("#copy-merge-cmd").click();
    await waitUntil(() => copied.includes("npm run merge"));
    assert.match(copied, /npm run merge -- --course "(?:微机原理与系统设计|数据库系统)"/);

    doc.querySelector("#start-course-batch").click();
    await waitUntil(() => !doc.querySelector("#batch-banner").hidden);
    assert.match(doc.querySelector("#batch-title").textContent, /正在下载 01/);
    assert.equal(fixture.downloadCalls.length, 2);
  } finally {
    dom.window.close();
  }

  // Verify summarizeBatch, buildCourseManifest and cumulative mergeCourseManifests
  assert.equal(summarizeBatch(null).state, "idle");
  assert.equal(buildCourseManifest({ items: [] }).lessons.length, 0);
  const mergedManifest = mergeCourseManifests(
    {
      version: 1,
      courseTitle: "微机原理与系统设计",
      totalLessons: 40,
      lessons: [{ index: 5, liveId: "105", title: "第 5 节" }, { index: 6, liveId: "106", title: "第 6 节" }]
    },
    {
      version: 1,
      courseTitle: "微机原理与系统设计",
      totalLessons: 40,
      lessons: [{ index: 3, liveId: "103", title: "第 3 节" }, { index: 5, liveId: "105", title: "第 5 节（更新）" }]
    }
  );
  assert.deepEqual(mergedManifest.lessons.map((l) => l.index), [3, 5, 6]);
  assert.equal(mergedManifest.lessons[1].title, "第 5 节（更新）");
});

test("course batch queue recovers orphaned resolving lessons after service-worker restart and ignores default placeholder course title", async () => {
  const { api, session, downloadCalls, jobs } = createApi({ url: "http://newes.chaoxing.com/xidianpj/frontLive/playVideo2Keda?liveId=101" });
  api.scripting.executeScript = async ({ func, args }) => {
    if (func.name === "fetchCoursePlaylistInPage") return [{ result: { ok: true, items: sampleLessonsRaw.slice(0, 2) } }];
    if (func.name === "fetchLessonPageInPage") return [{ result: { ok: true, html: makePlayVideoHtml(args[0]) } }];
    return [{ result: { failed: false } }];
  };
  const controller = createController(api);
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: { ...snapshot, pageText: "", headings: [], title: "课程回放", url: "http://newes.chaoxing.com/xidianpj/frontLive/playVideo2Keda?liveId=101" }
  }, pageSender);

  // Passing placeholder "课程录播" falls back to real playlist.courseTitle ("微机原理与系统设计").
  const started = await controller.dispatch({
    type: "START_COURSE_BATCH",
    tabId: 1,
    liveIds: ["101", "102"],
    includeSubtitles: false,
    courseTitle: "课程录播"
  }, popupSender);
  assert.equal(started.batch.courseTitle, "微机原理与系统设计");
  assert.match(downloadCalls[0].filename, /^西电智课\/微机原理与系统设计\//);

  // Simulate a service-worker crash leaving lesson 102 stuck in "resolving" while lesson 101 is complete.
  jobs.get(1).state = "complete";
  jobs.get(2).state = "complete";
  session["batch:course"].items[0].status = "complete";
  session["batch:course"].items[1].status = "resolving";
  const restarted = createController(api);
  const resumed = await restarted.dispatch({ type: "GET_COURSE_BATCH" }, popupSender);
  assert.equal(resumed.batch.state, "running");
  assert.equal(resumed.batch.items[1].status, "downloading", "orphaned resolving lesson must be recovered instead of skipped");
});

test("dual-stream batch download cancels in-progress peer when one stream fails and advances queue", async () => {
  const { api, jobs, downloadCalls } = createApi({ url: "http://newes.chaoxing.com/xidianpj/frontLive/playVideo2Keda?liveId=101" });
  const canceledIds = [];
  const origCancel = api.downloads.cancel.bind(api.downloads);
  api.downloads.cancel = async (id) => {
    canceledIds.push(id);
    return origCancel(id);
  };
  api.scripting.executeScript = async ({ func, args }) => {
    if (func.name === "fetchCoursePlaylistInPage") return [{ result: { ok: true, items: sampleLessonsRaw.slice(0, 2) } }];
    if (func.name === "fetchLessonPageInPage") return [{ result: { ok: true, html: makePlayVideoHtml(args[0]) } }];
    return [{ result: { failed: false } }];
  };

  const controller = createController(api);
  await controller.dispatch({
    type: "PAGE_SNAPSHOT",
    snapshot: { ...snapshot, url: "http://newes.chaoxing.com/xidianpj/frontLive/playVideo2Keda?liveId=101" }
  }, pageSender);

  await controller.dispatch({
    type: "START_COURSE_BATCH",
    tabId: 1,
    liveIds: ["101", "102"],
    includeSubtitles: false
  }, popupSender);
  assert.equal(downloadCalls.length, 2);

  // Stream 1 (id 1) fails with SERVER_FORBIDDEN while stream 2 (id 2) is still in_progress.
  Object.assign(jobs.get(1), { state: "interrupted", error: "SERVER_FORBIDDEN", canResume: false });
  await controller.downloadChanged({ id: 1, state: { current: "interrupted" } });

  assert.deepEqual(canceledIds, [2]);
  assert.equal(jobs.get(2).state, "interrupted");
  assert.equal(jobs.get(2).error, "USER_CANCELED");

  const state = (await controller.dispatch({ type: "GET_COURSE_BATCH" }, popupSender)).batch;
  assert.equal(state.items[0].status, "failed");
  assert.equal(state.items[0].downloads[1].state, "interrupted");
  assert.equal(state.items[0].downloads[1].error, "USER_CANCELED");
  assert.equal(state.items[1].status, "downloading");
  assert.equal(downloadCalls.length, 4);
});
