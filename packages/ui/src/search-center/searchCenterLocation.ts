import { stripMatchingQuotes } from "@/search-center/searchCenterPathQuery.js";

/** 查询里解析出的定位行列。列省略时按第 1 列处理。 */
export interface SearchCenterQueryPosition {
  line: number;
  column?: number;
}

export interface SearchCenterLocationSuffix {
  /** 剥掉行号后缀后的查询词；没有合法后缀时就是去引号后的原始输入。 */
  pathQuery: string;
  /** 解析出的定位行列；输入没有合法后缀时为 undefined。 */
  position?: SearchCenterQueryPosition;
}

// 后缀语法与聊天里的文件链接（markdownFileLink）同口径：只在末尾、纯数字。
// 行列式必须先于单行式尝试，否则 `a:1:2` 会被 `(.+):(\d+)$` 拆成路径 `a:1`、行 2。
const LINE_AND_COLUMN_SUFFIX_RE = /^(?<path>.+):(?<line>\d+):(?<column>\d+)$/;
const LINE_SUFFIX_RE = /^(?<path>.+):(?<line>\d+)$/;
const HASH_LINE_SUFFIX_RE = /^(?<path>.+)#L(?<line>\d+)(?:C(?<column>\d+))?$/i;
// Windows 盘符写法（`C:12`、`C:12:5`）的路径部分只剩单个字母，不能当行号剥离。
const DRIVE_LETTER_PATH_RE = /^[a-zA-Z]$/;

function parseSuffixPosition(
  line: string | undefined,
  column: string | undefined,
): SearchCenterQueryPosition | undefined {
  const lineNumber = Number.parseInt(line ?? "", 10);
  if (Number.isNaN(lineNumber) || lineNumber <= 0) {
    return undefined;
  }
  const position: SearchCenterQueryPosition = { line: lineNumber };
  const columnNumber = Number.parseInt(column ?? "", 10);
  if (!Number.isNaN(columnNumber) && columnNumber > 0) {
    position.column = columnNumber;
  }
  return position;
}

/**
 * 解析搜索查询末尾的行号后缀（`路径:行`、`路径:行:列`、`路径#L行[C列]`）。
 *
 * 从 AI 回复、终端或日志复制出来的定位串带行号，直接拿去模糊搜索会把
 * `:296` 当成文件名的一部分而零命中；这里把它剥出来，搜索用路径部分，
 * 行列随确认打开一起交给编辑器定位。
 *
 * 后缀只在末尾且纯数字时才算行号；路径部分为空（裸 `:12`）、只剩盘符字母
 * （`C:12`）、行号非正数时视为不合法，不剥离，整条输入照旧走关键词搜索。
 */
export function splitSearchCenterLocationSuffix(rawQuery: string): SearchCenterLocationSuffix {
  const query = stripMatchingQuotes(rawQuery.trim());
  const match =
    LINE_AND_COLUMN_SUFFIX_RE.exec(query) ??
    LINE_SUFFIX_RE.exec(query) ??
    HASH_LINE_SUFFIX_RE.exec(query);
  if (!match?.groups) {
    return { pathQuery: query };
  }
  const path = match.groups.path ?? "";
  if (!path || DRIVE_LETTER_PATH_RE.test(path)) {
    return { pathQuery: query };
  }
  const position = parseSuffixPosition(match.groups.line, match.groups.column);
  if (!position) {
    return { pathQuery: query };
  }
  return { pathQuery: path, position };
}
