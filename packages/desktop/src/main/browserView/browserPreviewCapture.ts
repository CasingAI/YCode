/**
 * 浏览器画面预览采集泵（桌面 main 进程）。
 *
 * 预览不走长挂的 CDP 连续帧会话：guest 调试通道在空闲期被主动释放是既有的
 * 崩溃窗口防护（destroyed 直达 + CDP attached = 主进程 UAF），长挂会绕开它。
 * 这里改为按固定节拍重复调用一次性截图命令（与 AI 截图同一命令通道、同一
 * 表面握手与保活泵），帧与帧之间做字节比较——静止页面零帧输出，每帧独立完整
 * （均为关键帧），无 GOP 依赖。规则见 docs/specs/browser-use-preview-stream.md。
 */
import { BROWSER_PREVIEW_CODEC } from "@zcode/shared";

/** 一次预览采集会话：由标签管理者（BrowserGuestManager）签发，持有表面租约。 */
export interface BrowserPreviewCaptureSession {
  /** 采一帧当前画面；返回 JPEG 与真实像素尺寸，画面暂不可用时返回 null。 */
  captureOnce(): Promise<{ payload: Uint8Array; width: number; height: number } | null>;
  /** 标签关闭/换代/表面失效时触发；触发后当前会话不再有效，需重新获取。 */
  readonly invalidated: AbortSignal;
  /** 释放表面租约与采集占用；幂等。 */
  release(): void;
}

/** 采集泵对标签事实的读取口（由标签管理者实现）。 */
export interface BrowserPreviewCaptureSource {
  /** 获取（或复用）目标标签的长租采集会话；标签不存在或 guest 不可用返回 null。 */
  acquirePreviewCapture(tabId: string): Promise<BrowserPreviewCaptureSession | null>;
}

export interface BrowserPreviewFrameEvent {
  tabId: string;
  seq: number;
  keyframe: boolean;
  payload: Uint8Array;
  /** 尺寸变化时携带，首次帧必带；内容与手机画面流信息帧一致（编码固定 mjpeg）。 */
  meta?: { codec: string; width: number; height: number };
}

export function createBrowserPreviewCaptureController(input: {
  source: BrowserPreviewCaptureSource;
  limits: { intervalMs: number; maxWidth: number; maxHeight: number };
  log?(message: string): void;
  warn?(message: string): void;
  onFrame(frame: BrowserPreviewFrameEvent): void;
}): {
  /** 观看者引用计数：首个观看者启动采集泵，最后一个离开即停止并释放。 */
  addWatcher(tabId: string): void;
  removeWatcher(tabId: string): void;
  dispose(): void;
} {
  interface PumpState {
    watchers: number;
    /** 代次：停止/重启泵时递增，旧循环凭代次不符自行退出，不用超时掩盖。 */
    generation: number;
    seq: number;
    lastPayload: Uint8Array | null;
    lastWidth: number;
    lastHeight: number;
    hasMeta: boolean;
    session: BrowserPreviewCaptureSession | null;
    consecutiveFailures: number;
  }
  const pumps = new Map<string, PumpState>();
  let disposed = false;

  const MAX_CONSECUTIVE_FAILURES = 10;

  const delay = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function releaseSession(state: PumpState): void {
    const session = state.session;
    state.session = null;
    session?.release();
  }

  async function runPump(tabId: string, state: PumpState, generation: number): Promise<void> {
    input.log?.(`[browser-preview] capture pump start tabId=${tabId}`);
    try {
      while (!disposed && generation === state.generation && state.watchers > 0) {
        if (!state.session || state.session.invalidated.aborted) {
          releaseSession(state);
          const acquired = await input.source.acquirePreviewCapture(tabId).catch(() => null);
          if (generation !== state.generation || disposed || state.watchers <= 0) break;
          if (!acquired) {
            state.consecutiveFailures += 1;
            if (state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
              input.warn?.(
                `[browser-preview] capture acquire kept failing tabId=${tabId} ` +
                  `failures=${state.consecutiveFailures}`,
              );
              break;
            }
            await delay(input.limits.intervalMs);
            continue;
          }
          state.session = acquired;
          // 注意：这里不清零 consecutiveFailures——获取成功但取帧持续抛错时，
          // 计数必须跨轮累计到上限；复位只发生在取帧成功处。
        }
        const session = state.session;
        let frame: { payload: Uint8Array; width: number; height: number } | null = null;
        try {
          frame = await session.captureOnce();
        } catch (error) {
          // 会话失效（标签换代/表面失效）：丢弃会话，下一轮重新获取；连续失败有上限。
          input.log?.(
            `[browser-preview] capture failed tabId=${tabId} error=${error instanceof Error ? error.message : String(error)}`,
          );
          releaseSession(state);
          state.consecutiveFailures += 1;
          if (state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            input.warn?.(
              `[browser-preview] capture kept failing tabId=${tabId} failures=${state.consecutiveFailures}`,
            );
            break;
          }
          await delay(input.limits.intervalMs);
          continue;
        }
        if (generation !== state.generation || disposed || state.watchers <= 0) break;
        if (frame === null) {
          state.consecutiveFailures += 1;
          if (state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            input.warn?.(
              `[browser-preview] capture returned empty frames tabId=${tabId} failures=${state.consecutiveFailures}`,
            );
            break;
          }
        } else {
          state.consecutiveFailures = 0;
          const changed =
            state.lastPayload === null || !sameBytes(state.lastPayload, frame.payload);
          if (changed) {
            state.seq += 1;
            state.lastPayload = frame.payload;
            const metaChanged =
              !state.hasMeta ||
              state.lastWidth !== frame.width ||
              state.lastHeight !== frame.height;
            state.lastWidth = frame.width;
            state.lastHeight = frame.height;
            state.hasMeta = true;
            input.onFrame({
              tabId,
              seq: state.seq,
              keyframe: true,
              payload: frame.payload,
              // 流信息帧先于画面帧由视频会话保证；尺寸变化时重发流信息。
              ...(metaChanged
                ? { meta: { codec: BROWSER_PREVIEW_CODEC, width: frame.width, height: frame.height } }
                : {}),
            });
          }
        }
        await delay(input.limits.intervalMs);
      }
    } finally {
      releaseSession(state);
      // 泵退出后保留 watchers 计数语义：若期间又有 addWatcher，会以新代次重启。
      if (state.generation === generation) state.generation += 1;
    }
  }

  return {
    addWatcher(tabId: string): void {
      if (disposed) return;
      let state = pumps.get(tabId);
      if (!state) {
        state = {
          watchers: 0,
          generation: 0,
          seq: 0,
          lastPayload: null,
          lastWidth: 0,
          lastHeight: 0,
          hasMeta: false,
          session: null,
          consecutiveFailures: 0,
        };
        pumps.set(tabId, state);
      }
      state.watchers += 1;
      if (state.watchers === 1) {
        const generation = state.generation;
        void runPump(tabId, state, generation);
      }
    },
    removeWatcher(tabId: string): void {
      const state = pumps.get(tabId);
      if (!state) return;
      state.watchers = Math.max(0, state.watchers - 1);
      if (state.watchers === 0) {
        // 递增代次让循环退出并释放会话；计数控保留以便再次观看时复用 seq/状态。
        state.generation += 1;
        releaseSession(state);
      }
    },
    dispose(): void {
      disposed = true;
      for (const state of pumps.values()) {
        state.generation += 1;
        state.watchers = 0;
        releaseSession(state);
      }
      pumps.clear();
    },
  };
}

/**
 * 从 JPEG 字节解析真实像素尺寸（SOFn 段）。
 *
 * CDP clip 的 scale 是请求意图，实际出图尺寸以 SOF 为准——流信息必须如实，
 * 否则观看端按错误纵横比开画布。
 */
export function readJpegSize(jpeg: Uint8Array): { width: number; height: number } | null {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < jpeg.length) {
    if (jpeg[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = jpeg[offset + 1];
    // 独立标记（无长度字段）：SOI/EOI/RSTn/TEM。
    if (
      marker === 0xd8 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd9) ||
      marker === 0xff
    ) {
      offset += 2;
      continue;
    }
    const segmentLength = (jpeg[offset + 2] << 8) | jpeg[offset + 3];
    const isSof =
      (marker & 0xf0) === 0xc0 && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof && offset + 9 <= jpeg.length) {
      const height = (jpeg[offset + 5] << 8) | jpeg[offset + 6];
      const width = (jpeg[offset + 7] << 8) | jpeg[offset + 8];
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    if (segmentLength < 2) return null;
    offset += 2 + segmentLength;
  }
  return null;
}
