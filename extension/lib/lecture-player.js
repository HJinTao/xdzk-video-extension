import Artplayer from "../vendor/artplayer/artplayer.js";
import { PRESET_RATES } from "./playback-speed.js";

Artplayer.PLAYBACK_RATE = [...PRESET_RATES];
Artplayer.RECONNECT_TIME_MAX = 0; // The replay page supplies a fresh signed URL when requested.
Artplayer.RECONNECT_SLEEP_TIME = 0; // Prevent delayed stale "Video Load Failed" notices after auto-refresh.

export function createLecturePlayer(video, url, { hotkey = true, volume = 1 } = {}) {
  const player = new Artplayer({
    container: video.parentElement,
    proxy: () => video,
    url,
    lang: "zh-cn",
    theme: "#88baff",
    volume,
    muted: video.muted,
    mutex: false,
    hotkey,
    fullscreen: true,
    setting: true,
    playbackRate: true,
    playsInline: true,
    moreVideoAttr: { controls: false, preload: video.preload }
  });
  const clearErrorState = () => {
    player.template.$player?.classList.remove("art-error");
  };
  player.on("video:loadstart", clearErrorState);
  player.on("video:canplay", () => {
    clearErrorState();
    player.notice.show = "";
  });
  player.on("video:playing", clearErrorState);
  // Artplayer shows the center play mask on every video:seeked until the next
  // timeupdate; suppress that flicker while playback is active.
  player.on("video:seeked", () => {
    if (!video.paused) player.mask.show = false;
  });
  return player;
}
