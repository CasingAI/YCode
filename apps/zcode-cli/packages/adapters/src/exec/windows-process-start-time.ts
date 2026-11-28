/**
 * 进程创建时间（Windows 进程实例身份）。
 *
 * 资源管理器要判断「这一行还是不是当初那一次执行」，只有 PID 不够：PID 会被复用。
 * 采样侧（packages/services 的进程表读取）用 `Win32_Process.CreationDate` 换算成
 * `windows-utc-us:<微秒>`；这里用 `GetProcessTimes` 直接读同一个内核字段（FILETIME，
 * 100ns 粒度），编码成同一格式，两侧因此可以逐字比较。
 *
 * 为什么不走 PowerShell：这要在每次后台执行启动时读一次，也要在停止前同步复核一次。
 * 起进程查询会引入数百毫秒抖动，同步复核还会引入 await 间隙；原生调用两者都避免。
 */
import type * as Koffi from "koffi";

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** FILETIME 的纪元（1601-01-01 UTC）到 Unix 纪元之间的 100ns 刻度数。 */
const FILETIME_UNIX_EPOCH_TICKS = 116_444_736_000_000_000n;
const TICKS_PER_MICROSECOND = 10n;
/** 与 packages/services/src/process/windowsProcessListAsync.ts 保持同一编码，不得单独演化。 */
const WINDOWS_PROCESS_START_TIME_PREFIX = "windows-utc-us:";

type WindowsProcessHandle = object;

interface WindowsProcessStartTimeApi {
  /** 读进程创建时间；进程不存在或权限不足时返回 undefined。 */
  readStartTime(pid: number): string | undefined;
}

interface WindowsFileTime {
  dwLowDateTime: number;
  dwHighDateTime: number;
}

let nativeApiPromise: Promise<WindowsProcessStartTimeApi | undefined> | undefined;
let resolvedNativeApi: WindowsProcessStartTimeApi | undefined;

/** FILETIME 100ns 刻度 → 采样侧同一格式；非正数（无创建时间）返回 undefined。 */
export function formatWindowsProcessStartTime(ticks: bigint): string | undefined {
  if (ticks <= 0n) return undefined;
  const micros = (ticks - FILETIME_UNIX_EPOCH_TICKS) / TICKS_PER_MICROSECOND;
  return `${WINDOWS_PROCESS_START_TIME_PREFIX}${micros}`;
}

/** 读取进程创建时间（首次调用加载原生模块）。 */
export async function readWindowsProcessStartTimeAsync(pid: number): Promise<string | undefined> {
  if (process.platform !== "win32") return undefined;
  const api = await loadWindowsProcessStartTimeApi();
  return api?.readStartTime(pid);
}

/**
 * 同步复核进程创建时间。
 *
 * 只服务「校验与停止之间不经过异步等待」的停止路径：原生模块尚未加载时返回
 * undefined，调用方按身份不可确认处理（fail closed），绝不退回按 PID 终止。
 */
export function readWindowsProcessStartTimeSync(pid: number): string | undefined {
  if (process.platform !== "win32") return undefined;
  return resolvedNativeApi?.readStartTime(pid);
}

async function loadWindowsProcessStartTimeApi(): Promise<WindowsProcessStartTimeApi | undefined> {
  nativeApiPromise ??= createWindowsProcessStartTimeApi().then((api) => {
    resolvedNativeApi = api;
    return api;
  });
  return await nativeApiPromise;
}

async function createWindowsProcessStartTimeApi(): Promise<
  WindowsProcessStartTimeApi | undefined
> {
  try {
    const koffiModule = await import("koffi");
    const koffi = ("default" in koffiModule ? koffiModule.default : koffiModule) as typeof Koffi;
    const kernel32 = koffi.load("kernel32.dll");
    const handleType = koffi.pointer("HANDLE", koffi.opaque());
    const fileTime = koffi.struct("FILETIME", {
      dwLowDateTime: "uint32",
      dwHighDateTime: "uint32",
    });
    const openProcess = kernel32.func("__stdcall", "OpenProcess", handleType, [
      "uint32",
      "bool",
      "uint32",
    ]);
    const getProcessTimes = kernel32.func("__stdcall", "GetProcessTimes", "bool", [
      handleType,
      koffi.pointer(fileTime),
      koffi.pointer(fileTime),
      koffi.pointer(fileTime),
      koffi.pointer(fileTime),
    ]);
    const closeHandle = kernel32.func("__stdcall", "CloseHandle", "bool", [handleType]);

    return {
      readStartTime(pid) {
        if (!Number.isInteger(pid) || pid <= 0) return undefined;
        // 只需要查询权限：PROCESS_QUERY_LIMITED_INFORMATION 对受保护进程也更宽松。
        const handle = openProcess(
          PROCESS_QUERY_LIMITED_INFORMATION,
          false,
          pid,
        ) as WindowsProcessHandle | null;
        if (!handle) return undefined;
        try {
          const creation: WindowsFileTime = { dwLowDateTime: 0, dwHighDateTime: 0 };
          const exit: WindowsFileTime = { dwLowDateTime: 0, dwHighDateTime: 0 };
          const kernel: WindowsFileTime = { dwLowDateTime: 0, dwHighDateTime: 0 };
          const user: WindowsFileTime = { dwLowDateTime: 0, dwHighDateTime: 0 };
          if (!getProcessTimes(handle, creation, exit, kernel, user)) return undefined;
          const ticks =
            (BigInt(creation.dwHighDateTime >>> 0) << 32n) + BigInt(creation.dwLowDateTime >>> 0);
          return formatWindowsProcessStartTime(ticks);
        } finally {
          closeHandle(handle);
        }
      },
    } satisfies WindowsProcessStartTimeApi;
  } catch {
    // 原生模块不可用时只是「不能确认身份」：受管终止因此不发布，其他能力不受影响。
    return undefined;
  }
}
