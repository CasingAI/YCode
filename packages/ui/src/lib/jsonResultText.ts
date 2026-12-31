// 展开态工具结果的 JSON 识别与格式化。
// 规则见 docs/specs/tool-result-json-presentation.md：
// 只识别完整的 JSON 对象/数组；只在展开渲染路径调用；识别结果进有界内存缓存，
// 不持久化；超长输入/输出跳过解析，直接按原文展示。

export type JsonResultPresentationKind = "json" | "plain" | "oversized";

export interface JsonResultPresentation {
  kind: JsonResultPresentationKind;
  text: string;
}

/** 原始文本超过该长度时不再尝试 JSON.parse，直接按原文展示。 */
export const JSON_RESULT_MAX_SOURCE_LENGTH = 200_000;
/** 格式化结果超过该长度时放弃格式化，直接按原文展示。 */
export const JSON_RESULT_MAX_FORMATTED_LENGTH = 400_000;
/** 缓存最多保留的条目数。 */
export const JSON_RESULT_CACHE_MAX_ENTRIES = 32;
/** 缓存键长与结果文本长的总预算（UTF-16 字符数）。 */
export const JSON_RESULT_CACHE_MAX_CHARS = 512_000;

interface JsonResultCacheEntry {
  kind: "json" | "plain";
  text: string;
  weight: number;
}

// Map 的插入顺序即 LRU 顺序：读取命中后重新插入，淘汰时从队首丢弃。
const resultCache = new Map<string, JsonResultCacheEntry>();
let resultCacheChars = 0;

function entryWeight(key: string, value: string): number {
  return key.length + value.length;
}

function readCachedResult(key: string): JsonResultCacheEntry | undefined {
  const entry = resultCache.get(key);
  if (!entry) return undefined;
  resultCache.delete(key);
  resultCache.set(key, entry);
  return entry;
}

function writeCachedResult(key: string, kind: JsonResultCacheEntry["kind"], text: string): void {
  const weight = entryWeight(key, text);
  if (weight > JSON_RESULT_CACHE_MAX_CHARS) return;

  const existing = resultCache.get(key);
  if (existing) {
    resultCache.delete(key);
    resultCacheChars -= existing.weight;
  }
  resultCache.set(key, { kind, text, weight });
  resultCacheChars += weight;

  while (
    resultCache.size > JSON_RESULT_CACHE_MAX_ENTRIES ||
    resultCacheChars > JSON_RESULT_CACHE_MAX_CHARS
  ) {
    const oldestKey = resultCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = resultCache.get(oldestKey);
    resultCache.delete(oldestKey);
    if (oldest) resultCacheChars -= oldest.weight;
  }
}

function parseJsonObjectOrArray(trimmed: string): unknown {
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 把工具结果文本转换成展示形态。
 * 命中缓存时直接复用上次的识别与格式化结果；未命中才解析。
 */
export function presentJsonResultText(text: string): JsonResultPresentation {
  if (text.length > JSON_RESULT_MAX_SOURCE_LENGTH) {
    return { kind: "oversized", text };
  }

  const trimmed = text.trim();
  const isCandidate = trimmed.startsWith("{") || trimmed.startsWith("[");
  if (!isCandidate) {
    return { kind: "plain", text };
  }

  const cached = readCachedResult(text);
  if (cached) {
    return { kind: cached.kind, text: cached.text };
  }

  const parsed = parseJsonObjectOrArray(trimmed);
  if (parsed === undefined) {
    writeCachedResult(text, "plain", text);
    return { kind: "plain", text };
  }

  let formatted: string | undefined;
  try {
    formatted = JSON.stringify(parsed, null, 2);
  } catch {
    formatted = undefined;
  }
  if (formatted === undefined) {
    writeCachedResult(text, "plain", text);
    return { kind: "plain", text };
  }
  if (formatted.length > JSON_RESULT_MAX_FORMATTED_LENGTH) {
    return { kind: "oversized", text };
  }

  writeCachedResult(text, "json", formatted);
  return { kind: "json", text: formatted };
}

export function getJsonResultPresentationCacheStatsForTest(): {
  entries: number;
  totalChars: number;
} {
  return { entries: resultCache.size, totalChars: resultCacheChars };
}

export function resetJsonResultPresentationCacheForTest(): void {
  resultCache.clear();
  resultCacheChars = 0;
}
