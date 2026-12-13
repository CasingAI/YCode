import { logger } from "@/logger.js";
import taskNotificationPopUrl from "@/assets/notification-sounds/task-notification-pop.mp3";
import {
  isSystemSoundCue,
  isSystemSoundPack,
  resolveSoundAssetUrl,
  type SoundEventStatus,
  type SystemSoundCue,
  type SystemSoundPack,
} from "@/lib/systemSoundCatalog.js";
import {
  getEffectiveSoundSelection,
  isTaskNotificationSoundEnabled,
} from "@/lib/taskNotificationPreferences.js";

const taskNotificationAudioCache = new Map<string, HTMLAudioElement>();

const priming = new WeakSet<HTMLAudioElement>();

function getCachedAudio(url: string): HTMLAudioElement | null {
  if (typeof Audio === "undefined") {
    return null;
  }

  let audio = taskNotificationAudioCache.get(url);
  if (!audio) {
    audio = new Audio(url);
    audio.preload = "auto";
    taskNotificationAudioCache.set(url, audio);
  }
  return audio;
}

function logSoundFailure(status: string, error: unknown): void {
  logger.lifecycle.warn("[task-notification] 提示音播放失败", {
    status,
    reason: error instanceof Error ? error.name : "unknown",
  });
}

async function playAudioUrl(url: string, status: string): Promise<void> {
  try {
    const audio = getCachedAudio(url);
    if (!audio) return;
    // 用户手势激活尚未结束时，真实提醒必须接管播放器，否则会被静音或随后暂停。
    if (priming.delete(audio)) audio.muted = false;
    audio.pause();
    audio.currentTime = 0;
    await audio.play();
  } catch (error) {
    logSoundFailure(status, error);
  }
}

// 解析某行选择到最终 URL：缺资源时回退旧默认 pop 音，保证总有声音可播。
function resolveStatusSoundUrl(status: SoundEventStatus): string {
  const selection = getEffectiveSoundSelection(status);
  const url = resolveSoundAssetUrl(selection.pack, selection.cue);
  return url ?? taskNotificationPopUrl;
}

async function primeAudio(audio: HTMLAudioElement): Promise<void> {
  if (!audio.paused || priming.has(audio)) return;
  priming.add(audio);
  audio.muted = true;
  try {
    await audio.play();
  } catch (error) {
    if (priming.has(audio)) logSoundFailure("activation", error);
  } finally {
    if (priming.delete(audio)) {
      audio.pause();
      audio.muted = false;
    }
  }
}

export function prepareTerminalSounds(activateOnGesture: boolean): () => void {
  const players = new Set<HTMLAudioElement>();
  for (const status of ["completed", "failed"] as const) {
    try {
      const audio = getCachedAudio(resolveStatusSoundUrl(status));
      if (audio) players.add(audio);
    } catch (error) {
      logSoundFailure(status, error);
    }
  }
  if (!activateOnGesture || typeof document === "undefined") return () => {};
  // 手机浏览器可能要求每个音频元素在用户手势内启动过，预加载本身不能解除限制。
  const dispose = () => {
    document.removeEventListener("click", activate, true);
    document.removeEventListener("keydown", activate, true);
  };
  const activate = () => {
    dispose();
    for (const audio of players) void primeAudio(audio);
  };
  document.addEventListener("click", activate, true);
  document.addEventListener("keydown", activate, true);
  return dispose;
}

export async function playTaskNotificationSound(): Promise<void> {
  if (!isTaskNotificationSoundEnabled()) return;
  await playAudioUrl(taskNotificationPopUrl, "legacy");
}

export async function playSoundForStatus(status: SoundEventStatus): Promise<void> {
  if (!isTaskNotificationSoundEnabled()) {
    return;
  }
  await playAudioUrl(resolveStatusSoundUrl(status), status);
}

// 设置页试听：选中下拉选项即播一次，无视总开关与声音开关（force 预览），
// 保证用户关着通知也能听到候选音；非法 pack/cue 回退完成行默认选择。
export async function previewSystemSound(pack: string, cue: string): Promise<void> {
  const fallback = getEffectiveSoundSelection("completed");
  const safePack: SystemSoundPack = isSystemSoundPack(pack) ? pack : fallback.pack;
  const safeCue: SystemSoundCue = isSystemSoundCue(cue) ? cue : fallback.cue;
  const url = resolveSoundAssetUrl(safePack, safeCue) ?? taskNotificationPopUrl;
  await playAudioUrl(url, "preview");
}

// 通道回放入口：desktopNotifications 经 TaskNotificationSound 通道带 status 回来时用。
// 非法 status 直接静默：通道脏数据不得伪装成完成音（停止静默后更不能再有回退完成音的旁路）。
export async function playSoundForChannelStatus(status: string): Promise<void> {
  if (
    status !== "completed" &&
    status !== "failed" &&
    status !== "permission_request" &&
    status !== "elicitation_request"
  ) {
    return;
  }
  await playSoundForStatus(status);
}
