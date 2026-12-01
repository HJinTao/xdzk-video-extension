import { sanitizeName } from "./media.js";
import { mediaRole } from "./player-prefs.js";

export const BATCH_STORAGE_KEY = "batch:course";

export function compactLessonTitle(title, fallback = "课次") {
  const normalized = String(title || "")
    .normalize("NFKC")
    .replace(/第\s+(\d+(?:\s*[-–~]\s*\d+)?)\s*([周节讲课章])/g, (_, num, unit) => `第${num.replace(/\s+/g, "")}${unit}`)
    .replace(/\s*[-–—]\s*/g, "-");
  const clean = sanitizeName(normalized, fallback, 64)
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return clean || fallback;
}

export function formatLessonSeq(index, totalLessons = 1) {
  const digits = Math.max(2, String(Math.max(1, Number(totalLessons) || 1)).length);
  const num = Math.max(1, Math.floor(Number(index) || 1));
  return String(num).padStart(digits, "0");
}

export function buildLessonFileNames({ courseTitle, index, totalLessons = 1, title = "" }) {
  const safeCourse = sanitizeName(courseTitle, "课程录播", 60);
  const courseSlug = safeCourse.replace(/\s+/g, "_");
  const seq = formatLessonSeq(index, totalLessons);
  const lessonSlug = compactLessonTitle(title, `第${seq}讲`);
  const lessonPrefix = `${seq}_${lessonSlug}`;
  const outputStem = `${seq}_${courseSlug}_${lessonSlug}`;
  const courseDir = `西电智课/${safeCourse}`;
  return {
    courseDir,
    safeCourse,
    courseSlug,
    seq,
    lessonSlug,
    lessonPrefix,
    outputStem
  };
}

export function streamRoleKey(stream) {
  const role = mediaRole(stream);
  return role === "slide" || role === "classroom" ? role : "";
}

export function streamFileSuffix(stream, index = 0, total = 2) {
  const role = streamRoleKey(stream);
  if (role === "slide") return "课件";
  if (role === "classroom") return "教室";
  const label = sanitizeName(stream?.label || "", "", 24).replace(/\s+/g, "_");
  if (label) return label;
  return total === 1 ? "单画面" : `画面${index + 1}`;
}

export function encodeTextDataUrl(mime, text) {
  return `data:${mime};charset=utf-8,${encodeURIComponent(String(text || ""))}`;
}

export function extractCourseExportPrefs(prefs, courseKey = "") {
  const cleanKey = typeof courseKey === "string" ? courseKey.trim() : "";
  const courseEntry = cleanKey && prefs?.courses ? prefs.courses[cleanKey] : null;
  const audioCandidate = courseEntry?.audio || prefs?.audio || null;
  const audioMode = audioCandidate?.mode === "muted" ? "muted" : "channel";
  const audioRole = audioCandidate?.role === "slide" ? "slide" : "classroom";
  const rawOffset = courseEntry?.offset;
  const offsetSeconds = Number.isFinite(rawOffset) ? Number(rawOffset) : 0;
  return {
    audioMode,
    audioRole,
    offsetSeconds
  };
}

export function buildCourseManifest(batch) {
  const lessons = (batch?.items || [])
    .filter((item) => item.status === "complete" && Array.isArray(item.downloads) && item.downloads.some((dl) => dl.kind === "video" && dl.state === "complete"))
    .map((item) => {
      /** @type {Record<string, string>} */
      const files = {};
      const streams = [];
      for (const dl of item.downloads) {
        if (dl.state !== "complete") continue;
        if (dl.kind === "subtitle") {
          files.subtitle = dl.relativeFile;
          continue;
        }
        if (dl.role === "slide" && !files.slide) files.slide = dl.relativeFile;
        else if (dl.role === "classroom" && !files.classroom) files.classroom = dl.relativeFile;
        streams.push({
          role: dl.role || "unknown",
          label: dl.label || "",
          file: dl.relativeFile
        });
      }
      return {
        index: item.index,
        seq: item.seq,
        liveId: item.liveId,
        title: item.title,
        lessonSlug: item.lessonSlug,
        outputStem: item.outputStem,
        date: item.date || "",
        timeRange: item.timeRange || "",
        duration: item.duration || 0,
        files,
        streams
      };
    });

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    courseKey: batch?.courseKey || "",
    courseTitle: batch?.courseTitle || "课程录播",
    totalLessons: batch?.totalCourseLessons || lessons.length,
    preferences: batch?.preferences || { audioMode: "channel", audioRole: "classroom", offsetSeconds: 0 },
    lessons
  };
}

export function mergeCourseManifests(previous, next) {
  if (!previous || typeof previous !== "object" || !Array.isArray(previous.lessons)) return next;
  const byKey = new Map();
  for (const lesson of previous.lessons) {
    if (!lesson || typeof lesson !== "object") continue;
    const key = lesson.liveId ? `live:${lesson.liveId}` : `idx:${lesson.index}`;
    byKey.set(key, lesson);
  }
  for (const lesson of next?.lessons || []) {
    const key = lesson.liveId ? `live:${lesson.liveId}` : `idx:${lesson.index}`;
    byKey.set(key, lesson);
  }
  const lessons = [...byKey.values()].sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
  return {
    ...next,
    totalLessons: Math.max(Number(previous.totalLessons) || 0, Number(next?.totalLessons) || 0, lessons.length),
    lessons
  };
}

export function summarizeBatch(batch) {
  if (!batch || !Array.isArray(batch.items)) {
    return {
      active: false,
      state: "idle",
      total: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      queued: 0,
      activeLessonTitle: "",
      activeSeq: "",
      bytesReceived: 0,
      totalBytes: 0
    };
  }
  let completed = 0;
  let failed = 0;
  let skipped = 0;
  let queued = 0;
  let activeItem = null;
  let bytesReceived = 0;
  let totalBytes = 0;

  for (const item of batch.items) {
    if (item.status === "complete") completed += 1;
    else if (item.status === "failed") failed += 1;
    else if (item.status === "skipped") skipped += 1;
    else if (item.status === "queued") queued += 1;
    else if (item.status === "resolving" || item.status === "downloading") activeItem = item;

    for (const dl of item.downloads || []) {
      if (dl.kind !== "video") continue;
      if (Number.isFinite(dl.bytesReceived) && dl.bytesReceived > 0) bytesReceived += dl.bytesReceived;
      if (Number.isFinite(dl.totalBytes) && dl.totalBytes > 0) totalBytes += dl.totalBytes;
    }
  }

  return {
    active: batch.state === "running" || batch.state === "paused",
    state: batch.state,
    total: batch.items.length,
    completed,
    failed,
    skipped,
    queued,
    activeLessonTitle: activeItem?.title || "",
    activeSeq: activeItem?.seq || "",
    bytesReceived,
    totalBytes
  };
}
