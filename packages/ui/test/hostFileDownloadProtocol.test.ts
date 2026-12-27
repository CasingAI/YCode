import assert from "node:assert/strict";
import test from "node:test";
import {
  HOST_FILE_DOWNLOAD_PATH,
  HOST_FILE_DOWNLOAD_TICKET_PATH,
  buildHostFileDownloadTicketUrl,
  buildHostFileWorkspaceDownloadUrl,
  encodeHostFileDownloadFilename,
  isHostFilePathInsideWorkspace,
  sanitizeHostFileDownloadName,
} from "@zcode/shared";

test("下载 URL 构造：同源相对路径且不携带主 token", () => {
  assert.equal(
    buildHostFileDownloadTicketUrl("ticket-1"),
    `${HOST_FILE_DOWNLOAD_PATH}?ticket=ticket-1`,
  );
  assert.equal(HOST_FILE_DOWNLOAD_TICKET_PATH, "/api/host-file/download-ticket");
  // 查询参数必须被编码：Windows 反斜杠与空格不能破坏 URL 结构。
  const workspaceUrl = buildHostFileWorkspaceDownloadUrl("C:\\work\\demo", "C:\\work\\demo\\a b.txt");
  assert.ok(workspaceUrl.startsWith(`${HOST_FILE_DOWNLOAD_PATH}?`));
  const params = new URLSearchParams(workspaceUrl.split("?")[1]);
  assert.equal(params.get("workspacePath"), "C:\\work\\demo");
  assert.equal(params.get("path"), "C:\\work\\demo\\a b.txt");
  assert.ok(!workspaceUrl.includes("token="));
});

test("工作区包含性判定：统一分隔符与大小写，尾斜杠与精确根都不误判", () => {
  assert.equal(isHostFilePathInsideWorkspace("C:\\work\\demo\\a.txt", "C:\\work\\demo"), true);
  assert.equal(isHostFilePathInsideWorkspace("C:/work/demo/nested/a.txt", "C:\\work\\demo\\"), true);
  assert.equal(isHostFilePathInsideWorkspace("C:\\WORK\\DEMO\\A.TXT", "c:\\work\\demo"), true);
  // 前缀相同但目录名不同（demo-x）不算包含。
  assert.equal(isHostFilePathInsideWorkspace("C:\\work\\demo-x\\a.txt", "C:\\work\\demo"), false);
  assert.equal(isHostFilePathInsideWorkspace("C:\\other\\a.txt", "C:\\work\\demo"), false);
  // 工作区根本身不算「内部文件」，不给下载入口。
  assert.equal(isHostFilePathInsideWorkspace("C:\\work\\demo", "C:\\work\\demo"), false);
  assert.equal(isHostFilePathInsideWorkspace("", "C:\\work\\demo"), false);
  assert.equal(isHostFilePathInsideWorkspace("a.txt", ""), false);
});

test("文件名净化：控制字符与路径分隔符不进响应头", () => {
  assert.equal(sanitizeHostFileDownloadName("report.apk"), "report.apk");
  assert.equal(sanitizeHostFileDownloadName("a/b\\c.txt"), "a b c.txt");
  assert.equal(sanitizeHostFileDownloadName("bad\nname\r\t.txt"), "bad name .txt");
  assert.equal(sanitizeHostFileDownloadName("报告 v2.txt"), "报告 v2.txt");
  // 全部被净化时回退 download，不能返回空串。
  assert.equal(sanitizeHostFileDownloadName("\u0000\u001f"), "download");
});

test("filename* 编码：RFC 5987 补齐 encodeURIComponent 漏掉的字符", () => {
  assert.equal(encodeHostFileDownloadFilename("plain.txt"), "plain.txt");
  assert.equal(encodeHostFileDownloadFilename("报告.txt"), "%E6%8A%A5%E5%91%8A.txt");
  // `'` `(` `)` `*` `!` 不是 attr-char，必须显式转义。
  assert.equal(encodeHostFileDownloadFilename("it's (v2)*!.txt"), "it%27s%20%28v2%29%2A%21.txt");
});
