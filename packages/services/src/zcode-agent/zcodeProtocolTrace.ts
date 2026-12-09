import { randomBytes } from "node:crypto";
import type { ZCodeProtocolTrace } from "@zcode/shared";

/**
 * 为单次协议请求生成 trace 关联（hex traceId 32 字符 / spanId 16 字符）。
 * Host 把它随请求下发给 CLI；CLI 侧 request_lane 阶段计时日志按同一 traceId
 * 记录，慢请求可在 Host 与 CLI 两条日志间互查（docs/specs/long-conversation-performance.md）。
 */
export function createZCodeProtocolTrace(): ZCodeProtocolTrace {
  return {
    traceId: randomBytes(16).toString("hex"),
    spanId: randomBytes(8).toString("hex"),
  };
}
