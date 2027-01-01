// 本地朗读合成：用内嵌的芝麻 TTS（di404/zhima-tts）WASM 合成器与模型在设备上生成 24kHz PCM。
// 上游仓库未提供许可证文件，资源来源见 zhimaTtsAssets.generated.ts。
// 状态归属：本模块只缓存已实例化的 WASM 与已装载模型，合成请求串行执行；播放状态由 readAloudPlayer 持有。
import {
  ZHIMA_G2P_10KB_BASE64,
  ZHIMA_G2P_WASM_BASE64,
  ZHIMA_TTS_WASM_BASE64,
  ZHIMA_VOICE_2KB_BASE64,
} from "@/lib/zhimaTtsAssets.generated.js";

export const READ_ALOUD_SAMPLE_RATE = 24000;

interface WasmExports {
  memory: WebAssembly.Memory;
  wasm_alloc(size: number): number;
  wasm_reset(): void;
  wasm_reset_all(): void;
}

interface G2pExports extends WasmExports {
  g2p_load(ptr: number, size: number): number;
  g2p_convert(textPtr: number): number;
  g2p_out_ptr(): number;
}

interface TtsExports extends WasmExports {
  tts_load(ptr: number, size: number): number;
  tts_synth(textPtr: number): number;
  tts_pcm_ptr(): number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function decodeBase64Asset(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function instantiate<T extends WasmExports>(base64: string): Promise<T> {
  if (typeof WebAssembly === "undefined") {
    throw new Error("WebAssembly unavailable");
  }
  const bytes = decodeBase64Asset(base64);
  // TS 的 BufferSource 重载把返回值标成 Instance，运行时实际是 { module, instance }。
  const result = (await WebAssembly.instantiate(bytes, {})) as unknown as {
    instance: WebAssembly.Instance;
  };
  return result.instance.exports as unknown as T;
}

let g2pPromise: Promise<G2pExports> | null = null;
let ttsPromise: Promise<TtsExports> | null = null;
let g2pModelLoaded = false;
let ttsModelLoaded = false;

function getG2p(): Promise<G2pExports> {
  g2pPromise ??= instantiate<G2pExports>(ZHIMA_G2P_WASM_BASE64);
  return g2pPromise;
}

function getTts(): Promise<TtsExports> {
  ttsPromise ??= instantiate<TtsExports>(ZHIMA_TTS_WASM_BASE64);
  return ttsPromise;
}

function loadModel(
  ex: WasmExports,
  loadFn: (ptr: number, size: number) => number,
  base64: string,
  label: string,
): void {
  // 同一 WASM 实例一次只装一个模型；重置全部内存后再写入模型字节。
  const bytes = decodeBase64Asset(base64);
  ex.wasm_reset_all();
  const ptr = ex.wasm_alloc(bytes.length);
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  if (!loadFn.call(ex, ptr, bytes.length)) {
    throw new Error(`语音模型加载失败：${label}`);
  }
}

function passText(ex: WasmExports, text: string): number {
  ex.wasm_reset();
  const utf8 = encoder.encode(text);
  const ptr = ex.wasm_alloc(utf8.length + 1);
  const memory = new Uint8Array(ex.memory.buffer);
  memory.set(utf8, ptr);
  memory[ptr + utf8.length] = 0;
  return ptr;
}

let synthQueue: Promise<unknown> = Promise.resolve();

function enqueueSynth<T>(task: () => Promise<T>): Promise<T> {
  const run = synthQueue.then(task, task);
  synthQueue = run.catch(() => undefined);
  return run;
}

async function toReading(text: string): Promise<string> {
  const ex = await getG2p();
  if (!g2pModelLoaded) {
    loadModel(ex, ex.g2p_load, ZHIMA_G2P_10KB_BASE64, "g2p");
    g2pModelLoaded = true;
  }
  const len = ex.g2p_convert(passText(ex, text));
  if (len <= 0) return "";
  return decoder.decode(new Uint8Array(ex.memory.buffer, ex.g2p_out_ptr(), len));
}

async function toPcm(reading: string): Promise<Float32Array> {
  const ex = await getTts();
  if (!ttsModelLoaded) {
    loadModel(ex, ex.tts_load, ZHIMA_VOICE_2KB_BASE64, "2kb");
    ttsModelLoaded = true;
  }
  const count = ex.tts_synth(passText(ex, reading));
  if (count <= 0) throw new Error("语音合成没有输出");
  // 复制出 WASM 内存，避免下一次合成重置内存后数据失效。
  return new Float32Array(ex.memory.buffer, ex.tts_pcm_ptr(), count).slice();
}

/** 把纯文本合成为 24kHz 单声道浮点 PCM。并发调用按顺序执行。 */
export function synthesizeReadAloudPcm(text: string): Promise<Float32Array> {
  const trimmed = text.trim();
  if (!trimmed) return Promise.reject(new Error("朗读文本为空"));
  return enqueueSynth(async () => {
    const reading = await toReading(trimmed);
    if (!reading.trim()) throw new Error("文本无法转换为拼音");
    return toPcm(reading);
  });
}
