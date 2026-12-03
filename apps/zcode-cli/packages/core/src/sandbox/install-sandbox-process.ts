// 往 guest 安装只读 process 常量面：platform / arch 常量与 cwd() 读槽。
// platform / arch 取 Worker 自身进程的值（与会话 fs 同一台运行时机器），启动即常量。
// cwd 的唯一事实源在主线程：每次 eval 前现读会话 workingDirectory 并随 eval
// 消息下发，Worker 执行源码前经 setSandboxProcessCwd 刷新；不缓存创建实例时的值。
// 错误在 guest 内构造以保留 err.code（宿主函数抛出的 Error 经桥会丢 code）。
// 排除项与理由见 docs/specs/sandbox-system-tool.md「只读 process 与 path 平台信息」。

import type { QuickJS } from "quickjs-wasi";

const PROCESS_CWD_SLOT = "__sandboxProcessCwd";

export function installSandboxProcess(vm: QuickJS): void {
  // platform / arch 是固定标识符集合，直接作为字面量进入 bootstrap。
  vm
    .evalCode(
      `(function () {
  globalThis.${PROCESS_CWD_SLOT} = undefined;
  var sandboxProcess = {
    platform: ${JSON.stringify(process.platform)},
    arch: ${JSON.stringify(process.arch)},
    cwd: function () {
      var cwd = globalThis.${PROCESS_CWD_SLOT};
      if (typeof cwd !== "string" || cwd === "") {
        var err = new Error("process.cwd is unavailable: this sandbox session has no filesystem host.");
        err.code = "SANDBOX_CWD_UNAVAILABLE";
        throw err;
      }
      return cwd;
    },
  };
  globalThis.process = Object.freeze(sandboxProcess);
})();`,
    )
    .dispose();
}

/** 主线程每次 eval 下发的 cwd 在执行源码前刷新到 guest 槽位；undefined 即清空。 */
export function setSandboxProcessCwd(vm: QuickJS, cwd: string | undefined): void {
  if (cwd === undefined) {
    vm.setProp(vm.global, PROCESS_CWD_SLOT, vm.undefined);
    return;
  }
  const handle = vm.newString(cwd);
  vm.setProp(vm.global, PROCESS_CWD_SLOT, handle);
  handle.dispose();
}
