import { excessEventReads, excessHistoryReads } from "./unbounded-history-read.mjs";
import { promises as fs } from "node:fs";
import path from "node:path";
import { posix } from "./policy.mjs";

// 数据库打开登记（docs/specs/database-execution-governance.md）：生产代码不得在登记外直接开库；
// 须在 managedOnly 主循环外全文件扫描（登记点全在 legacy），global 保证 --changed 报告。
const DATABASE_OPEN_REGISTERED = new Set([
  "apps/zcode-cli/packages/adapters/src/sqlite-read/read-lane-worker.ts",
  "apps/zcode-cli/packages/adapters/src/storage/session-store/history-read-lane-worker.ts",
  "apps/zcode-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts",
  "apps/zcode-cli/packages/debug/server/sources.ts",
  "packages/desktop/src/main/chromeCookieManager.ts",
  "packages/services/src/session/chatDbTaskBackfill.ts",
  "packages/services/src/session/taskIndexRepo.ts",
  "packages/services/src/session/tasksDatabase/automationDatabase.ts",
  "packages/services/src/session/tasksDatabase/startup.ts",
]);

export async function databaseOpenViolations({ cwd, files, modulesByFile, violation }) {
  const violations = [];
  for (const file of files) {
    const relative = posix(path.relative(cwd, file));
    // 排除测试文件与构建产物目录（dist 等镜像已登记源码，不重复报告）。
    const excluded =
      /(^|\/)(test|tests|__tests__|dist|dist-server|dist-browser)\//.test(`${relative}/`) ||
      /\.test\.[a-z]+$/.test(relative) ||
      /\.spec\.[a-z]+$/.test(relative);
    if (excluded) continue;
    const source = await fs.readFile(file, "utf8");
    const cli = relative.match(/^apps\/zcode-cli\/packages\/([^/]+\/src\/.+)$/);
    if (cli && excessHistoryReads(cli[1], source)) {
      violations.push(
        violation({
          rule: "unbounded-history-read",
          file,
          detail: "messages()",
          module: modulesByFile.get(file),
          message:
            "新增无界历史读取；请使用窄查询或分页，参见 docs/specs/unbounded-history-read-inventory.md",
          global: true,
        }),
      );
    }
    if (cli && excessEventReads(cli[1], source)) {
      violations.push(
        violation({
          rule: "unbounded-history-read",
          file,
          detail: "getEvents()",
          module: modulesByFile.get(file),
          message:
            "新增无界事件读取；请使用窄查询或分页，参见 docs/specs/unbounded-history-read-inventory.md",
          global: true,
        }),
      );
    }
    if (DATABASE_OPEN_REGISTERED.has(relative) || !source.includes("new DatabaseSync")) continue;
    violations.push(
      violation({
        rule: "database-open",
        file,
        detail: "new DatabaseSync",
        module: modulesByFile.get(file),
        message: "生产代码在 docs/specs/database-execution-governance.md 登记之外直接打开数据库",
        global: true,
      }),
    );
  }
  return violations;
}
