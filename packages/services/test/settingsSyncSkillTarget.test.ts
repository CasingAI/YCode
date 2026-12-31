import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { ISettingService } from "../src/setting/setting.js";

// 外部技能导入目标只落 YCode 原生根（docs/specs/skill-directory-priority.md）：
// 用户级 -> ~/.ycode/skills，工作区级 -> <workspace>/.ycode/skills。

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const testHome = mkdtempSync(join(tmpdir(), "settings-sync-home-"));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
const { createSettingsSyncService } = await import("../src/settings-sync/settingsSyncService.js");

after(() => {
  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }
  if (originalUserProfile === undefined) {
    delete process.env.USERPROFILE;
  } else {
    process.env.USERPROFILE = originalUserProfile;
  }
  rmSync(testHome, { recursive: true, force: true });
});

function writeSkill(skillDir: string, name: string): void {
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: ${name}\ndescription: external-${name}\n---\n\nBODY-${name}\n`,
  );
}

test("外部技能同步到用户级与工作区级都只写 .ycode/skills", async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), "settings-sync-ws-"));
  try {
    const globalSource = join(testHome, ".claude", "skills", "global-import");
    const workspaceSource = join(workspacePath, ".claude", "skills", "workspace-import");
    writeSkill(globalSource, "global-import");
    writeSkill(workspaceSource, "workspace-import");

    const service = createSettingsSyncService({
      settingService: {} as unknown as ISettingService,
    });
    const result = await service.importSelected({
      workspacePath,
      selections: [
        {
          agent: "claudeCode",
          category: "skills",
          sourceScope: "global",
          targetScope: "global",
          importMode: "copy",
          skillPaths: [globalSource],
        },
        {
          agent: "claudeCode",
          category: "skills",
          sourceScope: "project",
          targetScope: "project",
          importMode: "copy",
          skillPaths: [workspaceSource],
        },
      ],
    });

    assert.equal(result.successCount, 2);
    assert.ok(existsSync(join(testHome, ".ycode", "skills", "global-import", "SKILL.md")));
    assert.equal(existsSync(join(testHome, ".zcode")), false);
    assert.ok(existsSync(join(workspacePath, ".ycode", "skills", "workspace-import", "SKILL.md")));
    assert.equal(existsSync(join(workspacePath, ".zcode")), false);
  } finally {
    rmSync(workspacePath, { recursive: true, force: true });
    rmSync(join(testHome, ".ycode", "skills", "global-import"), {
      recursive: true,
      force: true,
    });
  }
});
