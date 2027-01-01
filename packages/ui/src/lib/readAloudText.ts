// 助手回复朗读的文本预处理：把 Markdown 回复清理成适合语音合成的纯文本，并按句子切分。
// 规则见 docs/specs/assistant-read-aloud.md。

const FENCED_CODE = /^[ \t]*(?:```|~~~)[\s\S]*?^[ \t]*(?:```|~~~)[ \t]*$/gm;
const UNCLOSED_FENCED_CODE = /^[ \t]*(?:```|~~~)[\s\S]*$/m;
const INLINE_CODE = /`+[^`]*?`+/g;
const IMAGE = /!\[[^\]]*\]\((?:[^()]|\([^)]*\))*\)/g;
const IMAGE_REF = /!\[[^\]]*\]\[[^\]]*\]/g;
const LINK = /\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g;
const LINK_REF = /\[([^\]]+)\]\[[^\]]*\]/g;
const HTML_TAG = /<\/?[a-zA-Z][^>]*>/g;
const RAW_URL = /(?:https?:\/\/|www\.)[^\s<>()]+/gi;
const FOOTNOTE_REF = /\[\^[^\]]+\]/g;
const TABLE_SEPARATOR = /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/gm;
const HORIZONTAL_RULE =
  /^[ \t]*(?:-[ \t]*){3,}$|^[ \t]*(?:\*[ \t]*){3,}$|^[ \t]*(?:_[ \t]*){3,}$/gm;
const HEADING_MARKER = /^[ \t]*#{1,6}[ \t]+/gm;
const BLOCKQUOTE_MARKER = /^[ \t]*(?:>[ \t]?)+/gm;
const TASK_LIST_MARKER = /^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm;
const LIST_MARKER = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm;
const EMPTY_LINK = /\(\s*\)/g;

/**
 * 把助手回复的 Markdown 清理为可朗读文本。
 * 代码块、行内代码、图片、网址、HTML 标签不朗读；链接保留链接文字。
 */
export function prepareReadAloudText(markdown: string): string {
  if (!markdown) return "";
  let text = markdown.replace(/\r\n?/g, "\n");

  text = text.replace(FENCED_CODE, "\n").replace(UNCLOSED_FENCED_CODE, "\n");
  text = text.replace(INLINE_CODE, " ");
  text = text.replace(IMAGE, "").replace(IMAGE_REF, "");
  text = text.replace(LINK, "$1").replace(LINK_REF, "$1");
  text = text.replace(HTML_TAG, " ");
  text = text.replace(RAW_URL, " ");
  text = text.replace(FOOTNOTE_REF, "");
  text = text.replace(TABLE_SEPARATOR, "\n");
  text = text.replace(HORIZONTAL_RULE, "\n");
  text = text.replace(HEADING_MARKER, "");
  text = text.replace(BLOCKQUOTE_MARKER, "");
  text = text.replace(TASK_LIST_MARKER, "");
  text = text.replace(LIST_MARKER, "");
  text = text.replace(EMPTY_LINK, " ");
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1");
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/~~([^~]+)~~/g, "$1");
  text = text.replace(/\*([^*\n]+)\*/g, "$1");
  text = text.replace(/_([^_\n]+)_/g, "$1");
  text = text.replace(/[*`]+/g, " ");
  text = text.replace(/[|]+/g, " ");

  return text
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v\u00a0]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

const SENTENCE_BREAK = new Set(["。", "！", "？", "!", "?", "；", ";", "…"]);
const SOFT_BREAK = new Set(["，", ",", "、", "：", ":", "）", ")", " "]);

/**
 * 按句子边界把文本切成不超过 maxChars 的片段；没有句末标点时退到逗号等软边界，再不行硬切。
 */
export function splitReadAloudChunks(text: string, maxChars = 120): string[] {
  const limit = Math.max(1, Math.floor(maxChars));
  const chunks: string[] = [];
  for (const rawLine of text.split(/\n+/)) {
    let remaining = rawLine.trim();
    while (remaining.length > 0) {
      if (remaining.length <= limit) {
        chunks.push(remaining);
        break;
      }
      const scanLimit = Math.min(limit, remaining.length);
      const findBreak = (breaks: Set<string>): number => {
        for (let i = scanLimit - 1; i >= 0; i -= 1) {
          if (breaks.has(remaining[i]!)) return i + 1;
        }
        return -1;
      };
      let cut = findBreak(SENTENCE_BREAK);
      if (cut <= 0) cut = findBreak(SOFT_BREAK);
      if (cut <= 0) cut = limit;
      const piece = remaining.slice(0, cut).trim();
      if (piece.length > 0) chunks.push(piece);
      remaining = remaining.slice(cut).trim();
    }
  }
  return chunks;
}
