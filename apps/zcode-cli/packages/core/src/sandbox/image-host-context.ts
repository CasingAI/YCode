// 图片宿主的调用上下文：主线程按 sessionId 现读 ImageProcessorPort（与 fetch 同构）。

import type { ImageProcessorPort, SessionId } from "@zcode/contracts";

export interface SandboxImageCallContext {
  sessionId: SessionId;
  imageProcessorPort: ImageProcessorPort;
}

export type SandboxImageHostLookup = () => SandboxImageCallContext | undefined;

export function resolveSandboxImageHostContext(input: {
  sessionId: SessionId;
  imageProcessorPort?: ImageProcessorPort;
}): SandboxImageCallContext | undefined {
  if (!input.imageProcessorPort) return undefined;
  return { sessionId: input.sessionId, imageProcessorPort: input.imageProcessorPort };
}
