// 往 Worker 内活实例安装 emitImage：eval 返回内容可携带图片给模型看。
// guest 侧做入参形态 / mime / 字节 / 张数校验（同步抛错可 catch）；
// 主线程做规范化与按 eval 归属收集（见 host-dispatch / instance）。
// eval 启动时一次性绑定归属 token，异步续体沿闭包携带，交错 eval 不串图。

import { randomUUID } from "node:crypto";
import type { QuickJS } from "quickjs-wasi";
import {
  SANDBOX_IMAGE_ALLOWED_MIME_TYPES,
  SANDBOX_IMAGE_MAX_COUNT,
  SANDBOX_IMAGE_MAX_INPUT_BYTES,
} from "./constants.js";
import { snapshotHostArg } from "./fs-host-bridge.js";
import type { HostArg } from "./host-args.js";
import type { SandboxHostCaller } from "./worker-protocol.js";

const ALLOWED_MIME_TYPES = new Set<string>(SANDBOX_IMAGE_ALLOWED_MIME_TYPES);

/** 运行时在 eval 生命周期里驱动的绑定窗口。 */
export interface SandboxImageEmitController {
  /** evalCode 前调用：允许本次 eval 在启动同步窗口绑定 emit 能力。 */
  armBind(evalRequestId: number): void;
  /** evalCode 同步返回后调用：关闭绑定窗口，之后的调用拿不到绑定。 */
  disarmBind(): void;
  /** 本次 eval 超出 4 张上限、未交付给主线程的图片张数（结算时读取）。 */
  droppedFor(evalRequestId: number): number;
  /** eval 结算后调用：释放该 eval 的绑定 token。 */
  releaseEval(evalRequestId: number): void;
}

export function installSandboxImage(
  vm: QuickJS,
  host: SandboxHostCaller,
  reportError: (text: string) => void,
): SandboxImageEmitController {
  let armedEvalRequestId: number | undefined;
  const bindings = new Map<string, { evalRequestId: number; count: number; dropped: number }>();

  using bindFn = vm.newFunction("__sandboxEmitBind", () => {
    if (armedEvalRequestId === undefined) {
      throw new Error("emitImage is only available inside an evaluation");
    }
    const evalRequestId = armedEvalRequestId;
    armedEvalRequestId = undefined;
    const token = randomUUID();
    bindings.set(token, { evalRequestId, count: 0, dropped: 0 });
    return vm.newString(token);
  });
  vm.setProp(vm.global, "__sandboxEmitBind", bindFn);

  using dropFn = vm.newFunction("__sandboxEmitDropped", (tokenArg) => {
    const token = snapshotHostArg(vm, tokenArg);
    const tokenValue = token.kind === "string" ? token.value : undefined;
    const binding = tokenValue === undefined ? undefined : bindings.get(tokenValue);
    if (!binding) {
      throw new Error("emitImage binding is invalid or the evaluation has ended");
    }
    binding.dropped += 1;
    return vm.undefined;
  });
  vm.setProp(vm.global, "__sandboxEmitDropped", dropFn);

  using emitFn = vm.newFunction("__sandboxEmitImage", (...args) => {
    const tokenArg = snapshotHostArg(vm, args[0]);
    const token = tokenArg.kind === "string" ? tokenArg.value : undefined;
    const binding = token === undefined ? undefined : bindings.get(token);
    if (!binding) {
      throw new Error("emitImage binding is invalid or the evaluation has ended");
    }
    if (binding.count >= SANDBOX_IMAGE_MAX_COUNT) {
      // 超限图片只计数丢弃，不中断脚本也不连同前 4 张一起失败。
      binding.dropped += 1;
      return vm.undefined;
    }
    const bytesArg = snapshotHostArg(vm, args[1]);
    const base64Arg = snapshotHostArg(vm, args[2]);
    const mimeArg = snapshotHostArg(vm, args[3]);
    const mimeType = mimeArg.kind === "string" ? mimeArg.value : "image/png";
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      throw new TypeError(`emitImage supports image/png, image/jpeg, image/webp; got ${mimeType}`);
    }
    if (imageInputBytes(bytesArg, base64Arg) > SANDBOX_IMAGE_MAX_INPUT_BYTES) {
      throw new Error(`emitImage image exceeds ${SANDBOX_IMAGE_MAX_INPUT_BYTES} bytes`);
    }
    binding.count += 1;
    void host
      .call(
        "image.emit",
        [
          bytesArg.kind === "bytes" ? bytesArg : { kind: "undefined" },
          base64Arg.kind === "string" ? base64Arg : { kind: "undefined" },
          { kind: "string", value: mimeType },
        ],
        { evalRequestId: binding.evalRequestId },
      )
      .catch((error: unknown) => {
        reportError(`emitImage failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    return vm.undefined;
  });
  vm.setProp(vm.global, "__sandboxEmitImage", emitFn);

  vm.evalCode(IMAGE_GUEST_BOOTSTRAP).dispose();

  return {
    armBind(evalRequestId) {
      armedEvalRequestId = evalRequestId;
    },
    disarmBind() {
      armedEvalRequestId = undefined;
    },
    droppedFor(evalRequestId) {
      let dropped = 0;
      for (const binding of bindings.values()) {
        if (binding.evalRequestId === evalRequestId) dropped += binding.dropped;
      }
      return dropped;
    },
    releaseEval(evalRequestId) {
      for (const [token, binding] of bindings) {
        if (binding.evalRequestId === evalRequestId) bindings.delete(token);
      }
    },
  };
}

function imageInputBytes(bytesArg: HostArg, base64Arg: HostArg): number {
  if (bytesArg.kind === "bytes") return bytesArg.value.byteLength;
  if (base64Arg.kind !== "string") return 0;
  const value = base64Arg.value;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
}

// guest 侧：__sandboxMakeEmit(token) 返回绑定本 eval 的 emitImage(image)。
// 入参归一与同步校验都在 guest 里完成，错误可被调用方 try/catch。
const IMAGE_GUEST_BOOTSTRAP = `
(function () {
  var MAX_BYTES = ${SANDBOX_IMAGE_MAX_INPUT_BYTES};
  var MAX_COUNT = ${SANDBOX_IMAGE_MAX_COUNT};
  var ALLOWED = { "image/png": 1, "image/jpeg": 1, "image/webp": 1 };
  function base64ByteLength(base64) {
    var padding = base64.slice(-2) === "==" ? 2 : base64.slice(-1) === "=" ? 1 : 0;
    return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
  }
  function normalize(image) {
    var bytes = null;
    var base64 = null;
    var mimeType = "image/png";
    if (typeof globalThis.TinyImage === "function" && image instanceof globalThis.TinyImage) {
      bytes = image.bytes;
      mimeType = image.mimeType;
    } else if (image instanceof Uint8Array) {
      bytes = image;
    } else if (typeof image === "string") {
      var match = /^data:(image\\/[a-z0-9.+-]+);base64,([\\s\\S]*)$/i.exec(image);
      if (!match) throw new TypeError("emitImage string input must be a data: URL");
      mimeType = match[1].toLowerCase();
      base64 = match[2].replace(/\\s+/g, "");
    } else if (image && typeof image === "object") {
      if (image.mimeType != null) mimeType = String(image.mimeType).toLowerCase();
      if (image.bytes instanceof Uint8Array) bytes = image.bytes;
      else if (typeof image.base64 === "string") base64 = image.base64.replace(/\\s+/g, "");
      else throw new TypeError("emitImage expects { bytes: Uint8Array } or { base64: string }");
    } else {
      throw new TypeError("emitImage expects image bytes, { bytes | base64, mimeType }, or a data: URL");
    }
    if (!ALLOWED[mimeType]) {
      throw new TypeError("emitImage supports image/png, image/jpeg, image/webp; got " + mimeType);
    }
    if (bytes) {
      if (bytes.byteLength === 0) throw new TypeError("emitImage image data is empty");
      if (bytes.byteLength > MAX_BYTES) throw new Error("emitImage image exceeds 8 MB limit");
      return [bytes, null, mimeType];
    }
    if (!base64) throw new TypeError("emitImage image data is empty");
    if (base64ByteLength(base64) > MAX_BYTES) throw new Error("emitImage image exceeds 8 MB limit");
    return [null, base64, mimeType];
  }
  globalThis.__sandboxMakeEmit = function (token) {
    var used = 0;
    return function emitImage(image) {
      if (used >= MAX_COUNT) {
        used += 1;
        __sandboxEmitDropped(token);
        return;
      }
      var parts = normalize(image);
      used += 1;
      __sandboxEmitImage(token, parts[0], parts[1], parts[2]);
    };
  };
})();
`;
