// 往 Worker 内活实例安装 TinyImage：仅持有压缩字节与元数据，不碰像素数组。
// guest 负责入参校验与不可变封装；解码/裁剪/缩放/离线识别全部经宿主端口在主线程的
// 独立图片工作线程完成。构造与每次操作都会复验返回元数据，避免半成品实例流入 guest。

import type { JSValueHandle, QuickJS } from "quickjs-wasi";
import type {
  SandboxTinyImageIconsResult,
  SandboxTinyImageInspectResult,
  SandboxTinyImageOcrResult,
  SandboxTinyImageProcessResult,
} from "@zcode/contracts";
import { TINY_IMAGE_GUEST_BOOTSTRAP } from "./tiny-image-guest-bootstrap.js";
import { hostAsyncFunction } from "./fs-host-bridge.js";
import type { HostArg } from "./host-args.js";
import type { SandboxHostCaller } from "./worker-protocol.js";

const UNDEFINED_ARG: HostArg = { kind: "undefined" };

export function installSandboxTinyImage(vm: QuickJS, host: SandboxHostCaller): void {
  using inspectFn = hostAsyncFunction(vm, "__sandboxTinyImageInspect", async (args) => {
    const result = (await host.call("tinyImage.inspect", [
      args[0] ?? UNDEFINED_ARG,
    ])) as SandboxTinyImageInspectResult;
    return vm.newString(JSON.stringify(result));
  });
  vm.setProp(vm.global, "__sandboxTinyImageInspect", inspectFn);

  using cropFn = hostAsyncFunction(vm, "__sandboxTinyImageCrop", async (args) => {
    const result = (await host.call("tinyImage.crop", [
      args[0] ?? UNDEFINED_ARG,
      args[1] ?? UNDEFINED_ARG,
      args[2] ?? UNDEFINED_ARG,
      args[3] ?? UNDEFINED_ARG,
      args[4] ?? UNDEFINED_ARG,
      args[5] ?? UNDEFINED_ARG,
    ])) as SandboxTinyImageProcessResult;
    return toGuestImage(vm, result);
  });
  vm.setProp(vm.global, "__sandboxTinyImageCrop", cropFn);

  using resizeFn = hostAsyncFunction(vm, "__sandboxTinyImageResize", async (args) => {
    const result = (await host.call("tinyImage.resize", [
      args[0] ?? UNDEFINED_ARG,
      args[1] ?? UNDEFINED_ARG,
      args[2] ?? UNDEFINED_ARG,
      args[3] ?? UNDEFINED_ARG,
      args[4] ?? UNDEFINED_ARG,
    ])) as SandboxTinyImageProcessResult;
    return toGuestImage(vm, result);
  });
  vm.setProp(vm.global, "__sandboxTinyImageResize", resizeFn);

  using ocrFn = hostAsyncFunction(vm, "__sandboxTinyImageOcr", async (args) => {
    const result = (await host.call("tinyImage.ocr", [
      args[0] ?? UNDEFINED_ARG,
      args[1] ?? UNDEFINED_ARG,
      args[2] ?? UNDEFINED_ARG,
      args[3] ?? UNDEFINED_ARG,
    ])) as SandboxTinyImageOcrResult;
    return vm.newString(JSON.stringify(result));
  });
  vm.setProp(vm.global, "__sandboxTinyImageOcr", ocrFn);

  using iconsFn = hostAsyncFunction(vm, "__sandboxTinyImageIcons", async (args) => {
    const result = (await host.call("tinyImage.icons", [
      args[0] ?? UNDEFINED_ARG,
      args[1] ?? UNDEFINED_ARG,
    ])) as SandboxTinyImageIconsResult;
    return vm.newString(JSON.stringify(result));
  });
  vm.setProp(vm.global, "__sandboxTinyImageIcons", iconsFn);

  vm.evalCode(TINY_IMAGE_GUEST_BOOTSTRAP).dispose();
}

function toGuestImage(vm: QuickJS, value: SandboxTinyImageProcessResult): JSValueHandle {
  const obj = vm.newObject();
  using bytes = vm.newUint8Array(value.data);
  obj.setProp("bytes", bytes);
  using mimeType = vm.newString(value.mimeType);
  obj.setProp("mimeType", mimeType);
  using width = vm.newNumber(value.width);
  obj.setProp("width", width);
  using height = vm.newNumber(value.height);
  obj.setProp("height", height);
  return obj;
}
