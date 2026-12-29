import { MIN_RATE, MAX_RATE } from "./playback-speed.js";

function isBufferedSeek(video) {
  const { buffered, currentTime } = video;
  if (!video.seeking || !buffered) return false;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && currentTime < buffered.end(i)) return true;
  }
  return false;
}

export const SLEEP_GAP_MS = 15_000;
const END_EPSILON = 0.06;

export class SyncPlayer {
  /**
   * @param {HTMLVideoElement[]} videos
   * @param {{ onState?: (state: any) => void, onError?: (message: string, detail?: any) => void, onEnded?: () => void, onWake?: (detail: { gapMs: number }) => void, interval?: number, offset?: number, sleepGapMs?: number }} [options]
   */
  constructor(videos, { onState = () => {}, onError = () => {}, onEnded = () => {}, onWake = () => {}, interval = 250, offset = 0, sleepGapMs = SLEEP_GAP_MS } = {}) {
    if (!Array.isArray(videos) || videos.length < 1 || videos.length > 2) throw new Error("请至少选择一路画面。");
    this.videos = videos;
    this.onState = onState;
    this.onError = onError;
    this.onEnded = onEnded;
    this.onWake = onWake;
    this.offset = Number.isFinite(offset) && Math.abs(offset) <= 86400 ? offset : 0;
    this.sleepGapMs = sleepGapMs;
    this.lastTickAt = Date.now();
    this.rate = 1;
    this.leader = 0;
    this.leaderHandedOff = false;
    this.wantPlaying = false;
    this.buffering = new Set();
    /** @type {Array<{ seek?: number, playing?: boolean, rate?: number }>} */
    this.expected = videos.map(() => ({}));
    this.listeners = [];
    this.generation = 0;
    this.destroyed = false;
    videos.forEach((video, index) => {
      const onReady = () => {
        if (this.isReady(index)) this.buffering.delete(index);
        if (this.wantPlaying && this.buffering.size) this.holdReadyPeers();
        this.resumeIfReady();
        this.emit();
      };
      this.listen(video, "seeking", () => this.onSeek(index));
      this.listen(video, "seeked", () => {
        if (video.seeking) return;
        delete this.expected[index].seek;
        onReady();
      });
      // Queued events report the element's current state. Only a change away
      // from the last commanded state is a new native play or pause.
      this.listen(video, "play", () => {
        if (video.paused || this.expected[index].playing === true) return;
        const current = this.time();
        this.leader = this.audio >= 0 && this.isActiveAt(this.audio, current) ? this.audio : index;
        this.leaderHandedOff = false;
        void this.play();
      });
      this.listen(video, "pause", () => {
        if (!video.paused || this.expected[index].playing === false) return;
        // Chromium dispatches pause immediately before ended when a stream reaches EOF.
        if (this.isAtOwnEnd(index)) return;
        this.pause();
      });
      this.listen(video, "ratechange", () => {
        // Multiple queued ratechange events can all report the latest correction.
        if (Math.abs(video.playbackRate - this.expected[index].rate) < .001) return;
        delete this.expected[index].rate;
        this.setRate(video.playbackRate);
      });
      this.listen(video, "waiting", () => {
        // Chromium also sends waiting while it decodes an already buffered seek.
        if (!this.wantPlaying || video.readyState >= 3 || isBufferedSeek(video) || !this.isActiveAt(index) || this.shouldIgnorePeerWait(index)) return;
        this.buffering.add(index);
        this.generation += 1;
        this.holdReadyPeers();
        this.emit();
      });
      this.listen(video, "canplay", onReady);
      this.listen(video, "canplaythrough", onReady);
      this.listen(video, "playing", onReady);
      this.listen(video, "loadedmetadata", () => { this.seek(this.time()); this.emit(); });
      this.listen(video, "durationchange", () => this.emit());
      this.listen(video, "ended", () => {
        if (this.videos.length === 2) {
          const peer = 1 - index;
          const peerActive = !this.isAtOwnEnd(peer) && this.isActiveAt(peer, this.timelineTimeFor(peer));
          if (peerActive) {
            this.holdEndedVideo(index, peer);
            if (this.wantPlaying) this.resumeIfReady();
            this.emit();
            return;
          }
        }
        if (this.wantPlaying) this.finish();
        else { this.pause(); this.emit(); }
      });
      this.listen(video, "error", () => {
        const wasPlaying = this.wantPlaying;
        this.pause();
        this.onError(`画面 ${index + 1} 加载失败，请刷新原回放页面、重新识别后更新视频源。`, {
          kind: "media",
          index,
          wasPlaying,
          code: video.error?.code || 0
        });
      });
      this.listen(video, "volumechange", () => this.enforceAudio());
    });
    this.audio = 0;
    this.enforceAudio();
    if (interval > 0) this.timer = setInterval(() => this.tick(), interval);
    this.emit();
  }

  listen(target, event, callback) {
    target.addEventListener(event, callback);
    this.listeners.push(() => target.removeEventListener(event, callback));
  }

  targetTimeFor(index, timelineTime) {
    return timelineTime + (index === 1 ? this.offset : 0);
  }

  timelineTimeFor(index) {
    const video = this.videos[index];
    return Math.max(0, (video?.currentTime || 0) - (index === 1 ? this.offset : 0));
  }

  isAtOwnEnd(index) {
    const video = this.videos[index];
    if (!video) return true;
    if (video.ended) return true;
    const duration = video.duration;
    return Number.isFinite(duration) && duration > 0 && (video.currentTime || 0) >= duration - END_EPSILON;
  }

  isActiveAt(index, timelineTime = this.time()) {
    const video = this.videos[index];
    if (!video) return false;
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) return true;
    return this.targetTimeFor(index, timelineTime) < duration - END_EPSILON;
  }

  selectLeaderFor(timelineTime) {
    if (this.videos.length < 2) {
      this.leader = 0;
      this.leaderHandedOff = false;
      return 0;
    }
    const current = this.leader < this.videos.length ? this.leader : 0;
    const peer = 1 - current;
    if (!this.isActiveAt(current, timelineTime) && this.isActiveAt(peer, timelineTime)) {
      this.leader = peer;
      this.leaderHandedOff = true;
      this.setElementRate(peer, this.rate);
      return peer;
    }
    return current;
  }

  holdEndedVideo(endedIndex, activePeer) {
    this.buffering.delete(endedIndex);
    this.pauseElement(endedIndex);
    if (this.leader === endedIndex) {
      this.leader = activePeer;
      this.leaderHandedOff = true;
      this.setElementRate(activePeer, this.rate);
    }
  }

  range() {
    if (this.videos.length === 1) {
      const duration = this.videos[0].duration;
      return Number.isFinite(duration) && duration > 0 ? { start: 0, end: duration } : null;
    }
    const [first, second] = this.videos.map((video) => video.duration);
    if (![first, second].every((duration) => Number.isFinite(duration) && duration > 0)) return null;
    const start = Math.max(0, -this.offset);
    const overlapEnd = Math.min(first, second - this.offset);
    if (overlapEnd <= start) return null;
    const end = Math.max(first, second - this.offset);
    return { start, end };
  }

  time() {
    const leader = this.leader < this.videos.length ? this.leader : 0;
    return this.timelineTimeFor(leader);
  }

  setTime(index, value, { force = false } = {}) {
    const video = this.videos[index];
    if (!Number.isFinite(value) || video.readyState < 1) return;
    const target = Math.max(0, Number.isFinite(video.duration) ? Math.min(value, video.duration) : value);
    if (!force && Math.abs(video.currentTime - target) < .035) return;
    this.expected[index].seek = target;
    try {
      video.currentTime = target;
      if (!video.seeking) delete this.expected[index].seek;
    } catch { delete this.expected[index].seek; }
  }

  isReady(index) {
    const video = this.videos[index];
    return video.readyState >= 3 && !video.seeking;
  }

  isFullscreen(index) {
    const fullscreen = this.videos[index]?.ownerDocument?.fullscreenElement;
    return !!(fullscreen && (fullscreen === this.videos[index] || fullscreen.contains?.(this.videos[index])));
  }

  shouldIgnorePeerWait(index) {
    if (this.videos.length < 2) return false;
    return this.isFullscreen(1 - index) && this.videos[index].muted;
  }

  seek(value) {
    if (this.destroyed) return;
    const range = this.range();
    const time = range ? Math.max(range.start, Math.min(value, range.end)) : Math.max(0, value);
    if (this.videos.length === 2 && this.leaderHandedOff && this.audio >= 0 && this.isActiveAt(this.audio, time)) {
      this.leader = this.audio;
      this.leaderHandedOff = false;
    }
    this.selectLeaderFor(time);
    this.videos.forEach((_, index) => {
      this.setTime(index, this.targetTimeFor(index, time));
      if (range && !this.isActiveAt(index, time)) {
        this.buffering.delete(index);
        if (this.wantPlaying && !this.videos[index].paused) this.generation += 1;
        this.pauseElement(index);
      }
    });
    if (this.wantPlaying) {
      if (range && time >= range.end - END_EPSILON) {
        this.pause();
        return;
      }
      const activePaused = this.videos.some((video, index) => this.isActiveAt(index, time) && video.paused);
      // Release any buffer-hold pause so active videos fetch the new seek target in parallel.
      if (this.buffering.size || activePaused) {
        this.buffering.clear();
        void this.play({ align: false });
        return;
      }
    }
    this.emit();
  }

  onSeek(index) {
    const expected = this.expected[index].seek;
    if (Number.isFinite(expected) && Math.abs(this.videos[index].currentTime - expected) < .08) return;
    delete this.expected[index].seek;
    this.leader = index;
    this.leaderHandedOff = false;
    this.seek(this.time());
  }

  setElementRate(index, value) {
    if (Math.abs(this.videos[index].playbackRate - value) < .001) return;
    this.expected[index].rate = value;
    this.videos[index].playbackRate = value;
  }

  setRate(value) {
    if (this.destroyed) return;
    if (!Number.isFinite(value) || value < MIN_RATE || value > MAX_RATE) return;
    this.rate = value;
    this.videos.forEach((_, index) => this.setElementRate(index, value));
    this.emit();
  }

  setOffset(value) {
    if (this.destroyed) return;
    if (!Number.isFinite(value) || Math.abs(value) > 86400) return;
    const time = this.time();
    this.offset = value;
    this.leader = this.audio >= 0 ? this.audio : 0;
    this.leaderHandedOff = false;
    this.seek(time);
    if (!this.range()) this.pause();
    this.emit();
  }

  setAudio(index) {
    if (this.destroyed) return;
    if (index !== -1 && (index < 0 || index >= this.videos.length)) return;
    this.audio = index;
    if (index >= 0 && this.leader !== index && this.isActiveAt(index)) {
      this.leader = index;
      this.leaderHandedOff = false;
      this.setElementRate(index, this.rate);
    }
    this.enforceAudio();
    this.emit();
  }

  enforceAudio() {
    this.videos.forEach((video, index) => {
      const muted = index !== this.audio;
      if (video.muted !== muted) video.muted = muted;
    });
  }

  pauseElement(index) {
    const video = this.videos[index];
    this.expected[index].playing = false;
    if (!video.paused) video.pause();
  }

  pauseElements() {
    this.videos.forEach((_, index) => this.pauseElement(index));
  }

  holdReadyPeers() {
    if (this.videos.length < 2) return;
    const current = this.time();
    // Pause only a ready peer while the other active video buffers. Leaving buffering
    // videos unpaused prevents Chromium from stopping range fetches at readyState 2.
    this.videos.forEach((video, index) => {
      const peer = 1 - index;
      if (!this.isActiveAt(index, current)) {
        this.buffering.delete(index);
        this.pauseElement(index);
        return;
      }
      if (this.buffering.has(index) && video.paused) {
        this.expected[index].playing = true;
        try { Promise.resolve(video.play()).catch(() => {}); } catch {}
      } else if (this.isReady(index) && !this.buffering.has(index) && this.buffering.has(peer) && this.isActiveAt(peer, current) && !this.shouldIgnorePeerWait(peer)) {
        this.pauseElement(index);
      }
    });
  }

  pause() {
    if (this.destroyed) return;
    this.generation += 1;
    this.wantPlaying = false;
    this.buffering.clear();
    this.pauseElements();
    this.videos.forEach((_, index) => this.setElementRate(index, this.rate));
    this.emit();
  }

  async play({ align = true } = {}) {
    if (this.destroyed) return;
    const range = this.range();
    if (!range) {
      this.pause();
      this.onError(this.videos.length === 1 ? "请等待视频就绪后再播放。" : "请等待两路视频就绪，并确认它们有重叠的播放时间。");
      return;
    }
    const atEnd = this.time() >= range.end - .1 || this.videos.every((_, index) => this.isAtOwnEnd(index));
    if (atEnd) {
      if (this.wantPlaying) { this.pause(); return; }
      this.seek(range.start);
    } else if (align) {
      const current = this.time();
      this.selectLeaderFor(current);
      this.videos.forEach((_, index) => this.setTime(index, this.targetTimeFor(index, current)));
    } else if (this.videos.length === 2) {
      const current = this.time();
      this.selectLeaderFor(current);
      const follower = 1 - this.leader;
      if (this.isActiveAt(follower, current)) {
        const target = this.targetTimeFor(follower, current);
        if (Math.abs(this.videos[follower].currentTime - target) > .35) this.setTime(follower, target);
      }
    }
    const currentTime = this.time();
    this.selectLeaderFor(currentTime);
    const activeIndices = this.videos.map((_, index) => index).filter((index) => this.isActiveAt(index, currentTime));
    for (let index = 0; index < this.videos.length; index++) {
      if (!activeIndices.includes(index)) {
        this.buffering.delete(index);
        this.pauseElement(index);
      }
    }
    if (!activeIndices.length) {
      this.finish();
      return;
    }
    this.wantPlaying = true;
    this.videos.forEach((video) => { if (video.preload !== "auto") video.preload = "auto"; });
    if (this.buffering.size) { this.emit(); return; }
    const generation = ++this.generation;
    const results = await Promise.allSettled(activeIndices.map((index) => {
      const video = this.videos[index];
      this.expected[index].playing = true;
      if (!video.paused) return Promise.resolve();
      try { return Promise.resolve(video.play()); } catch (error) { return Promise.reject(error); }
    }));
    if (this.destroyed || generation !== this.generation) return;
    const rejected = results.filter((result) => result.status === "rejected");
    if (rejected.length) {
      const reasons = rejected.map((result) => result.reason);
      if (reasons.every((err) => err?.name === "AbortError")) {
        this.emit();
        return;
      }
      const allNotAllowed = reasons.every((err) => err?.name === "NotAllowedError");
      const recoverable = reasons.some((err) => err?.name === "NotSupportedError");
      const wasPlaying = this.wantPlaying;
      this.pause();
      if (allNotAllowed) {
        this.onError("浏览器限制了自动播放，请点击“播放”继续。", { kind: "autoplay", name: "NotAllowedError" });
      } else {
        this.onError("播放未开始，请再次点击“播放”；如果视频源已失效，请更新视频源。", { kind: "play", reasons, recoverable, wasPlaying });
      }
    }
    this.emit();
  }

  resumeIfReady() {
    if (!this.wantPlaying) return;
    const currentTime = this.time();
    for (const index of [...this.buffering]) {
      if (!this.isActiveAt(index, currentTime) || this.isReady(index) || this.shouldIgnorePeerWait(index)) this.buffering.delete(index);
    }
    if (this.buffering.size) return;
    const activeIndices = this.videos.map((_, index) => index).filter((index) => this.isActiveAt(index, currentTime));
    if (activeIndices.length && activeIndices.every((index) => this.isReady(index)) && activeIndices.some((index) => this.videos[index].paused)) {
      void this.play({ align: false });
    }
  }

  resync({ forceSeek = true } = {}) {
    if (this.destroyed) return;
    this.lastTickAt = Date.now();
    const range = this.range();
    if (!range) return;
    const time = Math.max(range.start, Math.min(this.time(), range.end));
    this.selectLeaderFor(time);
    this.videos.forEach((_, index) => {
      this.setElementRate(index, this.rate);
      const target = this.targetTimeFor(index, time);
      if (forceSeek || Math.abs(this.videos[index].currentTime - target) > .12) {
        this.setTime(index, target, { force: forceSeek });
      }
      if (!this.isActiveAt(index, time)) {
        this.buffering.delete(index);
        this.pauseElement(index);
      }
    });
    this.enforceAudio();
    if (this.wantPlaying) this.resumeIfReady();
    this.emit();
  }

  finish() {
    if (!this.wantPlaying || this.destroyed) return;
    if (this.videos.length === 2) {
      const firstEnd = this.videos[0].duration || 0;
      const secondEnd = (this.videos[1].duration || 0) - this.offset;
      this.leader = secondEnd > firstEnd ? 1 : 0;
    }
    this.pause();
    this.onEnded();
  }

  tick() {
    if (this.destroyed) return;
    const now = Date.now();
    const gapMs = now - this.lastTickAt;
    this.lastTickAt = now;
    if (this.sleepGapMs > 0 && gapMs >= this.sleepGapMs) {
      this.onWake({ gapMs });
      if (this.destroyed) return;
    }
    const range = this.range();
    if (this.videos.length === 2 && this.wantPlaying && range) {
      const firstEnded = this.isAtOwnEnd(0);
      const secondEnded = this.isAtOwnEnd(1);
      if (firstEnded && secondEnded) {
        this.videos.forEach((_, index) => this.setTime(index, this.targetTimeFor(index, range.end)));
        this.finish();
        return;
      }
      if (firstEnded && !secondEnded) this.holdEndedVideo(0, 1);
      else if (secondEnded && !firstEnded) this.holdEndedVideo(1, 0);
    }
    if (this.wantPlaying && range && this.time() >= range.end - END_EPSILON) {
      this.videos.forEach((_, index) => this.setTime(index, this.targetTimeFor(index, range.end)));
      this.finish();
      return;
    }
    if (this.wantPlaying) {
      const currentTime = this.time();
      this.resumeIfReady();
      this.videos.forEach((video, index) => {
        if (video.paused && this.isActiveAt(index, currentTime) && !this.isReady(index) && (this.buffering.has(index) || video.seeking)) {
          this.expected[index].playing = true;
          try { Promise.resolve(video.play()).catch(() => {}); } catch {}
        }
      });
    }
    if (this.videos.length === 2 && this.wantPlaying && !this.buffering.size) {
      const currentTime = this.time();
      if (this.isActiveAt(0, currentTime) && this.isActiveAt(1, currentTime) && this.videos.every((video) => !video.paused && !video.seeking && video.readyState >= 3)) {
        const follower = 1 - this.leader;
        const target = this.targetTimeFor(follower, currentTime);
        const difference = this.videos[follower].currentTime - target;
        if (Math.abs(difference) > .45) { this.setElementRate(follower, this.rate); this.setTime(follower, target); }
        else {
          const corrected = Math.abs(difference) > .08 ? this.rate * (difference > 0 ? .96 : 1.04) : this.rate;
          this.setElementRate(follower, Math.max(MIN_RATE, Math.min(MAX_RATE, corrected)));
        }
      }
    }
    this.emit();
  }

  emit() {
    if (!this.destroyed) this.onState({ time: this.time(), range: this.range(), playing: this.wantPlaying, buffering: this.buffering.size > 0, rate: this.rate, audio: this.audio, offset: this.offset });
  }

  destroy() {
    this.destroyed = true;
    this.generation += 1;
    clearInterval(this.timer);
    for (const remove of this.listeners) remove();
    this.pauseElements();
  }
}

export function recordingOffset(firstUrl, secondUrl) {
  const start = (url) => { try { return Number(/\/(\d{13})-\d{13}\.mp4$/i.exec(new URL(url).pathname)?.[1]); } catch { return NaN; } };
  const first = start(firstUrl), second = start(secondUrl);
  return Number.isFinite(first) && Number.isFinite(second) ? (first - second) / 1000 : 0;
}
