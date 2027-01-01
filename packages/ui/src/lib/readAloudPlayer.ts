// 助手回复朗读的播放控制器：全局唯一播放状态与音频资源所有者。
// 规则与事件顺序见 docs/specs/assistant-read-aloud.md。
import { prepareReadAloudText, splitReadAloudChunks } from "@/lib/readAloudText.js";
import { READ_ALOUD_SAMPLE_RATE, synthesizeReadAloudPcm } from "@/lib/zhimaTtsClient.js";

export type ReadAloudStatus = "idle" | "loading" | "playing";

export interface ReadAloudState {
  activeRowId: number | null;
  status: ReadAloudStatus;
}

export type ReadAloudErrorCode = "empty" | "failed";

export class ReadAloudError extends Error {
  readonly code: ReadAloudErrorCode;

  constructor(code: ReadAloudErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ReadAloudError";
    this.code = code;
  }
}

const IDLE_STATE: ReadAloudState = { activeRowId: null, status: "idle" };

let state: ReadAloudState = IDLE_STATE;
const listeners = new Set<() => void>();

let generation = 0;
let activeSource: AudioBufferSourceNode | null = null;
let activeSourceStop: (() => void) | null = null;
let audioContext: AudioContext | null = null;

export function subscribeReadAloud(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getReadAloudSnapshot(): ReadAloudState {
  return state;
}

function setState(next: ReadAloudState): void {
  if (state.activeRowId === next.activeRowId && state.status === next.status) return;
  state = next;
  for (const listener of listeners) listener();
}

type AudioContextConstructor = new () => AudioContext;

function resolveAudioContextConstructor(): AudioContextConstructor | null {
  const scope = globalThis as typeof globalThis & {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

function ensureAudioContext(): AudioContext {
  if (!audioContext) {
    const Ctor = resolveAudioContextConstructor();
    if (!Ctor) throw new Error("AudioContext unavailable");
    audioContext = new Ctor();
  }
  if (audioContext.state === "suspended") {
    // 在点击事件的同步调用栈内触发 resume，满足浏览器手势要求。
    try {
      void Promise.resolve(audioContext.resume()).catch(() => undefined);
    } catch {
      // resume 失败时由首次播放错误统一处理。
    }
  }
  return audioContext;
}

/** 释放当前音源并推进播放令牌，使所有在途合成与播放回调失效。 */
function cancelPlayback(): number {
  generation += 1;
  const source = activeSource;
  activeSource = null;
  if (source) {
    source.onended = null;
    try {
      source.stop();
    } catch {
      // 音源尚未启动或已结束时 stop 会抛错，忽略即可。
    }
    try {
      source.disconnect();
    } catch {
      // 已断开的音源再次 disconnect 会抛错，忽略即可。
    }
  }
  const stop = activeSourceStop;
  activeSourceStop = null;
  if (stop) stop();
  return generation;
}

export function stopReadAloud(): void {
  cancelPlayback();
  setState(IDLE_STATE);
}

function playBuffer(context: AudioContext, buffer: AudioBuffer, token: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (token !== generation) {
      resolve();
      return;
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    activeSource = source;
    let settled = false;
    const cleanup = () => {
      if (activeSource === source) activeSource = null;
      if (activeSourceStop === finish) activeSourceStop = null;
      source.onended = null;
      try {
        source.disconnect();
      } catch {
        // 已断开的音源再次 disconnect 会抛错，忽略即可。
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    activeSourceStop = finish;
    source.onended = finish;
    try {
      source.start();
    } catch (error) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    }
  });
}

async function playChunks(
  token: number,
  rowId: number,
  chunks: readonly string[],
  context: AudioContext,
): Promise<void> {
  const startSynth = (index: number): Promise<Float32Array> => {
    const promise = synthesizeReadAloudPcm(chunks[index]!);
    // 取消或前一段失败时预取结果可能无人等待，挂一个空处理避免未处理拒绝。
    void promise.catch(() => undefined);
    return promise;
  };

  let current = startSynth(0);
  for (let index = 0; index < chunks.length; index += 1) {
    const pcm = await current;
    if (token !== generation) return;
    if (pcm.length === 0) throw new Error("语音合成没有输出");
    const next = index + 1 < chunks.length ? startSynth(index + 1) : null;
    const buffer = context.createBuffer(1, pcm.length, READ_ALOUD_SAMPLE_RATE);
    buffer.getChannelData(0).set(pcm);
    if (token !== generation) return;
    setState({ activeRowId: rowId, status: "playing" });
    await playBuffer(context, buffer, token);
    if (token !== generation) return;
    if (!next) break;
    current = next;
  }
  if (token === generation) setState(IDLE_STATE);
}

/**
 * 切换某条回复的朗读：点击正在准备或播放的同一行则停止，点击另一行则停止旧的并开始新的。
 * 空文本或无有效文本时抛出 ReadAloudError("empty")，合成或播放失败抛出 "failed"。
 */
export async function toggleReadAloud(rowId: number, markdown: string): Promise<void> {
  const isSameActive = state.activeRowId === rowId && state.status !== "idle";
  const token = cancelPlayback();
  if (isSameActive) {
    setState(IDLE_STATE);
    return;
  }

  const text = prepareReadAloudText(markdown);
  const chunks = splitReadAloudChunks(text);
  if (chunks.length === 0) {
    setState(IDLE_STATE);
    throw new ReadAloudError("empty", "这条回复没有可朗读的文字");
  }

  let context: AudioContext;
  try {
    context = ensureAudioContext();
  } catch (error) {
    setState(IDLE_STATE);
    throw new ReadAloudError("failed", "无法启动音频播放", error);
  }

  setState({ activeRowId: rowId, status: "loading" });
  try {
    await playChunks(token, rowId, chunks, context);
  } catch (error) {
    if (token !== generation) return;
    cancelPlayback();
    setState(IDLE_STATE);
    throw new ReadAloudError("failed", "朗读失败", error);
  }
}
