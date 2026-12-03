import assert from "node:assert/strict";
import test from "node:test";
import { splitSearchCenterLocationSuffix } from "../src/search-center/searchCenterLocation.js";
import { resolveSearchCenterPathQuery } from "../src/search-center/searchCenterPathQuery.js";

test("相对路径带行号：剥离后缀并解析出行号", () => {
  const result = splitSearchCenterLocationSuffix("Agents/2026-12-02_产品设计矛盾证据清单.md:296");
  assert.equal(result.pathQuery, "Agents/2026-12-02_产品设计矛盾证据清单.md");
  assert.deepEqual(result.position, { line: 296 });
});

test("相对路径带行列：行和列都解析出来", () => {
  const result = splitSearchCenterLocationSuffix("src/a.ts:12:5");
  assert.equal(result.pathQuery, "src/a.ts");
  assert.deepEqual(result.position, { line: 12, column: 5 });
});

test("#L 行号后缀：与聊天文件链接同口径", () => {
  const lineOnly = splitSearchCenterLocationSuffix("src/a.ts#L12");
  assert.equal(lineOnly.pathQuery, "src/a.ts");
  assert.deepEqual(lineOnly.position, { line: 12 });
  const withColumn = splitSearchCenterLocationSuffix("src/a.ts#L12C5");
  assert.equal(withColumn.pathQuery, "src/a.ts");
  assert.deepEqual(withColumn.position, { line: 12, column: 5 });
  const lowercase = splitSearchCenterLocationSuffix("src/a.ts#l12");
  assert.deepEqual(lowercase.position, { line: 12 });
});

test("绝对路径与 ~ 路径带行号：路径部分原样保留", () => {
  const absolute = splitSearchCenterLocationSuffix("/Users/john/notes/a.md:12");
  assert.equal(absolute.pathQuery, "/Users/john/notes/a.md");
  assert.deepEqual(absolute.position, { line: 12 });
  const home = splitSearchCenterLocationSuffix("~/.zcode/AGENTS.md:3");
  assert.equal(home.pathQuery, "~/.zcode/AGENTS.md");
  assert.deepEqual(home.position, { line: 3 });
  const windows = splitSearchCenterLocationSuffix("C:\\Users\\john\\notes\\a.md:12");
  assert.equal(windows.pathQuery, "C:\\Users\\john\\notes\\a.md");
  assert.deepEqual(windows.position, { line: 12 });
});

test("带引号的输入先去引号再剥离后缀", () => {
  const result = splitSearchCenterLocationSuffix('"src/a.ts:12"');
  assert.equal(result.pathQuery, "src/a.ts");
  assert.deepEqual(result.position, { line: 12 });
});

test("Windows 盘符写法不当作行号剥离", () => {
  const driveLine = splitSearchCenterLocationSuffix("C:12");
  assert.equal(driveLine.pathQuery, "C:12");
  assert.equal(driveLine.position, undefined);
  const driveLineColumn = splitSearchCenterLocationSuffix("C:12:5");
  assert.equal(driveLineColumn.pathQuery, "C:12:5");
  assert.equal(driveLineColumn.position, undefined);
});

test("后缀不在末尾或非纯数字时不剥离，整条输入照旧搜索", () => {
  const midDot = splitSearchCenterLocationSuffix("a:12.md");
  assert.equal(midDot.pathQuery, "a:12.md");
  assert.equal(midDot.position, undefined);
  const version = splitSearchCenterLocationSuffix("note:v2");
  assert.equal(version.pathQuery, "note:v2");
  assert.equal(version.position, undefined);
  const plainQuery = splitSearchCenterLocationSuffix("search keyword");
  assert.equal(plainQuery.pathQuery, "search keyword");
  assert.equal(plainQuery.position, undefined);
});

test("裸行号与零、负数行号不剥离", () => {
  const bare = splitSearchCenterLocationSuffix(":296");
  assert.equal(bare.pathQuery, ":296");
  assert.equal(bare.position, undefined);
  const zero = splitSearchCenterLocationSuffix("a.md:0");
  assert.equal(zero.pathQuery, "a.md:0");
  assert.equal(zero.position, undefined);
  const zeroColumn = splitSearchCenterLocationSuffix("a.md:12:0");
  // 行号合法而列号为 0：行保留，列省略按第 1 列处理。
  assert.equal(zeroColumn.pathQuery, "a.md");
  assert.deepEqual(zeroColumn.position, { line: 12 });
});

test("纯数字路径带行号：按语法剥离（与 VS Code Quick Open 同口径）", () => {
  const result = splitSearchCenterLocationSuffix("123:45");
  assert.equal(result.pathQuery, "123");
  assert.deepEqual(result.position, { line: 45 });
});

test("空输入返回空查询且无定位", () => {
  const result = splitSearchCenterLocationSuffix("   ");
  assert.equal(result.pathQuery, "");
  assert.equal(result.position, undefined);
});

test("带行号的路径检查用剥离后的路径：stat 不能带上行号", () => {
  for (const query of ["~/.zcode/AGENTS.md:3", "C:\\Users\\john\\a.md:12", "/etc/hosts:1"]) {
    const { pathQuery, position } = splitSearchCenterLocationSuffix(query);
    assert.ok(position, `${query} 应解析出行号`);
    const resolved = resolveSearchCenterPathQuery(pathQuery, "/Users/john");
    assert.equal(resolved.looksLikePath, true, `${query} 剥离后仍是路径`);
    assert.equal(resolved.absolutePath?.endsWith(String(position!.line)), false);
  }
  const home = splitSearchCenterLocationSuffix("~/.zcode/AGENTS.md:3");
  assert.equal(
    resolveSearchCenterPathQuery(home.pathQuery, "/Users/john").absolutePath,
    "/Users/john/.zcode/AGENTS.md",
  );
});
