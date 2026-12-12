import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { JsonLineRecord } from "#src/session/claude-native/jsonLineRecord.js";

/**
 * 单个 Claude 原生 session JSONL 的总字节上限。
 *
 * 512 MiB 远高于正常会话（长会话通常几十 MiB），只用于拦截误指向超大文件/损坏文件的
 * 读取，避免 createReadStream 把磁盘上任意大文件持续读入。超过时直接报错，不做截断。
 */
const MAX_JSONL_FILE_BYTES = 512 * 1024 * 1024;

/**
 * 单行字节上限。
 *
 * 单条 Claude 记录携带完整消息正文，16 MiB 足以覆盖极端长消息；超过说明文件结构异常
 * （例如缺少换行），继续按行解析只会把整块内容驻留在内存里。超限直接报错。
 */
const MAX_JSONL_LINE_BYTES = 16 * 1024 * 1024;

function parseJsonLine(filePath: string, line: string, lineNumber: number): JsonLineRecord {
  try {
    return JSON.parse(line) as JsonLineRecord;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`[claude-native] 解析 JSONL 失败 ${filePath}:${lineNumber} ${reason}`);
  }
}

/**
 * 逐行流式读取 JSONL 的共用实现。
 *
 * Head 版与全量版必须是同一套逐行解析/空行跳过/错误信息逻辑：两份实现一旦漂移，
 * 扫描得到的候选与真正导入时的解析结果就可能不一致。`maxLines` 为 undefined 表示读全量。
 */
async function readJsonLines(
  filePath: string,
  maxLines: number | undefined,
): Promise<JsonLineRecord[]> {
  if (maxLines !== undefined && maxLines <= 0) {
    return [];
  }

  // 先 stat 再读：防止误指向超大文件时仅仅“开始读取”就把巨量内容带进内存。
  const fileStat = await stat(filePath);
  if (fileStat.size > MAX_JSONL_FILE_BYTES) {
    throw new Error(
      `[claude-native] JSONL 文件超过大小上限 ${filePath}: ${fileStat.size} bytes > ${MAX_JSONL_FILE_BYTES}`,
    );
  }

  const records: JsonLineRecord[] = [];
  const stream = createReadStream(filePath, { encoding: "utf-8" });
  const reader = createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  let lineNumber = 0;
  try {
    for await (const line of reader) {
      lineNumber += 1;
      // 空行不计入记录，但仍占用物理行号；解析错误里的行号必须与文件真实行对应。
      if (line.trim().length === 0) {
        continue;
      }
      const lineBytes = Buffer.byteLength(line, "utf-8");
      if (lineBytes > MAX_JSONL_LINE_BYTES) {
        throw new Error(
          `[claude-native] JSONL 单行超过大小上限 ${filePath}:${lineNumber} ${lineBytes} bytes > ${MAX_JSONL_LINE_BYTES}`,
        );
      }
      records.push(parseJsonLine(filePath, line, lineNumber));
      if (maxLines !== undefined && records.length >= maxLines) {
        break;
      }
    }
    return records;
  } finally {
    reader.close();
    stream.destroy();
  }
}

export function readJsonLinesFile(filePath: string): Promise<JsonLineRecord[]> {
  return readJsonLines(filePath, undefined);
}

export function readJsonLinesFileHead(
  filePath: string,
  maxLines: number,
): Promise<JsonLineRecord[]> {
  return readJsonLines(filePath, maxLines);
}

/**
 * 逐行回调读：与 `readJsonLines` 同一套 stat 守门、单行字节守门、空行跳过与错误信息，
 * 但不把全量记录攒成数组——完整导入只需按行归约时用它，避免整文件原始记录与
 * 归约后消息数组双份驻留。行号仍是文件物理行号，解析失败立即抛错并销毁流。
 */
export async function forEachJsonLineFile(
  filePath: string,
  visit: (record: JsonLineRecord) => void,
): Promise<void> {
  const fileStat = await stat(filePath);
  if (fileStat.size > MAX_JSONL_FILE_BYTES) {
    throw new Error(
      `[claude-native] JSONL 文件超过大小上限 ${filePath}: ${fileStat.size} bytes > ${MAX_JSONL_FILE_BYTES}`,
    );
  }

  const stream = createReadStream(filePath, { encoding: "utf-8" });
  const reader = createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  let lineNumber = 0;
  try {
    for await (const line of reader) {
      lineNumber += 1;
      if (line.trim().length === 0) {
        continue;
      }
      const lineBytes = Buffer.byteLength(line, "utf-8");
      if (lineBytes > MAX_JSONL_LINE_BYTES) {
        throw new Error(
          `[claude-native] JSONL 单行超过大小上限 ${filePath}:${lineNumber} ${lineBytes} bytes > ${MAX_JSONL_LINE_BYTES}`,
        );
      }
      visit(parseJsonLine(filePath, line, lineNumber));
    }
  } finally {
    reader.close();
    stream.destroy();
  }
}
