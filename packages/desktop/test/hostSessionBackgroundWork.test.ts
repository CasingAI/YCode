import assert from "node:assert/strict";
import test from "node:test";
import {
  HostMessageTypes,
  hostSessionBackgroundWorksCleanupResultResponseSchema,
  type HostSessionBackgroundWorksCleanupResultResponse,
} from "@zcode/shared";
import type { IZCodeAgentService } from "@zcode/services";
import type { V4SessionBackgroundWorksResult } from "@zcode/shared";
import { createHostSessionBackgroundWorkResponder } from "../src/host/hostSessionBackgroundWork.js";

/**
 * 资源管理器「停止后台工作」的 Host 侧结算
 * （docs/specs/archive-running-session-gate.md）。
 *
 * 清理 = 请求结算（cancelBackgroundWork 命令链路），不是杀进程；
 * 枚举为空的 Host 必须回空结果（非归属出口），不盲发 cancel。
 */

const WORKSPACE = { workspacePath: "/tmp/ws" };

interface FakeAgentService {
  sessionBackgroundWorksV4: (params: {
    workspacePath: string;
    sessionId: string;
  }) => Promise<V4SessionBackgroundWorksResult>;
  cancelSessionBackgroundWorksV4: (params: {
    sessionId: string;
    workIds: string[];
  }) => Promise<
    Array<{ workId: string; outcome: "cancelled" | "rejected" | "failed"; reasonCode?: string }>
  >;
  enumCalls: number;
  cancelCalls: Array<{ sessionId: string; workIds: string[] }>;
}

function createFakeAgentService(
  enumResult: V4SessionBackgroundWorksResult,
): FakeAgentService {
  const service: FakeAgentService = {
    enumCalls: 0,
    cancelCalls: [],
    async sessionBackgroundWorksV4() {
      service.enumCalls += 1;
      return enumResult;
    },
    async cancelSessionBackgroundWorksV4(params) {
      service.cancelCalls.push(params);
      return params.workIds.map((workId) => ({ workId, outcome: "cancelled" as const }));
    },
  };
  return service;
}

function responderOf(service: FakeAgentService | undefined) {
  const messages: HostSessionBackgroundWorksCleanupResultResponse[] = [];
  const responder = createHostSessionBackgroundWorkResponder({
    getAgentService: () =>
      service as unknown as Pick<
        IZCodeAgentService,
        "sessionBackgroundWorksV4" | "cancelSessionBackgroundWorksV4"
      >,
    getWorkspace: () => (service ? WORKSPACE : undefined),
    postMessage: (message) => messages.push(message),
  });
  return { responder, messages };
}

function cleanupRequest(requestId: string, workIds?: string[]) {
  return {
    type: HostMessageTypes.SessionBackgroundWorksCleanupRequest,
    requestId,
    sessionId: "session-a",
    ...(workIds ? { workIds } : {}),
  };
}

test("枚举命中：一键清理提交全部 workId 并逐项回 outcome", async () => {
  const service = createFakeAgentService({
    kind: "works",
    works: [
      { workId: "w1", kind: "bash", status: "running" },
      { workId: "w2", kind: "subagent", status: "running" },
    ],
  });
  const { responder, messages } = responderOf(service);
  await responder.handleRequest(cleanupRequest("req-1"));
  assert.equal(service.enumCalls, 1);
  assert.deepEqual(service.cancelCalls, [
    { workspacePath: WORKSPACE.workspacePath, sessionId: "session-a", workIds: ["w1", "w2"] },
  ]);
  assert.equal(messages.length, 1);
  const parsed = hostSessionBackgroundWorksCleanupResultResponseSchema.parse(messages[0]);
  assert.equal(parsed.requestId, "req-1");
  assert.equal(parsed.status, "done");
  assert.deepEqual(
    parsed.results?.map((item) => item.outcome),
    ["cancelled", "cancelled"],
  );
});

test("枚举为空：回 done 空结果且不发 cancel（非归属 Host 出口）", async () => {
  const service = createFakeAgentService({ kind: "works", works: [] });
  const { responder, messages } = responderOf(service);
  await responder.handleRequest(cleanupRequest("req-2", ["w1"]));
  assert.equal(service.enumCalls, 1);
  assert.equal(service.cancelCalls.length, 0);
  assert.equal(messages.length, 1);
  const parsed = hostSessionBackgroundWorksCleanupResultResponseSchema.parse(messages[0]);
  assert.equal(parsed.status, "done");
  assert.deepEqual(parsed.results, []);
});

test("旧 CLI 不支持枚举：原样回 unsupported", async () => {
  const service = createFakeAgentService({ kind: "unsupported" });
  const { responder, messages } = responderOf(service);
  await responder.handleRequest(cleanupRequest("req-3"));
  assert.equal(service.cancelCalls.length, 0);
  const parsed = hostSessionBackgroundWorksCleanupResultResponseSchema.parse(messages[0]);
  assert.equal(parsed.status, "unsupported");
});

test("CLI 运行时不可达：原样回 unavailable", async () => {
  const service = createFakeAgentService({ kind: "unavailable" });
  const { responder, messages } = responderOf(service);
  await responder.handleRequest(cleanupRequest("req-4"));
  const parsed = hostSessionBackgroundWorksCleanupResultResponseSchema.parse(messages[0]);
  assert.equal(parsed.status, "unavailable");
});

test("agentService 缺失：显式回 failed，不静默丢弃", async () => {
  const { responder, messages } = responderOf(undefined);
  await responder.handleRequest(cleanupRequest("req-5"));
  assert.equal(messages.length, 1);
  const parsed = hostSessionBackgroundWorksCleanupResultResponseSchema.parse(messages[0]);
  assert.equal(parsed.status, "failed");
  assert.ok(parsed.error);
});

test("回帖失败不影响 Host 生命周期（postMessage 抛错被吞掉）", async () => {
  const service = createFakeAgentService({ kind: "works", works: [] });
  const responder = createHostSessionBackgroundWorkResponder({
    getAgentService: () =>
      service as unknown as Pick<
        IZCodeAgentService,
        "sessionBackgroundWorksV4" | "cancelSessionBackgroundWorksV4"
      >,
    getWorkspace: () => WORKSPACE,
    postMessage: () => {
      throw new Error("port closed");
    },
  });
  await responder.handleRequest(cleanupRequest("req-6"));
  assert.equal(service.enumCalls, 1);
});
