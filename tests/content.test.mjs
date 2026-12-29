import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { mediaUrl, pageUrl } from "./fixtures.mjs";

const code = await readFile(new URL("../extension/content.js", import.meta.url), "utf8");

function page(html, resources = []) {
  const dom = new JSDOM(html, { url: pageUrl, runScripts: "outside-only" });
  const messages = [];
  dom.window.chrome = { runtime: { async sendMessage(message) { messages.push(message); return { ok: true }; } } };
  dom.window.performance.getEntriesByType = () => resources;
  return { dom, messages };
}

test("collects two video elements and source children, ignores untrusted sources", async () => {
  const { dom, messages } = page(`<body>课程：数据库系统 教师：示例<video title="教室" src="${mediaUrl()}"></video><video><source src="${mediaUrl("CloudIPC-demo-b")}"></video><video src="https://evil.test/file.mp4"></video></body>`);
  await dom.window.eval(code);
  assert.equal(messages[0].snapshot.media.length, 2);
  assert.equal(messages[0].snapshot.media[0].suggestedLabel, "教室");
  assert.equal(messages[0].snapshot.media[1].videoIndex, 1);
  await dom.window.eval(code);
  assert.equal(messages.length, 2, "reinjecting forces one scan instead of registering more observers");
  dom.window.close();
});

test("recovers sources requested before installation and picks up dynamic players", async () => {
  const { dom, messages } = page("<body><video src='blob:demo'></video></body>", [{ name: mediaUrl() }]);
  await dom.window.eval(code);
  assert.equal(messages[0].snapshot.media[0].url, mediaUrl());
  const source = dom.window.document.createElement("source");
  source.src = mediaUrl("CloudIPC-demo-b");
  dom.window.document.querySelector("video").append(source);
  await new Promise((done) => setTimeout(done, 440));
  assert.ok(messages.at(-1).snapshot.media.some((media) => media.url === mediaUrl("CloudIPC-demo-b")));
  dom.window.close();
});

test("caches course pageText after first match so playback DOM mutations do not trigger innerText reflows", async () => {
  const { dom, messages } = page(`<body>课程：数据库系统 教师：示例<div id="clock">00:00</div><video src="${mediaUrl()}"></video></body>`);
  let innerTextReads = 0;
  Object.defineProperty(dom.window.document.body, "innerText", {
    configurable: true,
    get() {
      innerTextReads++;
      return "课程：数据库系统 教师：示例";
    }
  });
  await dom.window.eval(code);
  assert.equal(innerTextReads, 1);

  dom.window.document.getElementById("clock").textContent = "00:01";
  const second = dom.window.document.createElement("video");
  second.setAttribute("src", mediaUrl("CloudIPC-demo-b"));
  dom.window.document.body.append(second);
  await new Promise((done) => setTimeout(done, 420));
  assert.equal(messages.length, 2);
  assert.equal(messages[1].snapshot.media.length, 2);
  assert.equal(innerTextReads, 1, "passive mutation scan reuses cached course pageText without calling innerText");

  await dom.window.eval(code);
  assert.equal(innerTextReads, 2, "explicit forced rescan refreshes pageText");
  dom.window.close();
});

test("survives transient sendMessage failures and cleans up invalidated contexts for reinjection", async () => {
  const { dom, messages } = page(`<body><video src="${mediaUrl()}"></video></body>`);
  let failOnce = true;
  dom.window.chrome = {
    runtime: {
      id: "test-extension",
      async sendMessage(message) {
        if (failOnce) {
          failOnce = false;
          throw new Error("Service worker restarting");
        }
        messages.push(message);
        return { ok: true };
      }
    }
  };
  await dom.window.eval(code);
  assert.equal(messages.length, 0);

  // Subsequent forced rescan succeeds because transient error did not permanently disconnect.
  const res = await dom.window.eval(code);
  assert.equal(res.ok, true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].snapshot.media.length, 1);

  // When runtime.id disappears (extension reloaded), cleanup removes globalThis.__xdzkRecorderV1.
  dom.window.chrome.runtime.id = undefined;
  dom.window.chrome.runtime.sendMessage = async () => { throw new Error("Extension context invalidated."); };
  const failed = await dom.window.eval(code);
  assert.equal(failed.ok, false);
  assert.equal(dom.window.__xdzkRecorderV1, undefined);
  dom.window.close();
});

test("recovers attribute src when currentSrc is blob and extracts playVideo2Keda infostr streams", async () => {
  const ppt = mediaUrl("CloudIPC-info-ppt", 1700000800);
  const cam = mediaUrl("CloudIPC-info-cam", 1700000800);
  const encoded = encodeURIComponent(JSON.stringify({ videoPath: { pptVideo: ppt, teacherTrack: cam } }));
  const { dom, messages } = page(`<body><video></video><script>var infostr = "${encoded}";</script></body>`);
  await dom.window.eval(code);
  assert.deepEqual(Array.from(messages[0].snapshot.media, (m) => [m.url, m.suggestedLabel]), [
    [ppt, "课件"],
    [cam, "教室"]
  ]);
  dom.window.close();

  // If video.currentSrc is blob: while src attribute holds the real MP4 URL, recover the MP4 URL.
  const dom2 = new JSDOM(`<body><video src="${ppt}"></video><script>var infostr = "${encoded}";</script></body>`, { url: pageUrl, runScripts: "outside-only" });
  const msgs2 = [];
  dom2.window.chrome = { runtime: { id: "test-extension", async sendMessage(m) { msgs2.push(m); return { ok: true }; } } };
  dom2.window.performance.getEntriesByType = () => [];
  Object.defineProperty(dom2.window.document.querySelector("video"), "currentSrc", { get: () => "blob:https://newes.chaoxing.com/abc" });
  await dom2.window.eval(code);
  assert.equal(msgs2[0].snapshot.media.length, 2);
  assert.equal(msgs2[0].snapshot.media[0].url, ppt);
  assert.equal(msgs2[0].snapshot.media[1].url, cam);
  dom2.window.close();
});

test("recovers 2nd stream from performance resources when 1 video has src, ignoring auth_key duplicates and conflicting date folders", async () => {
  const activeA = mediaUrl("CloudIPC-demo-a", 1700000500);
  const staleDuplicateA = mediaUrl("CloudIPC-demo-a", 1700000100);
  const conflictingDateB = mediaUrl("CloudIPC-demo-other", 1700000500).replace("/20260911/", "/20260912/");
  const matchingB = mediaUrl("CloudIPC-demo-b", 1700000500);

  const { dom, messages } = page(
    `<body><video src="${activeA}"></video></body>`,
    [
      { name: staleDuplicateA, startTime: 10 },
      { name: conflictingDateB, startTime: 20 },
      { name: matchingB, startTime: 30 }
    ]
  );
  await dom.window.eval(code);
  const urls = Array.from(messages[0].snapshot.media, (item) => item.url);
  assert.deepEqual(urls, [activeA, matchingB]);
  dom.window.close();
});
