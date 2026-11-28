import assert from "node:assert/strict";
import test from "node:test";
import {
  HostMessageTypes,
  hostManagedExecutionStopResultResponseSchema,
  type HostManagedExecutionStopResultResponse,
} from "@zcode/shared";
import type { IZCodeAgentService } from "@zcode/services";
import { createHostManagedExecutionStopResponder } from "../src/host/hostManagedExecutionStop.js";

/**
 * 资源管理器受管执行终止的 Host 侧回帖
 * （docs/specs/resource-manager-process-session-attribution.md「终止目标标注」）。
 *
 * 请求只来自持有该目标的原 Host，所以这里没有「非归属 Host 回 done 空结果」的出口，
 * 也不裁剪调用方给的条目；目标不透明，Host 原样透传。
 */

const WORKSPACE = { workspacePath: "/tmp/ws", workspaceIdentity: "identity-a" };

interface FakeAgentService {
  calls: Array<{
    sessionId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    targets: Array<{ workId: string; target: string }>;
  }>;
  stopManagedExecutionsV4: (params: {
    sessionId: string;
    workspacePath: string;
    workspaceIdentity?: string;
    targets: Array<{ workId: string; target: string }>;
  }) => Promise<
    Array<{
      workId: string;
      outcome: "accepted" | "stale" | "failed" | "unsupported";
      reasonCode?: string;
    }>
  >;
}

function createFakeAgentService(
  outcomes: Array<{
    workId: string;
    outcome: "accepted" | "stale" | "failed" | "unsupported";
    reasonCode?: string;
  }>,
): FakeAgentService {
  const service: FakeAgentService = {
    calls: [],
    async stopManagedExecutionsV4(params) {
      service.calls.push(params);
      return outcomes;
    },
  };
  return service;
}

function responderOf(service: FakeAgentService | undefined) {
  const messages: HostManagedExecutionStopResultResponse[] = [];
  const responder = createHostManagedExecutionStopResponder({
    getAgentService: () =>
      service as unknown as Pick<IZCodeAgentService, "stopManagedExecutionsV4">,
    getWorkspace: () => (service ? WORKSPACE : undefined),
    postMessage: (message) => messages.push(message),
  });
  return { responder, messages };
}

function stopRequest(requestId: string, targets: Array<{ workId: string; target: string }>) {
  return {
    type: HostMessageTypes.ManagedExecutionStopRequest,
    requestId,
    sessionId: "session-a",
    targets,
  };
}

test("逐项回传 CLI 结论，并带上工作区身份", async () => {
  const service = createFakeAgentService([
    { workId: "w1", outcome: "accepted" },
    { workId: "w2", outcome: "stale" },
  ]);
  const { responder, messages } = responderOf(service);

  await responder.handleRequest(
    stopRequest("req-1", [
      { workId: "w1", target: "i1" },
      { workId: "w2", target: "i2" },
    ]),
  );

  assert.deepEqual(service.calls, [
    {
      workspacePath: WORKSPACE.workspacePath,
      workspaceIdentity: WORKSPACE.workspaceIdentity,
      sessionId: "session-a",
      targets: [
        { workId: "w1", target: "i1" },
        { workId: "w2", target: "i2" },
      ],
    },
  ]);
  assert.equal(messages.length, 1);
  const parsed = hostManagedExecutionStopResultResponseSchema.parse(messages[0]);
  assert.equal(parsed.requestId, "req-1");
  assert.equal(parsed.status, "done");
  assert.deepEqual(parsed.results, [
    { workId: "w1", outcome: "accepted" },
    { workId: "w2", outcome: "stale" },
  ]);
});

test("不裁剪请求条目：目标不存在也要作为逐项结论报回", async () => {
  const service = createFakeAgentService([
    { workId: "w1", outcome: "unsupported" },
    { workId: "w2", outcome: "stale" },
  ]);
  const { responder, messages } = responderOf(service);

  await responder.handleRequest(
    stopRequest("req-2", [
      { workId: "w1", target: "i1" },
      { workId: "w2", target: "i2" },
    ]),
  );

  // 丢弃条目会把「目标不存在」静默变成成功，所以两个都必须提交并各回一条。
  assert.equal(service.calls[0]?.targets.length, 2);
  const parsed = hostManagedExecutionStopResultResponseSchema.parse(messages[0]);
  assert.deepEqual(
    parsed.results?.map((item) => item.outcome),
    ["unsupported", "stale"],
  );
});

test("reasonCode 只在存在时透传", async () => {
  const service = createFakeAgentService([
    { workId: "w1", outcome: "failed", reasonCode: "fault.stop.denied" },
    { workId: "w2", outcome: "accepted" },
  ]);
  const { responder, messages } = responderOf(service);

  await responder.handleRequest(
    stopRequest("req-3", [
      { workId: "w1", target: "i1" },
      { workId: "w2", target: "i2" },
    ]),
  );

  const parsed = hostManagedExecutionStopResultResponseSchema.parse(messages[0]);
  assert.deepEqual(parsed.results, [
    { workId: "w1", outcome: "failed", reasonCode: "fault.stop.denied" },
    { workId: "w2", outcome: "accepted" },
  ]);
});

test("Agent 服务缺失时显式回 failed，不静默丢弃", async () => {
  const { responder, messages } = responderOf(undefined);

  await responder.handleRequest(stopRequest("req-4", [{ workId: "w1", target: "i1" }]));

  assert.equal(messages.length, 1);
  const parsed = hostManagedExecutionStopResultResponseSchema.parse(messages[0]);
  assert.equal(parsed.status, "failed");
  assert.ok(parsed.error);
});

test("服务抛错时回 failed 并带错误信息", async () => {
  const service: FakeAgentService = {
    calls: [],
    async stopManagedExecutionsV4() {
      throw new Error("connection lost");
    },
  };
  const { responder, messages } = responderOf(service);

  await responder.handleRequest(stopRequest("req-5", [{ workId: "w1", target: "i1" }]));

  const parsed = hostManagedExecutionStopResultResponseSchema.parse(messages[0]);
  assert.equal(parsed.status, "failed");
  assert.equal(parsed.error, "connection lost");
});

test("回帖失败不影响 Host 生命周期", async () => {
  const service = createFakeAgentService([{ workId: "w1", outcome: "accepted" }]);
  const responder = createHostManagedExecutionStopResponder({
    getAgentService: () =>
      service as unknown as Pick<IZCodeAgentService, "stopManagedExecutionsV4">,
    getWorkspace: () => WORKSPACE,
    postMessage: () => {
      throw new Error("port closed");
    },
  });

  await responder.handleRequest(stopRequest("req-6", [{ workId: "w1", target: "i1" }]));

  assert.equal(service.calls.length, 1);
});
