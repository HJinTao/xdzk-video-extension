#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir, platform, tmpdir, cpus } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildLessonFileNames, compactLessonTitle, formatLessonSeq } from "../extension/lib/course-batch.js";
import { sanitizeName } from "../extension/lib/media.js";
import { channelRole } from "../extension/lib/player-prefs.js";

export const RESOLUTION_PRESETS = {
  "1080p": {
    width: 1920,
    height: 1080,
    leftWidth: 1344,
    leftInnerW: 1328,
    leftInnerH: 1064,
    rightWidth: 576,
    rightInnerW: 560,
    rightInnerH: 1064,
    pipWidth: 520,
    pipHeight: 292,
    pipMargin: 20,
    fontSizeSide: 24,
    fontSizeBottom: 34,
    sideSubMarginV: 96
  },
  "2k": {
    width: 2560,
    height: 1440,
    leftWidth: 1792,
    leftInnerW: 1776,
    leftInnerH: 1424,
    rightWidth: 768,
    rightInnerW: 752,
    rightInnerH: 1424,
    pipWidth: 700,
    pipHeight: 394,
    pipMargin: 24,
    fontSizeSide: 32,
    fontSizeBottom: 44,
    sideSubMarginV: 132
  },
  "4k": {
    width: 3840,
    height: 2160,
    leftWidth: 2688,
    leftInnerW: 2656,
    leftInnerH: 2128,
    rightWidth: 1152,
    rightInnerW: 1120,
    rightInnerH: 2128,
    pipWidth: 1040,
    pipHeight: 586,
    pipMargin: 36,
    fontSizeSide: 48,
    fontSizeBottom: 66,
    sideSubMarginV: 196
  }
};

export function printHelp() {
  console.log(`用法：
  npm run merge -- [选项] [课程下载目录]

示例：
  npm run merge -- --course "微机原理与系统设计"
  npm run merge -- ~/Downloads/西电智课/微机原理与系统设计
  npm run merge -- --course "微机原理与系统设计" --layout pip --resolution 2k
  npm run merge -- --course "微机原理与系统设计" -j 2
  npm run merge -- --course "微机原理与系统设计" --burn-subtitles --encoder x264

常用选项：
  -c, --course <课程名>       自动定位 ~/Downloads/西电智课/<课程名>
  -d, --dir <目录路径>        指定包含原片与 course-manifest.json 的课程目录
  -o, --output <输出目录>     成片输出目录（默认：<课程目录>/bilibili）
  -j, --jobs <并发数>         多进程并发合成课次数（默认：1；macOS 建议 -j 2 自动开启混合加速）
      --layout <side|pip>     画面布局：side 左主右副（默认） / pip 画中画
      --resolution <档位>     画布分辨率：2k（默认，2560×1440） / 1080p / 4k
      --audio <策略>          声音来源：auto（默认，自动择优选择人声完整且丢包少的音轨） / classroom / slide / muted
      --offset <秒>           手动指定副画面（教室）时间偏移（将跳过自动声纹对齐）
      --no-auto-sync          关闭双路音频自动声纹对齐与时钟漂移校准
      --encoder <编码器>      auto（单进程硬件加速；-j>=2 自动混合：1 路硬件 + 其余 CPU x264） / hybrid / hw / x264
      --preset <档位>         x264 速度档位（默认：veryfast，可选 superfast/veryfast/faster/fast/medium）
      --crf <数值>            x264 画质参数（默认：22，越小越清晰）
      --hw-quality <数值>     macOS 硬件编码质量 1-100（默认：65）
      --burn-subtitles        将字幕作为硬字幕烧录进画面（左主右副模式下置于右侧下方留白区）
      --no-subtitles          跳过字幕转换与烧录
      --lessons <范围>        仅合成指定课次序号，例如：1-5,8,12
      --delete-sources        每节成片校验无误后自动删除对应原片 MP4 以释放磁盘空间
      --force                 强制重新合成已存在的成片（默认自动断点跳过）
      --dry-run               仅打印将要执行的合成计划与 FFmpeg 命令，不实际转码
  -h, --help                  显示本帮助信息`);
}

export function parseLessonFilter(spec) {
  if (!spec) return null;
  const set = new Set();
  for (const part of String(spec).split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(trimmed);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      for (let i = Math.min(start, end); i <= Math.max(start, end); i += 1) set.add(i);
    } else if (/^\d+$/.test(trimmed)) {
      set.add(Number(trimmed));
    } else {
      throw new Error(`无效的 --lessons 范围参数：${trimmed}`);
    }
  }
  return set.size ? set : null;
}

export function parseMergeArgs(argv = []) {
  const options = {
    course: "",
    dir: "",
    output: "",
    layout: "side",
    resolution: "2k",
    audio: "auto",
    offset: undefined,
    autoSync: true,
    jobs: 1,
    encoder: "auto",
    x264Preset: "veryfast",
    crf: 22,
    hwQuality: 65,
    burnSubtitles: false,
    includeSubtitles: true,
    deleteSources: false,
    force: false,
    dryRun: false,
    lessons: null,
    help: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${arg} 缺少取值。`);
      i += 1;
      return argv[i];
    };
    if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg === "-c" || arg === "--course") options.course = nextValue();
    else if (arg === "-d" || arg === "--dir") options.dir = nextValue();
    else if (arg === "-o" || arg === "--output") options.output = nextValue();
    else if (arg === "--layout") {
      const val = nextValue().toLowerCase();
      if (!["side", "pip"].includes(val)) throw new Error(`不支持的布局 --layout ${val}（可选：side, pip）。`);
      options.layout = val;
    } else if (arg === "--resolution") {
      const val = nextValue().toLowerCase();
      if (!RESOLUTION_PRESETS[val]) throw new Error(`不支持的分辨率 --resolution ${val}（可选：1080p, 2k, 4k）。`);
      options.resolution = val;
    } else if (arg === "--audio") {
      const val = nextValue().toLowerCase();
      if (!["auto", "classroom", "slide", "muted"].includes(val)) {
        throw new Error(`不支持的音频策略 --audio ${val}（可选：auto, classroom, slide, muted）。`);
      }
      options.audio = val;
    } else if (arg === "--offset") {
      const val = Number(nextValue());
      if (!Number.isFinite(val) || Math.abs(val) > 86400) throw new Error("--offset 需要有效的秒数。");
      options.offset = val;
    } else if (arg === "--no-auto-sync") options.autoSync = false;
    else if (arg === "-j" || arg === "--jobs") {
      const val = Number(nextValue());
      if (!Number.isInteger(val) || val < 1 || val > 8) throw new Error("--jobs 取值应为 1–8 的整数。");
      options.jobs = val;
    } else if (arg === "--encoder") {
      const val = nextValue().toLowerCase();
      if (!["auto", "hybrid", "hw", "x264"].includes(val)) throw new Error(`不支持的编码器 --encoder ${val}（可选：auto, hybrid, hw, x264）。`);
      options.encoder = val;
    } else if (arg === "--preset") {
      const val = nextValue().toLowerCase();
      if (!["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow"].includes(val)) {
        throw new Error(`不支持的 --preset ${val}（可选：superfast, veryfast, faster, fast, medium）。`);
      }
      options.x264Preset = val;
    } else if (arg === "--crf") {
      const val = Number(nextValue());
      if (!Number.isFinite(val) || val < 0 || val > 51) throw new Error("--crf 取值范围应为 0–51。");
      options.crf = val;
    } else if (arg === "--hw-quality") {
      const val = Number(nextValue());
      if (!Number.isFinite(val) || val < 1 || val > 100) throw new Error("--hw-quality 取值范围应为 1–100。");
      options.hwQuality = Math.round(val);
    } else if (arg === "--burn-subtitles") options.burnSubtitles = true;
    else if (arg === "--no-subtitles") options.includeSubtitles = false;
    else if (arg === "--delete-sources") options.deleteSources = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--lessons") options.lessons = parseLessonFilter(nextValue());
    else if (arg.startsWith("-")) throw new Error(`未知选项：${arg}（使用 --help 查看说明）`);
    else if (!options.dir) options.dir = arg;
    else throw new Error(`多余的位置参数：${arg}`);
  }

  return options;
}

function parseTimestampMs(raw) {
  const match = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})$/.exec(raw.trim());
  if (!match) return null;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const millis = Number(match[4]);
  return (((hours * 60 + minutes) * 60) + seconds) * 1000 + millis;
}

function formatSrtTime(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor(clamped / 60_000) % 60;
  const seconds = Math.floor(clamped / 1000) % 60;
  const millis = clamped % 1000;
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(millis, 3)}`;
}

function formatAssTime(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor(clamped / 60_000) % 60;
  const seconds = Math.floor(clamped / 1000) % 60;
  const centis = Math.floor((clamped % 1000) / 10);
  return `${hours}:${pad(minutes)}:${pad(seconds)}.${pad(centis)}`;
}

function cleanCueLine(line) {
  return line
    .replace(/<v\s+[^>]*>/gi, "")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .trim();
}

export function parseVttCues(rawText, shiftSeconds = 0, rateScale = 1) {
  const normalized = String(rawText || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const blocks = normalized.split(/\n{2,}/);
  const shiftMs = Math.round((Number(shiftSeconds) || 0) * 1000);
  const scale = Number.isFinite(rateScale) && rateScale > 0 ? Number(rateScale) : 1;
  const cues = [];
  const timingRe = /^((?:\d+:)?\d{2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d+:)?\d{2}:\d{2}[.,]\d{3})(?:[ \t].*)?$/;

  for (const block of blocks) {
    const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\b|$)/i.test(lines[0])) continue;
    let timingIdx = lines.findIndex((line) => timingRe.test(line));
    if (timingIdx < 0) continue;
    const match = timingRe.exec(lines[timingIdx]);
    if (!match) continue;
    const startRaw = parseTimestampMs(match[1]);
    const endRaw = parseTimestampMs(match[2]);
    if (startRaw === null || endRaw === null) continue;
    const startMs = Math.max(0, Math.round((startRaw + shiftMs) / scale));
    const endMs = Math.round((endRaw + shiftMs) / scale);
    if (endMs <= startMs || endMs <= 0) continue;
    const textLines = lines.slice(timingIdx + 1).map(cleanCueLine).filter(Boolean);
    if (!textLines.length) continue;
    cues.push({ startMs, endMs, lines: textLines });
  }
  return cues;
}

export function vttToSrt(rawText, shiftSeconds = 0, rateScale = 1) {
  const cues = parseVttCues(rawText, shiftSeconds, rateScale);
  if (!cues.length) return "";
  return cues
    .map((cue, idx) => `${idx + 1}\n${formatSrtTime(cue.startMs)} --> ${formatSrtTime(cue.endMs)}\n${cue.lines.join("\n")}`)
    .join("\n\n") + "\n";
}

export function cuesToAss(cues, { layout = "side", preset = RESOLUTION_PRESETS["2k"], singleStream = false } = {}) {
  const useSideBox = layout === "side" && !singleStream;
  const fontSize = useSideBox ? preset.fontSizeSide : preset.fontSizeBottom;
  const marginL = useSideBox ? preset.leftWidth + 16 : Math.round(preset.width * 0.08);
  const marginR = useSideBox ? 16 : Math.round(preset.width * 0.08);
  const marginV = useSideBox ? preset.sideSubMarginV : Math.round(preset.height * 0.045);

  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${preset.width}`,
    `PlayResY: ${preset.height}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,PingFang SC,${fontSize},&H00FFFFFF,&H000000FF,&H00141B24,&H80000000,0,0,0,0,100,100,0,0,1,2.2,0.8,2,${marginL},${marginR},${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"
  ];

  const events = cues.map((cue) => {
    const escaped = cue.lines
      .map((line) => line.replace(/\\/g, "\\\\").replace(/\{/g, "\\{").replace(/\}/g, "\\}"))
      .join("\\N");
    return `Dialogue: 0,${formatAssTime(cue.startMs)},${formatAssTime(cue.endMs)},Default,,0,0,0,,${escaped}`;
  });

  return [...header, ...events, ""].join("\n");
}

function expandHome(pathStr) {
  return pathStr.startsWith("~/") ? join(homedir(), pathStr.slice(2)) : pathStr;
}

export async function resolveCourseDirectory({ dir = "", course = "", baseDownloadsDir = join(homedir(), "Downloads", "西电智课") } = {}) {
  if (dir) {
    const target = resolve(expandHome(dir));
    if (!existsSync(target)) throw new Error(`找不到指定的课程目录：${target}`);
    return target;
  }
  if (course) {
    const safe = sanitizeName(course, "", 60);
    const candidates = [join(baseDownloadsDir, course), safe ? join(baseDownloadsDir, safe) : ""].filter(Boolean);
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    throw new Error(`在 ${baseDownloadsDir} 下找不到课程「${course}」。请确认已在扩展中完成下载，或用 --dir 指定路径。`);
  }
  if (!existsSync(baseDownloadsDir)) {
    throw new Error(`未找到默认下载目录 ${baseDownloadsDir}，请通过 --course 或 --dir 指定路径。`);
  }
  const entries = (await readdir(baseDownloadsDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."));
  if (entries.length === 1) return join(baseDownloadsDir, entries[0].name);
  if (!entries.length) throw new Error(`目录 ${baseDownloadsDir} 下还没有任何课程文件夹。`);
  const names = entries.map((entry) => `  - ${entry.name}`).join("\n");
  throw new Error(`检测到多个课程文件夹，请使用 --course "<课程名>" 指定其一：\n${names}`);
}

function assignDiscoveredStreams(files) {
  let slide = "";
  let classroom = "";
  const others = [];
  for (const item of files) {
    const role = channelRole(item.label);
    if (role === "slide" && !slide) slide = item.file;
    else if (role === "classroom" && !classroom) classroom = item.file;
    else others.push(item.file);
  }
  for (const fallback of others) {
    if (!slide) slide = fallback;
    else if (!classroom) classroom = fallback;
  }
  return { slide, classroom };
}

export async function discoverCourseTasks(courseDir) {
  const resolvedDir = resolve(courseDir);
  const manifestPath = join(resolvedDir, "course-manifest.json");
  let courseTitle = sanitizeName(basename(resolvedDir), "课程录播", 60);
  let preferences = { audioMode: "channel", audioRole: "classroom", offsetSeconds: 0 };
  const tasks = [];
  const usedFiles = new Set();

  if (existsSync(manifestPath)) {
    const raw = JSON.parse(await readFile(manifestPath, "utf8"));
    if (raw?.courseTitle) courseTitle = sanitizeName(raw.courseTitle, courseTitle, 60);
    if (raw?.preferences && typeof raw.preferences === "object") {
      preferences = {
        audioMode: raw.preferences.audioMode === "muted" ? "muted" : "channel",
        audioRole: raw.preferences.audioRole === "slide" ? "slide" : "classroom",
        offsetSeconds: Number.isFinite(Number(raw.preferences.offsetSeconds)) ? Number(raw.preferences.offsetSeconds) : 0
      };
    }
    const totalLessons = Number(raw?.totalLessons) || (raw?.lessons?.length || 1);
    for (const lesson of raw?.lessons || []) {
      const slideRel = lesson?.files?.slide || "";
      const classroomRel = lesson?.files?.classroom || "";
      const fallbackStreams = !slideRel && !classroomRel && Array.isArray(lesson?.streams) ? lesson.streams : [];
      const fallbackSlideRel = fallbackStreams[0]?.file || "";
      const fallbackClassroomRel = fallbackStreams[1]?.file || "";
      const subRel = lesson?.files?.subtitle || "";

      const slidePath = slideRel && existsSync(join(resolvedDir, slideRel)) ? join(resolvedDir, slideRel) : "";
      const classroomPath = classroomRel && existsSync(join(resolvedDir, classroomRel)) ? join(resolvedDir, classroomRel) : "";
      const fallbackSlidePath = !slidePath && fallbackSlideRel && existsSync(join(resolvedDir, fallbackSlideRel))
        ? join(resolvedDir, fallbackSlideRel)
        : "";
      const fallbackClassroomPath = !classroomPath && fallbackClassroomRel && existsSync(join(resolvedDir, fallbackClassroomRel))
        ? join(resolvedDir, fallbackClassroomRel)
        : "";
      const finalSlide = slidePath || fallbackSlidePath;
      const finalClassroom = classroomPath || fallbackClassroomPath;
      const subtitlePath = subRel && existsSync(join(resolvedDir, subRel)) ? join(resolvedDir, subRel) : "";

      if (!finalSlide && !finalClassroom) continue;
      if (finalSlide) usedFiles.add(basename(finalSlide));
      if (finalClassroom) usedFiles.add(basename(finalClassroom));
      if (subtitlePath) usedFiles.add(basename(subtitlePath));

      const names = buildLessonFileNames({
        courseTitle,
        index: lesson.index || tasks.length + 1,
        totalLessons,
        title: lesson.title || lesson.lessonSlug || ""
      });
      tasks.push({
        index: Number(lesson.index) || tasks.length + 1,
        seq: lesson.seq || names.seq,
        title: lesson.title || names.lessonSlug,
        outputStem: lesson.outputStem || names.outputStem,
        slidePath: finalSlide,
        classroomPath: finalClassroom,
        subtitlePath
      });
    }
  }

  const entries = (await readdir(resolvedDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && !usedFiles.has(entry.name));

  // Pattern A: batch-downloaded filenames (e.g. 01_第1周_周一_第1-2节_课件.mp4)
  const batchGroups = new Map();
  // Pattern B: single-lesson popup filenames (e.g. 2026-09-07_08-30_01_课件.mp4)
  const legacyGroups = new Map();

  for (const entry of entries) {
    const ext = extname(entry.name).toLowerCase();
    if (ext !== ".mp4" && ext !== ".vtt" && ext !== ".srt") continue;

    const legacyMatch = ext === ".mp4"
      ? /^(\d{4}-\d{2}-\d{2}(?:_\d{2}-\d{2})?)_(\d{2})_(.+)\.mp4$/i.exec(entry.name)
      : null;
    if (legacyMatch) {
      const prefix = legacyMatch[1];
      const ordinal = Number(legacyMatch[2]);
      const label = legacyMatch[3];
      if (!legacyGroups.has(prefix)) legacyGroups.set(prefix, { prefix, files: [], subtitle: "" });
      legacyGroups.get(prefix).files.push({ ordinal, label, file: join(resolvedDir, entry.name) });
      continue;
    }

    if (ext === ".mp4") {
      const batchMatch = /^(\d{2,4})_(.+)_(课件|教室|单画面|画面_?\d+)\.mp4$/i.exec(entry.name)
        || /^(\d{2,4})_(.+)_([^_]+)\.mp4$/i.exec(entry.name);
      if (batchMatch) {
        const index = Number(batchMatch[1]);
        const slug = batchMatch[2];
        const label = batchMatch[3];
        const key = `${batchMatch[1]}_${slug}`;
        if (!batchGroups.has(key)) batchGroups.set(key, { index, seq: batchMatch[1], slug, files: [], subtitle: "" });
        batchGroups.get(key).files.push({ ordinal: batchGroups.get(key).files.length + 1, label, file: join(resolvedDir, entry.name) });
      }
    } else {
      const subMatch = /^(\d{2,4})_(.+)\.(?:vtt|srt)$/i.exec(entry.name);
      if (subMatch) {
        const key = `${subMatch[1]}_${subMatch[2]}`;
        if (!batchGroups.has(key)) batchGroups.set(key, { index: Number(subMatch[1]), seq: subMatch[1], slug: subMatch[2], files: [], subtitle: "" });
        if (!batchGroups.get(key).subtitle || ext === ".vtt") {
          batchGroups.get(key).subtitle = join(resolvedDir, entry.name);
        }
      }
    }
  }

  const sortedBatch = [...batchGroups.values()]
    .filter((group) => group.files.length > 0)
    .sort((a, b) => a.index - b.index);
  for (const group of sortedBatch) {
    const { slide, classroom } = assignDiscoveredStreams(group.files);
    const courseSlug = courseTitle.replace(/\s+/g, "_");
    tasks.push({
      index: group.index,
      seq: group.seq,
      title: group.slug,
      outputStem: `${group.seq}_${courseSlug}_${compactLessonTitle(group.slug)}`,
      slidePath: slide,
      classroomPath: classroom,
      subtitlePath: group.subtitle
    });
  }

  const sortedLegacy = [...legacyGroups.values()].sort((a, b) => a.prefix.localeCompare(b.prefix));
  const baseIdx = tasks.length;
  const totalLegacy = baseIdx + sortedLegacy.length;
  sortedLegacy.forEach((group, offsetIdx) => {
    group.files.sort((a, b) => a.ordinal - b.ordinal);
    const { slide, classroom } = assignDiscoveredStreams(group.files);
    const index = baseIdx + offsetIdx + 1;
    const seq = formatLessonSeq(index, totalLegacy);
    const courseSlug = courseTitle.replace(/\s+/g, "_");
    tasks.push({
      index,
      seq,
      title: group.prefix,
      outputStem: `${seq}_${courseSlug}_${group.prefix}`,
      slidePath: slide,
      classroomPath: classroom,
      subtitlePath: ""
    });
  });

  tasks.sort((a, b) => a.index - b.index);
  return { courseDir: resolvedDir, courseTitle, preferences, tasks };
}

export function resolveBinary(name) {
  const candidates = [
    `/opt/homebrew/opt/ffmpeg-full/bin/${name}`,
    `/usr/local/opt/ffmpeg-full/bin/${name}`,
    name,
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`
  ];
  for (const candidate of candidates) {
    const res = spawnSync(candidate, ["-version"], { encoding: "utf8" });
    if (res.status === 0) return candidate;
  }
  return "";
}

const MAC_SUB_RENDER_SWIFT = `
import AppKit
import Foundation

struct CueInput: Decodable {
  let file: String
  let text: String
}
struct RenderJob: Decodable {
  let width: Int
  let height: Int
  let fontSize: Double
  let alignTop: Bool
  let blankFile: String
  let cues: [CueInput]
}

func makeRep(w: Int, h: Int) -> NSBitmapImageRep {
  return NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: w,
    pixelsHigh: h,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: w * 4,
    bitsPerPixel: 32
  )!
}

func savePng(_ rep: NSBitmapImageRep, to path: String) throws {
  guard let data = rep.representation(using: .png, properties: [:]) else {
    throw NSError(domain: "xdzk", code: 1)
  }
  try data.write(to: URL(fileURLWithPath: path))
}

let jsonPath = CommandLine.arguments[1]
let raw = try Data(contentsOf: URL(fileURLWithPath: jsonPath))
let job = try JSONDecoder().decode(RenderJob.self, from: raw)

let blank = makeRep(w: job.width, h: job.height)
try savePng(blank, to: job.blankFile)

let para = NSMutableParagraphStyle()
para.alignment = .center
para.lineBreakMode = .byWordWrapping
para.lineSpacing = CGFloat(max(2.0, job.fontSize * 0.16))

let font = NSFont(name: "PingFangSC-Medium", size: CGFloat(job.fontSize))
  ?? NSFont.systemFont(ofSize: CGFloat(job.fontSize), weight: .medium)

let attrs: [NSAttributedString.Key: Any] = [
  .font: font,
  .foregroundColor: NSColor.white,
  .paragraphStyle: para
]

let maxTextW = CGFloat(max(80, job.width - 36))
for item in job.cues {
  let rep = makeRep(w: job.width, h: job.height)
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  let nsText = item.text as NSString
  let bounds = nsText.boundingRect(
    with: NSSize(width: maxTextW, height: CGFloat(job.height - 24)),
    options: [.usesLineFragmentOrigin, .usesFontLeading],
    attributes: attrs
  )
  let textW = ceil(min(maxTextW, bounds.width))
  let textH = ceil(min(CGFloat(job.height - 24), bounds.height))
  let padX: CGFloat = 14
  let padY: CGFloat = 8
  let boxW = textW + padX * 2
  let boxH = textH + padY * 2
  let boxX = floor((CGFloat(job.width) - boxW) / 2.0)
  let boxY = job.alignTop
    ? floor(CGFloat(job.height) - boxH - 12.0)
    : floor(12.0)
  let bgRect = NSRect(x: boxX, y: boxY, width: boxW, height: boxH)
  NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.14, alpha: 0.80).setFill()
  NSBezierPath(roundedRect: bgRect, xRadius: 8, yRadius: 8).fill()
  let textRect = NSRect(x: boxX + padX, y: boxY + padY, width: textW, height: textH)
  nsText.draw(with: textRect, options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: attrs)
  NSGraphicsContext.restoreGraphicsState()
  try savePng(rep, to: item.file)
}
`;

let macSubCompilerPromise = null;

async function ensureMacSubRenderer(workDir) {
  const binPath = join(tmpdir(), "xdzk-sub-renderer-v1");
  if (existsSync(binPath)) return binPath;
  if (!macSubCompilerPromise) {
    macSubCompilerPromise = (async () => {
      if (existsSync(binPath)) return binPath;
      const srcPath = join(workDir, `render-${randomUUID()}.swift`);
      const tmpBin = `${binPath}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(srcPath, MAC_SUB_RENDER_SWIFT, "utf8");
      const compiled = spawnSync("/usr/bin/swiftc", ["-O", srcPath, "-o", tmpBin], { encoding: "utf8" });
      if (compiled.status !== 0) {
        await rm(tmpBin, { force: true });
        throw new Error(`编译字幕渲染器失败：${compiled.stderr || "未知错误"}`);
      }
      try {
        await rename(tmpBin, binPath);
      } catch {
        if (!existsSync(binPath)) {
          await rm(tmpBin, { force: true });
          throw new Error("安装字幕渲染器失败。");
        }
        await rm(tmpBin, { force: true });
      }
      return binPath;
    })().finally(() => {
      macSubCompilerPromise = null;
    });
  }
  return macSubCompilerPromise;
}

async function buildMacSubtitleOverlay(cues, { layout = "side", preset = RESOLUTION_PRESETS["2k"], singleStream = false } = {}) {
  const workDir = join(tmpdir(), `xdzk-macsub-${randomUUID()}`);
  await mkdir(workDir, { recursive: true });

  const useSideBox = layout === "side" && !singleStream;
  let boxW, boxH, overlayX, overlayY, fontSize, alignTop;
  if (useSideBox) {
    // Classroom 16:9 frame sits vertically centered in right column; place subtitles right below it.
    const classroomH = Math.round((preset.rightInnerW * 9) / 16);
    const classroomBottom = Math.round((preset.height + classroomH) / 2);
    overlayX = preset.leftWidth + 12;
    overlayY = classroomBottom + 18;
    boxW = preset.rightWidth - 24;
    boxH = Math.max(120, preset.height - overlayY - 16);
    fontSize = preset.fontSizeSide;
    alignTop = true;
  } else {
    boxW = Math.round(preset.width * 0.82);
    boxH = Math.round(preset.height * 0.22);
    overlayX = Math.round((preset.width - boxW) / 2);
    overlayY = preset.height - boxH - Math.round(preset.height * 0.035);
    fontSize = preset.fontSizeBottom;
    alignTop = false;
  }
  if (boxW % 2 !== 0) boxW -= 1;
  if (boxH % 2 !== 0) boxH -= 1;

  const blankFile = join(workDir, "blank.png");
  const renderItems = [];
  const concatLines = ["ffconcat version 1.0"];
  let cursorMs = 0;

  for (let i = 0; i < cues.length; i += 1) {
    const startMs = Math.max(cursorMs, cues[i].startMs);
    const endMs = cues[i].endMs;
    if (endMs - startMs < 30) continue;
    if (startMs > cursorMs) {
      concatLines.push(`file '${blankFile.replace(/'/g, "'\\''")}'`);
      concatLines.push(`duration ${((startMs - cursorMs) / 1000).toFixed(3)}`);
    }
    const cuePng = join(workDir, `cue_${String(i).padStart(5, "0")}.png`);
    renderItems.push({ file: cuePng, text: cues[i].lines.join("\n") });
    concatLines.push(`file '${cuePng.replace(/'/g, "'\\''")}'`);
    concatLines.push(`duration ${((endMs - startMs) / 1000).toFixed(3)}`);
    cursorMs = endMs;
  }

  if (!renderItems.length) {
    await rm(workDir, { recursive: true, force: true });
    return null;
  }

  let binPath;
  try {
    binPath = await ensureMacSubRenderer(workDir);
  } catch (err) {
    await rm(workDir, { recursive: true, force: true });
    throw err;
  }

  concatLines.push(`file '${blankFile.replace(/'/g, "'\\''")}'`);
  concatLines.push("duration 0.100");
  concatLines.push(`file '${blankFile.replace(/'/g, "'\\''")}'`);

  const jobJsonPath = join(workDir, "job.json");
  await writeFile(jobJsonPath, JSON.stringify({
    width: boxW,
    height: boxH,
    fontSize,
    alignTop,
    blankFile,
    cues: renderItems
  }), "utf8");

  const rendered = spawnSync(binPath, [jobJsonPath], { encoding: "utf8" });
  if (rendered.status !== 0) {
    await rm(workDir, { recursive: true, force: true });
    throw new Error(`渲染硬字幕图层失败：${rendered.stderr || "未知错误"}`);
  }

  const concatPath = join(workDir, "subtitles.ffconcat");
  await writeFile(concatPath, concatLines.join("\n") + "\n", "utf8");
  return { workDir, concatPath, x: overlayX, y: overlayY };
}

export function detectFfmpegCapabilities({ ffmpegBin = "", ffprobeBin = "" } = {}) {
  const resolvedProbe = ffprobeBin || resolveBinary("ffprobe");
  if (!resolvedProbe) {
    throw new Error("未检测到 ffprobe。请先安装 FFmpeg（macOS：brew install ffmpeg）。");
  }
  const resolvedFfmpeg = ffmpegBin || resolveBinary("ffmpeg");
  if (!resolvedFfmpeg) {
    throw new Error("未检测到 ffmpeg。请先安装 FFmpeg（macOS：brew install ffmpeg）。");
  }
  const encCheck = spawnSync(resolvedFfmpeg, ["-hide_banner", "-encoders"], { encoding: "utf8" });
  const encodersText = encCheck.stdout || "";
  const filtersCheck = spawnSync(resolvedFfmpeg, ["-hide_banner", "-filters"], { encoding: "utf8" });
  const filtersText = filtersCheck.stdout || "";

  return {
    ffmpegBin: resolvedFfmpeg,
    ffprobeBin: resolvedProbe,
    hasVideotoolbox: platform() === "darwin" && /\bh264_videotoolbox\b/.test(encodersText),
    hasLibx264: /\blibx264\b/.test(encodersText),
    hasAssFilter: /\bass\b/.test(filtersText),
    hasMacSubRenderer: platform() === "darwin" && existsSync("/usr/bin/swiftc")
  };
}

export function probeMediaFile(filePath, ffprobeBin = "") {
  if (!filePath) return null;
  const bin = ffprobeBin || resolveBinary("ffprobe") || "ffprobe";
  const res = spawnSync(bin, [
    "-v", "error",
    "-show_entries", "stream=codec_type,sample_rate,nb_frames,duration:format=duration",
    "-of", "json",
    filePath
  ], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`媒体文件损坏或无法解析：${filePath}`);
  const parsed = JSON.parse(res.stdout || "{}");
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  const audioStream = streams.find((s) => s.codec_type === "audio");
  const hasVideo = !!videoStream;
  const hasAudio = !!audioStream;
  const duration = Number(parsed.format?.duration) || 0;
  const videoDuration = Number(videoStream?.duration) || duration;
  const audioDuration = Number(audioStream?.duration) || 0;
  const audioSampleRate = Number(audioStream?.sample_rate) || 0;
  const audioNbFrames = Number(audioStream?.nb_frames) || 0;
  const audioIdealDuration = (audioSampleRate > 0 && audioNbFrames > 0)
    ? (audioNbFrames * 1024) / audioSampleRate
    : 0;
  const audioDrift = (audioDuration > 0 && audioIdealDuration > 0)
    ? Math.abs(audioDuration - audioIdealDuration)
    : 0;
  if (!hasVideo) throw new Error(`文件中未找到有效视频轨：${filePath}`);
  return {
    hasVideo,
    hasAudio,
    duration,
    videoDuration,
    audioDuration,
    audioSampleRate,
    audioNbFrames,
    audioDrift
  };
}

const SYNC_SAMPLE_RATE = 4000;
const SYNC_BIN_SAMPLES = 80; // 20ms per envelope bin
const SILENCE_RMS_THRESHOLD = 0.0005;

function extractAudioEnvelope(filePath, startSec, durSec, ffmpegBin) {
  const res = spawnSync(ffmpegBin, [
    "-v", "error",
    "-ss", String(Math.max(0, startSec)),
    "-t", String(Math.max(1, durSec)),
    "-i", filePath,
    "-vn",
    "-af", "aresample=async=1000:min_hard_comp=0.100:first_pts=0",
    "-ac", "1",
    "-ar", String(SYNC_SAMPLE_RATE),
    "-f", "s16le",
    "pipe:1"
  ], { maxBuffer: 24 * 1024 * 1024 });
  if (res.status !== 0 || !res.stdout?.length) return { env: new Float32Array(0), rms: 0 };
  const buf = res.stdout;
  const sampleCount = Math.floor(buf.length / 2);
  if (sampleCount < SYNC_BIN_SAMPLES * 10) return { env: new Float32Array(0), rms: 0 };
  const binCount = Math.floor(sampleCount / SYNC_BIN_SAMPLES);
  const env = new Float32Array(binCount);
  let sumSq = 0;
  for (let i = 0; i < binCount; i += 1) {
    let acc = 0;
    const base = i * SYNC_BIN_SAMPLES;
    for (let j = 0; j < SYNC_BIN_SAMPLES; j += 1) {
      const sample = buf.readInt16LE((base + j) * 2) / 32768;
      acc += Math.abs(sample);
      sumSq += sample * sample;
    }
    env[i] = acc / SYNC_BIN_SAMPLES;
  }
  return { env, rms: Math.sqrt(sumSq / (binCount * SYNC_BIN_SAMPLES)) };
}

export function estimateEnvelopeLag(envA, envB, maxLagSec = 20) {
  if (!envA?.length || !envB?.length) return { lagSec: 0, corr: 0 };
  const binSec = SYNC_BIN_SAMPLES / SYNC_SAMPLE_RATE;
  const maxLagBins = Math.min(Math.floor(maxLagSec / binSec), Math.floor(Math.min(envA.length, envB.length) / 3));
  let bestLag = 0;
  let bestCorr = -1;
  for (let lag = -maxLagBins; lag <= maxLagBins; lag += 1) {
    const start = Math.max(0, -lag);
    const end = Math.min(envA.length, envB.length - lag);
    if (end - start < 25) continue;
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = start; i < end; i += 1) {
      const va = envA[i];
      const vb = envB[i + lag];
      dot += va * vb;
      na += va * va;
      nb += vb * vb;
    }
    const corr = na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  return {
    lagSec: Number((bestLag * binSec).toFixed(3)),
    corr: Number(Math.max(0, bestCorr).toFixed(4))
  };
}

export function detectDualStreamSync(slidePath, classroomPath, slideProbe, classroomProbe, ffmpegBin = "ffmpeg") {
  const empty = { synced: false, offsetSeconds: 0, clockSlope: 0, corr1: 0, corr2: 0, slideRms: null, classroomRms: null };
  if (!slidePath || !classroomPath || !slideProbe?.hasAudio || !classroomProbe?.hasAudio) return empty;
  const minDur = Math.min(slideProbe.duration || 0, classroomProbe.duration || 0);
  if (minDur < 15) return empty;

  const winDur = Math.min(90, Math.max(12, Math.floor(minDur * 0.25)));
  const t1 = minDur < 120 ? 0 : Math.min(600, Math.floor(minDur * 0.18));
  const w1Slide = extractAudioEnvelope(slidePath, t1, winDur, ffmpegBin);
  const w1Room = extractAudioEnvelope(classroomPath, t1, winDur, ffmpegBin);

  let slideRms = w1Slide.rms;
  let classroomRms = w1Room.rms;
  if (slideRms < SILENCE_RMS_THRESHOLD || classroomRms < SILENCE_RMS_THRESHOLD) {
    return { ...empty, slideRms, classroomRms };
  }

  const m1 = estimateEnvelopeLag(w1Slide.env, w1Room.env, 20);
  if (minDur < 300) {
    return m1.corr >= 0.55
      ? { synced: true, offsetSeconds: m1.lagSec, clockSlope: 0, corr1: m1.corr, corr2: 0, slideRms, classroomRms }
      : { ...empty, corr1: m1.corr, slideRms, classroomRms };
  }

  const t2 = Math.min(Math.floor(minDur) - winDur - 10, Math.max(t1 + 120, Math.floor(minDur * 0.72)));
  if (t2 <= t1 + 60) {
    return m1.corr >= 0.55
      ? { synced: true, offsetSeconds: m1.lagSec, clockSlope: 0, corr1: m1.corr, corr2: 0, slideRms, classroomRms }
      : { ...empty, corr1: m1.corr, slideRms, classroomRms };
  }

  const w2Slide = extractAudioEnvelope(slidePath, t2, winDur, ffmpegBin);
  const w2Room = extractAudioEnvelope(classroomPath, t2, winDur, ffmpegBin);
  slideRms = Math.max(slideRms, w2Slide.rms);
  classroomRms = Math.max(classroomRms, w2Room.rms);
  const m2 = estimateEnvelopeLag(w2Slide.env, w2Room.env, 20);

  if (m1.corr >= 0.5 && m2.corr >= 0.5) {
    const rawSlope = (m2.lagSec - m1.lagSec) / (t2 - t1);
    if (Math.abs(rawSlope) <= 0.02) {
      const clockSlope = Math.abs(rawSlope) >= 0.0002 ? rawSlope : 0;
      const offset0 = clockSlope ? (m1.lagSec - clockSlope * t1) : ((m1.lagSec + m2.lagSec) / 2);
      return {
        synced: true,
        offsetSeconds: Number(offset0.toFixed(3)),
        clockSlope: Number(clockSlope.toFixed(7)),
        corr1: m1.corr,
        corr2: m2.corr,
        slideRms,
        classroomRms
      };
    }
  }

  const best = m1.corr >= m2.corr ? m1 : m2;
  if (best.corr >= 0.55) {
    return {
      synced: true,
      offsetSeconds: best.lagSec,
      clockSlope: 0,
      corr1: m1.corr,
      corr2: m2.corr,
      slideRms,
      classroomRms
    };
  }
  return { ...empty, corr1: m1.corr, corr2: m2.corr, slideRms, classroomRms };
}

export function chooseBestAudioTrack({
  audioOption = "auto",
  prefAudioMode = "channel",
  prefAudioRole = "classroom",
  slideProbe = null,
  classroomProbe = null,
  slideRms = null,
  classroomRms = null
} = {}) {
  if (audioOption === "muted" || (audioOption === "auto" && prefAudioMode === "muted")) return "muted";
  if (audioOption === "slide" || audioOption === "classroom") return audioOption;

  const hasSlide = !!slideProbe?.hasAudio;
  const hasRoom = !!classroomProbe?.hasAudio;
  if (hasSlide && !hasRoom) return "slide";
  if (hasRoom && !hasSlide) return "classroom";
  if (!hasSlide && !hasRoom) return "muted";

  if (typeof slideRms === "number" && typeof classroomRms === "number") {
    const slideSilent = slideRms < SILENCE_RMS_THRESHOLD;
    const roomSilent = classroomRms < SILENCE_RMS_THRESHOLD;
    if (slideSilent && !roomSilent) return "classroom";
    if (roomSilent && !slideSilent) return "slide";
  }

  const slideDrift = Number(slideProbe?.audioDrift) || 0;
  const roomDrift = Number(classroomProbe?.audioDrift) || 0;
  const preferred = prefAudioRole === "slide" ? "slide" : "classroom";
  if (preferred === "classroom" && slideDrift + 0.5 < roomDrift) return "slide";
  if (preferred === "slide" && roomDrift + 0.5 < slideDrift) return "classroom";
  return preferred;
}

export function resolveWorkerEncoders({ encoder = "auto", jobs = 1, hasVideotoolbox = false } = {}) {
  const count = Math.max(1, Math.min(8, Math.floor(Number(jobs) || 1)));
  if (encoder === "hw") return Array(count).fill("hw");
  if (encoder === "x264") return Array(count).fill("x264");
  if (encoder === "hybrid" || (encoder === "auto" && count >= 2 && hasVideotoolbox)) {
    const slots = [];
    for (let i = 0; i < count; i += 1) slots.push(i === 0 && hasVideotoolbox ? "hw" : "x264");
    return slots;
  }
  return Array(count).fill(hasVideotoolbox ? "hw" : "x264");
}

export function buildFfmpegArgs({
  slidePath = "",
  classroomPath = "",
  slideProbe = { hasVideo: true, hasAudio: false, duration: 0 },
  classroomProbe = { hasVideo: true, hasAudio: true, duration: 0 },
  assSubtitlePath = "",
  subtitleOverlay = null,
  outputPath,
  layout = "side",
  resolution = "2k",
  audioChoice = "classroom",
  offsetSeconds = 0,
  clockSlope = 0,
  useHardwareEncoder = false,
  x264Preset = "veryfast",
  x264Threads = 0,
  crf = 22,
  hwQuality = 65
}) {
  const preset = RESOLUTION_PRESETS[resolution] || RESOLUTION_PRESETS["2k"];
  const dual = !!(slidePath && classroomPath);
  const singlePath = slidePath || classroomPath;
  const singleProbe = slidePath ? slideProbe : classroomProbe;
  const offset = dual && Number.isFinite(offsetSeconds) ? Number(offsetSeconds) : 0;
  const slope = dual && Number.isFinite(clockSlope) && Math.abs(clockSlope) <= 0.02 ? Number(clockSlope) : 0;

  const args = ["-y", "-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-nostats"];

  if (dual) {
    // -reinit_filter 0 prevents mid-stream projector resolution switches from resetting
    // filtergraph timestamps and freezing the tail of the merged video.
    args.push("-reinit_filter", "0");
    if (offset < 0) args.push("-ss", String(Math.abs(offset)));
    args.push("-i", slidePath);

    args.push("-reinit_filter", "0");
    if (offset > 0) args.push("-ss", String(offset));
    args.push("-i", classroomPath);
  } else {
    args.push("-reinit_filter", "0", "-i", singlePath);
  }

  let subOverlayInputIndex = -1;
  if (subtitleOverlay?.concatPath) {
    subOverlayInputIndex = dual ? 2 : 1;
    args.push("-f", "concat", "-safe", "0", "-i", subtitleOverlay.concatPath);
  }

  let audioInputIndex = -1;
  if (audioChoice !== "muted") {
    if (dual) {
      const preferred = audioChoice === "slide" ? 0 : 1;
      const fallback = 1 - preferred;
      const probes = [slideProbe, classroomProbe];
      if (probes[preferred]?.hasAudio) audioInputIndex = preferred;
      else if (probes[fallback]?.hasAudio) audioInputIndex = fallback;
    } else if (singleProbe?.hasAudio) {
      audioInputIndex = 0;
    }
  }

  // Keep the chosen audio stream's video on its native clock; apply stateless PTS rate matching
  // to the peer video stream when inter-camera clock drift is detected.
  let slidePtsFilter = "";
  let roomPtsFilter = "";
  if (dual && Math.abs(slope) >= 0.0002) {
    const rate = 1 + slope;
    if (audioInputIndex === 0) {
      roomPtsFilter = `,setpts=PTS/${rate.toFixed(7)}`;
    } else {
      slidePtsFilter = `,setpts=PTS*${rate.toFixed(7)}`;
    }
  }

  const filterParts = [];
  if (dual) {
    if (layout === "pip") {
      filterParts.push(
        `[0:v]scale=${preset.width}:${preset.height}:force_original_aspect_ratio=decrease:eval=frame:in_range=full:out_range=tv,pad=${preset.width}:${preset.height}:(ow-iw)/2:(oh-ih)/2:color=#121212:eval=frame,setsar=1,format=yuv420p${slidePtsFilter}[main]`,
        `[1:v]scale=${preset.pipWidth}:${preset.pipHeight}:force_original_aspect_ratio=decrease:eval=frame:in_range=full:out_range=tv,pad=${preset.pipWidth}:${preset.pipHeight}:(ow-iw)/2:(oh-ih)/2:color=#121212:eval=frame,setsar=1,format=yuv420p${roomPtsFilter}[pip]`,
        `[main][pip]overlay=W-w-${preset.pipMargin}:${preset.pipMargin}:eof_action=pass:shortest=0[composed]`
      );
    } else {
      filterParts.push(
        `[0:v]scale=${preset.leftInnerW}:${preset.leftInnerH}:force_original_aspect_ratio=decrease:eval=frame:in_range=full:out_range=tv,pad=${preset.leftWidth}:${preset.height}:(ow-iw)/2:(oh-ih)/2:color=#121212:eval=frame,setsar=1,format=yuv420p${slidePtsFilter}[left]`,
        `[1:v]scale=${preset.rightInnerW}:${preset.rightInnerH}:force_original_aspect_ratio=decrease:eval=frame:in_range=full:out_range=tv,pad=${preset.rightWidth}:${preset.height}:(ow-iw)/2:(oh-ih)/2:color=#121212:eval=frame,setsar=1,format=yuv420p${roomPtsFilter}[right]`,
        `[left][right]hstack=inputs=2:shortest=0[composed]`
      );
    }
  } else {
    filterParts.push(
      `[0:v]scale=${preset.width}:${preset.height}:force_original_aspect_ratio=decrease:eval=frame:in_range=full:out_range=tv,pad=${preset.width}:${preset.height}:(ow-iw)/2:(oh-ih)/2:color=#121212:eval=frame,setsar=1,format=yuv420p[composed]`
    );
  }

  let finalVideoLabel = "[composed]";
  if (assSubtitlePath) {
    const escapedAss = assSubtitlePath.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "'\\\\\\''");
    filterParts.push(`[composed]ass=filename='${escapedAss}'[vout]`);
    finalVideoLabel = "[vout]";
  } else if (subOverlayInputIndex >= 0 && subtitleOverlay?.concatPath) {
    filterParts.push(`[composed][${subOverlayInputIndex}:v]overlay=${subtitleOverlay.x}:${subtitleOverlay.y}:eof_action=pass:shortest=0[vout]`);
    finalVideoLabel = "[vout]";
  }

  args.push("-filter_complex", filterParts.join(";"));
  args.push("-map", finalVideoLabel);
  if (audioInputIndex >= 0) {
    args.push("-map", `${audioInputIndex}:a:0`);
  }

  if (useHardwareEncoder) {
    args.push("-c:v", "h264_videotoolbox", "-q:v", String(hwQuality), "-allow_sw", "1");
  } else {
    args.push("-c:v", "libx264", "-crf", String(crf), "-preset", x264Preset);
    if (Number.isInteger(x264Threads) && x264Threads > 0) args.push("-threads", String(x264Threads));
  }
  args.push(
    "-pix_fmt", "yuv420p",
    "-r", "25",
    "-g", "125",
    "-color_range", "tv",
    "-colorspace", "bt709",
    "-color_trc", "bt709",
    "-color_primaries", "bt709"
  );

  if (audioInputIndex >= 0) {
    // Keep audio filtergraph independent of video filter_complex and fill dropped AAC packet gaps.
    args.push("-af", "aresample=async=1000:min_hard_comp=0.100:first_pts=0", "-c:a", "aac", "-b:a", "128k");
  }
  args.push("-movflags", "+faststart", "-f", "mp4", outputPath);

  const rate = Math.abs(slope) >= 0.0002 ? (1 + slope) : 1;
  const rawDur0 = dual ? Math.max(0, (slideProbe?.duration || 0) - (offset < 0 ? Math.abs(offset) : 0)) : (singleProbe?.duration || 0);
  const rawDur1 = dual ? Math.max(0, (classroomProbe?.duration || 0) - (offset > 0 ? offset : 0)) : 0;
  const dur0 = dual && audioInputIndex !== 0 ? rawDur0 * rate : rawDur0;
  const dur1 = dual && audioInputIndex === 0 ? rawDur1 / rate : rawDur1;
  const expectedDuration = Math.max(dur0, dur1);
  const expectedAudioDuration = audioInputIndex < 0 ? 0 : audioInputIndex === 0 ? rawDur0 : rawDur1;

  return {
    args,
    audioInputIndex,
    expectedDuration,
    expectedAudioDuration,
    dual
  };
}

function runFfmpegWithProgress(ffmpegBin, args, expectedDuration, { onChild = () => {}, onProgress = () => {} } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(ffmpegBin, args, { stdio: ["ignore", "pipe", "pipe"] });
    onChild(child);
    let stderr = "";
    let stdoutBuf = "";
    let currentSpeed = "";

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() || "";
      for (const raw of lines) {
        const [k, v] = raw.trim().split("=");
        if (k === "speed") currentSpeed = v;
        else if (k === "out_time_us" && expectedDuration > 0) {
          const sec = Number(v) / 1_000_000;
          if (Number.isFinite(sec) && sec >= 0) {
            const pct = Math.min(99, Math.round((sec / expectedDuration) * 100));
            onProgress(pct, currentSpeed);
          }
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      onChild(null);
      rejectPromise(err);
    });
    child.on("close", (code, signal) => {
      onChild(null);
      if (code === 0) resolvePromise();
      else if (signal) rejectPromise(new Error(`FFmpeg 已中断（${signal}）`));
      else rejectPromise(new Error(stderr.trim() || `FFmpeg 退出码 ${code}`));
    });
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function cleanupStalePartFiles(outputDir) {
  if (!existsSync(outputDir)) return 0;
  let removed = 0;
  const entries = await readdir(outputDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^\..+\.(\d+)\.part\.mp4$/i.exec(entry.name);
    if (!match) continue;
    const ownerPid = Number(match[1]);
    if (ownerPid !== process.pid && isPidAlive(ownerPid)) continue;
    try {
      await rm(join(outputDir, entry.name), { force: true });
      removed += 1;
    } catch { /* Ignore cleanup failure. */ }
  }
  return removed;
}

export async function runCourseMerge(rawArgs = process.argv.slice(2)) {
  const options = parseMergeArgs(rawArgs);
  if (options.help) {
    printHelp();
    return { merged: 0, skipped: 0 };
  }

  const courseDir = await resolveCourseDirectory({ dir: options.dir, course: options.course });
  const discovered = await discoverCourseTasks(courseDir);
  if (!discovered.tasks.length) {
    throw new Error(`在 ${courseDir} 中没有找到可合成的 MP4 视频文件。`);
  }

  const tasks = options.lessons
    ? discovered.tasks.filter((task) => options.lessons.has(task.index))
    : discovered.tasks;
  if (!tasks.length) {
    throw new Error("按 --lessons 过滤后没有匹配的课次。");
  }

  const outputDir = options.output ? resolve(expandHome(options.output)) : join(courseDir, "bilibili");
  const capabilities = options.dryRun
    ? { ffmpegBin: "ffmpeg", ffprobeBin: "ffprobe", hasVideotoolbox: platform() === "darwin", hasLibx264: true, hasAssFilter: true, hasMacSubRenderer: false }
    : detectFfmpegCapabilities();

  if (options.encoder === "hw" && !capabilities.hasVideotoolbox && !options.dryRun) {
    throw new Error("当前系统的 FFmpeg 不支持 h264_videotoolbox 硬件编码，请改用 --encoder x264。");
  }
  if (options.burnSubtitles && !capabilities.hasAssFilter && !capabilities.hasMacSubRenderer && !options.dryRun) {
    throw new Error("当前系统的 FFmpeg 未内置 libass 字幕滤镜（可安装 brew install ffmpeg-full），或去掉 --burn-subtitles 改用默认外挂 SRT。");
  }

  const workerCount = options.dryRun ? 1 : Math.min(options.jobs, tasks.length);
  const workerEncoders = resolveWorkerEncoders({
    encoder: options.encoder,
    jobs: workerCount,
    hasVideotoolbox: capabilities.hasVideotoolbox
  });
  const hwSlots = workerEncoders.filter((e) => e === "hw").length;
  const x264Slots = workerEncoders.filter((e) => e === "x264").length;
  const cpuTotal = Math.max(2, cpus().length || 4);
  const x264ThreadsPerWorker = x264Slots >= 2
    ? Math.max(2, Math.floor((cpuTotal - hwSlots) / x264Slots))
    : 0;

  const encoderSummary = hwSlots && x264Slots
    ? `混合并行（${hwSlots}×硬件 VideoToolbox + ${x264Slots}×CPU x264 ${options.x264Preset}）`
    : hwSlots
      ? `${hwSlots > 1 ? `${hwSlots}×` : ""}h264_videotoolbox（硬件加速）`
      : `${x264Slots > 1 ? `${x264Slots}×` : ""}libx264 (${options.x264Preset}, CRF ${options.crf})`;

  const manualOffset = options.offset;
  const fallbackOffset = manualOffset !== undefined ? manualOffset : discovered.preferences.offsetSeconds;
  const syncModeLabel = manualOffset !== undefined
    ? `手动偏移 ${manualOffset}s`
    : options.autoSync
      ? "自动声纹对齐"
      : `固定偏移 ${fallbackOffset}s`;

  console.log(`课程：${discovered.courseTitle}`);
  console.log(`输入：${courseDir}`);
  console.log(`输出：${outputDir}`);
  console.log(`配置：${options.layout === "pip" ? "画中画" : "左主右副"} · ${options.resolution.toUpperCase()} · 并发 ${workerCount} · 编码 ${encoderSummary} · 声音 ${options.audio} · 同步 ${syncModeLabel}`);

  if (!options.dryRun) {
    await mkdir(outputDir, { recursive: true });
    const cleaned = await cleanupStalePartFiles(outputDir);
    if (cleaned > 0) console.log(`已清理 ${cleaned} 个上次中断残留的 .part.mp4 临时文件。`);
  }

  const activeChildren = new Set();
  let interrupted = false;
  const activeTemps = new Set();
  const workerProgress = new Map();
  let lastStatusWidth = 0;

  const clearStatusLine = () => {
    if (!process.stdout.isTTY || lastStatusWidth <= 0) return;
    process.stdout.write("\r" + " ".repeat(lastStatusWidth) + "\r");
    lastStatusWidth = 0;
  };
  const renderStatusLine = () => {
    if (!process.stdout.isTTY || !workerProgress.size) return;
    const text = workerCount > 1
      ? `并行中：${[...workerProgress.values()].join(" | ")}`
      : [...workerProgress.values()][0];
    const pad = Math.max(0, lastStatusWidth - text.length);
    process.stdout.write(`\r${text}${" ".repeat(pad)}`);
    lastStatusWidth = text.length;
  };
  const logLine = (msg) => {
    clearStatusLine();
    console.log(msg);
    renderStatusLine();
  };

  const handleSignal = (signal) => {
    interrupted = true;
    clearStatusLine();
    for (const child of activeChildren) {
      try { child.kill("SIGTERM"); } catch { /* Ignore kill error. */ }
    }
    for (const target of activeTemps) {
      try {
        if (existsSync(target)) rmSync(target, { recursive: true, force: true });
      } catch { /* Ignore cleanup failure. */ }
    }
    console.error(`\n收到 ${signal}，已中止合成并清理临时文件。`);
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  let merged = 0;
  let skipped = 0;
  let nextTaskIdx = 0;
  const workerErrors = [];

  async function processTask(task, taskIdx, workerId, slotEncoder) {
    const progressTag = `[${taskIdx + 1}/${tasks.length}]`;
    const outputMp4 = join(outputDir, `${task.outputStem}.mp4`);
    const outputSrt = join(outputDir, `${task.outputStem}.srt`);
    const tempMp4 = join(outputDir, `.${task.outputStem}.${process.pid}.part.mp4`);

    let subtitleRaw = "";
    if (options.includeSubtitles && task.subtitlePath && existsSync(task.subtitlePath)) {
      subtitleRaw = await readFile(task.subtitlePath, "utf8");
    }

    if (!options.force && existsSync(outputMp4)) {
      const info = await stat(outputMp4);
      if (info.size > 0) {
        if (subtitleRaw && !existsSync(outputSrt) && !options.dryRun && !options.burnSubtitles) {
          const srt = vttToSrt(subtitleRaw, 0);
          if (srt) await writeFile(outputSrt, srt, "utf8");
        }
        logLine(`${progressTag} 跳过已存在：${basename(outputMp4)}`);
        skipped += 1;
        return;
      }
    }

    const slideProbe = options.dryRun
      ? { hasVideo: !!task.slidePath, hasAudio: false, duration: 5400, videoDuration: 5400, audioDuration: 0, audioDrift: 0 }
      : (task.slidePath ? probeMediaFile(task.slidePath, capabilities.ffprobeBin) : null);
    const classroomProbe = options.dryRun
      ? { hasVideo: !!task.classroomPath, hasAudio: true, duration: 5400, videoDuration: 5400, audioDuration: 5400, audioDrift: 0 }
      : (task.classroomPath ? probeMediaFile(task.classroomPath, capabilities.ffprobeBin) : null);

    let lessonOffset = fallbackOffset;
    let lessonSlope = 0;
    let syncInfo = { synced: false, slideRms: null, classroomRms: null, corr1: 0, corr2: 0 };
    const isDual = !!(task.slidePath && task.classroomPath);
    if (isDual && !options.dryRun && manualOffset === undefined && options.autoSync && slideProbe?.hasAudio && classroomProbe?.hasAudio) {
      syncInfo = detectDualStreamSync(task.slidePath, task.classroomPath, slideProbe, classroomProbe, capabilities.ffmpegBin);
      if (syncInfo.synced) {
        lessonOffset = syncInfo.offsetSeconds;
        lessonSlope = syncInfo.clockSlope;
      }
    }

    const lessonAudio = chooseBestAudioTrack({
      audioOption: options.audio,
      prefAudioMode: discovered.preferences.audioMode,
      prefAudioRole: discovered.preferences.audioRole,
      slideProbe,
      classroomProbe,
      slideRms: syncInfo.slideRms,
      classroomRms: syncInfo.classroomRms
    });

    // Course ASR .vtt subtitles follow the classroom camera timeline; transform both
    // start offset and any clock-rate scaling when slide audio is master.
    const usingSlideMaster = isDual && lessonAudio === "slide" && !!slideProbe?.hasAudio;
    const subShift = !isDual ? 0 : (lessonOffset > 0 ? -lessonOffset : 0);
    const subRate = isDual && usingSlideMaster && Math.abs(lessonSlope) >= 0.0002 ? (1 + lessonSlope) : 1;

    const useHardwareEncoder = slotEncoder === "hw";
    const encTag = useHardwareEncoder ? "硬件" : "x264";

    let tempAss = "";
    let tempOverlay = null;
    activeTemps.add(tempMp4);
    try {
      if (subtitleRaw && !options.dryRun) {
        const srtText = vttToSrt(subtitleRaw, subShift, subRate);
        if (srtText && !options.burnSubtitles) {
          await writeFile(outputSrt, srtText, "utf8");
        }
        if (options.burnSubtitles) {
          const cues = parseVttCues(subtitleRaw, subShift, subRate);
          if (cues.length) {
            if (capabilities.hasAssFilter) {
              tempAss = join(tmpdir(), `xdzk-sub-${randomUUID()}.ass`);
              activeTemps.add(tempAss);
              const assText = cuesToAss(cues, {
                layout: options.layout,
                preset: RESOLUTION_PRESETS[options.resolution],
                singleStream: !isDual
              });
              await writeFile(tempAss, assText, "utf8");
            } else {
              tempOverlay = await buildMacSubtitleOverlay(cues, {
                layout: options.layout,
                preset: RESOLUTION_PRESETS[options.resolution],
                singleStream: !isDual
              });
              if (tempOverlay?.workDir) activeTemps.add(tempOverlay.workDir);
            }
          }
        }
      }

      const plan = buildFfmpegArgs({
        slidePath: task.slidePath,
        classroomPath: task.classroomPath,
        slideProbe: slideProbe || undefined,
        classroomProbe: classroomProbe || undefined,
        assSubtitlePath: options.dryRun && options.burnSubtitles && subtitleRaw ? "/tmp/dry-run.ass" : tempAss,
        subtitleOverlay: tempOverlay,
        outputPath: options.dryRun ? outputMp4 : tempMp4,
        layout: options.layout,
        resolution: options.resolution,
        audioChoice: lessonAudio,
        offsetSeconds: lessonOffset,
        clockSlope: lessonSlope,
        useHardwareEncoder,
        x264Preset: options.x264Preset,
        x264Threads: useHardwareEncoder ? 0 : x264ThreadsPerWorker,
        crf: options.crf,
        hwQuality: options.hwQuality
      });

      if (options.dryRun) {
        logLine(`${progressTag} 计划生成：${basename(outputMp4)}`);
        logLine(`  ffmpeg ${plan.args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
        merged += 1;
        return;
      }

      if (isDual) {
        const audioLabel = plan.audioInputIndex === 0 ? "课件音轨" : plan.audioInputIndex === 1 ? "教室音轨" : "静音";
        const syncDetail = syncInfo.synced
          ? `声纹对齐 偏移 ${lessonOffset >= 0 ? "+" : ""}${lessonOffset}s${lessonSlope ? ` · 时钟校准 ${(lessonSlope * 100).toFixed(3)}%` : ""}`
          : `偏移 ${lessonOffset}s`;
        logLine(`${progressTag} 开始 #${task.seq}（${encTag}）：${audioLabel} · ${syncDetail}`);
      } else {
        logLine(`${progressTag} 开始 #${task.seq}（${encTag} · 单路画面）`);
      }

      let currentChild = null;
      await runFfmpegWithProgress(
        capabilities.ffmpegBin,
        plan.args,
        plan.expectedDuration,
        {
          onChild: (child) => {
            if (child) {
              currentChild = child;
              activeChildren.add(child);
            } else if (currentChild) {
              activeChildren.delete(currentChild);
              currentChild = null;
            }
          },
          onProgress: (pct, speed) => {
            const speedPart = speed ? ` (${speed})` : "";
            const label = workerCount > 1
              ? `#${task.seq}[${encTag}] ${pct}%${speedPart}`
              : `${progressTag} 正在合成 ${basename(outputMp4)} ${pct}%${speedPart}`;
            workerProgress.set(workerId, label);
            renderStatusLine();
          }
        }
      );
      workerProgress.delete(workerId);

      const verified = probeMediaFile(tempMp4, capabilities.ffprobeBin);
      if (!verified || verified.duration <= 0) {
        throw new Error(`合成输出校验失败：${basename(outputMp4)}`);
      }
      if (plan.expectedDuration > 10 && Math.abs(verified.videoDuration - plan.expectedDuration) > 10) {
        throw new Error(`视频时长校验异常（预期约 ${plan.expectedDuration.toFixed(1)}s，实际 ${verified.videoDuration.toFixed(1)}s）：${basename(outputMp4)}`);
      }
      if (verified.hasAudio && plan.expectedAudioDuration > 10 && Math.abs(verified.audioDuration - plan.expectedAudioDuration) > 10) {
        throw new Error(`音频时长校验异常（预期约 ${plan.expectedAudioDuration.toFixed(1)}s，实际 ${verified.audioDuration.toFixed(1)}s）：${basename(outputMp4)}`);
      }
      await rename(tempMp4, outputMp4);
      logLine(`${progressTag} 完成（${encTag}）：${basename(outputMp4)}${existsSync(outputSrt) ? " (+ .srt)" : ""}`);
      merged += 1;

      if (options.deleteSources) {
        for (const src of [task.slidePath, task.classroomPath]) {
          if (src && existsSync(src) && dirname(resolve(src)) !== resolve(outputDir)) {
            await unlink(src);
          }
        }
      }
    } finally {
      workerProgress.delete(workerId);
      activeTemps.delete(tempMp4);
      if (tempAss) {
        activeTemps.delete(tempAss);
        if (existsSync(tempAss)) await rm(tempAss, { force: true });
      }
      if (tempOverlay?.workDir) {
        activeTemps.delete(tempOverlay.workDir);
        if (existsSync(tempOverlay.workDir)) await rm(tempOverlay.workDir, { recursive: true, force: true });
      }
      if (existsSync(tempMp4)) await rm(tempMp4, { force: true });
    }
  }

  try {
    const workers = workerEncoders.map(async (slotEncoder, workerId) => {
      while (!interrupted) {
        const idx = nextTaskIdx;
        if (idx >= tasks.length) break;
        nextTaskIdx += 1;
        try {
          await processTask(tasks[idx], idx, workerId, slotEncoder);
        } catch (error) {
          workerErrors.push({ seq: tasks[idx].seq, error });
          logLine(`[${idx + 1}/${tasks.length}] 失败 #${tasks[idx].seq}：${error.message || error}`);
        }
      }
    });
    await Promise.all(workers);
    clearStatusLine();
  } finally {
    clearStatusLine();
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
  }

  if (workerErrors.length) {
    if (workerErrors.length > 1) {
      console.error(`共有 ${workerErrors.length} 节课程合成失败（失败序号：${workerErrors.map((e) => `#${e.seq}`).join(", ")}）。`);
    }
    throw workerErrors[0].error;
  }

  console.log(`全部处理完毕：新合成 ${merged} 节，跳过已存在 ${skipped} 节。输出目录：${outputDir}`);
  return { merged, skipped, outputDir };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  runCourseMerge().catch((error) => {
    console.error(`错误：${error.message || error}`);
    process.exitCode = 1;
  });
}
