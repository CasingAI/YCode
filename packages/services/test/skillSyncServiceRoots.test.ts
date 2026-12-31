import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// 用户级技能同步三根语义（docs/specs/skill-directory-priority.md）：
// 候选/状态/判重按 .ycode > .zcode > .agents 同名遮蔽，自动写入只落 .ycode。

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const testHome = mkdtempSync(join(tmpdir(), "skill-sync-home-"));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
const { createSkillSyncService } = await import("../src/skill-sync/skillSyncService.js");
const { createSkillSyncArchive } = await import("../src/skill-sync/skillSyncArchive.js");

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

function writeUserSkill(directoryName: string, skillName: string, marker: string) {
  const skillDir = join(testHome, directoryName, "skills", skillName);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: ${marker}\n---\n\nBODY-${marker}\n`,
  );
  return skillDir;
}

function normalized(path: string): string {
  return path.replaceAll("\\", "/").toLowerCase();
}

test("用户级同步候选按 .ycode > .zcode > .agents 同名遮蔽并保留不同名称技能", async () => {
  writeUserSkill(".ycode", "alpha", "ycode-alpha");
  writeUserSkill(".zcode", "alpha", "zcode-alpha");
  writeUserSkill(".zcode", "beta", "zcode-beta");
  writeUserSkill(".agents", "beta", "agents-beta");
  writeUserSkill(".agents", "gamma", "agents-gamma");

  const service = createSkillSyncService();
  const { candidates } = await service.listLocalUserSkillCandidates();
  assert.deepEqual(
    candidates.map((candidate) => [candidate.directoryName, candidate.description]),
    [
      ["alpha", "ycode-alpha"],
      ["beta", "zcode-beta"],
      ["gamma", "agents-gamma"],
    ],
  );
  assert.equal(
    normalized(candidates[0]?.path ?? ""),
    normalized(join(testHome, ".ycode", "skills", "alpha", "SKILL.md")),
  );
});

test("远端状态按三根定位已存在技能", async () => {
  const service = createSkillSyncService();
  const result = await service.listRemoteUserSkillStatuses({
    directoryNames: ["alpha", "existing-dir", "missing-dir"],
    skills: [{ directoryName: "missing-dir", name: "beta" }],
  });
  const [alpha, existingDir, missingDir] = result.statuses;
  assert.ok(alpha?.exists);
  assert.equal(
    normalized(alpha?.path ?? ""),
    normalized(join(testHome, ".ycode", "skills", "alpha")),
  );
  assert.equal(existingDir?.exists, false);
  assert.ok(missingDir?.exists);
  assert.equal(
    normalized(missingDir?.path ?? ""),
    normalized(join(testHome, ".zcode", "skills", "beta")),
  );
});

test("导入跳过兼容根同名技能，新技能只写 .ycode/skills", async () => {
  const exportRoot = mkdtempSync(join(tmpdir(), "skill-sync-export-"));
  try {
    const betaSource = join(exportRoot, "beta-source");
    const deltaSource = join(exportRoot, "delta-source");
    for (const [sourceDir, name] of [
      [betaSource, "beta"],
      [deltaSource, "delta"],
    ] as const) {
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(
        join(sourceDir, "SKILL.md"),
        `---\nname: ${name}\ndescription: exported-${name}\n---\n\nBODY-${name}\n`,
      );
    }
    const archive = await createSkillSyncArchive([
      { sourcePath: betaSource, archivePath: "beta" },
      { sourcePath: deltaSource, archivePath: "delta" },
    ]);
    const service = createSkillSyncService();
    const result = await service.importSkillsArchive({ archive });
    const beta = result.results.find((item) => item.directoryName === "beta");
    const delta = result.results.find((item) => item.directoryName === "delta");
    assert.equal(beta?.status, "skipped");
    assert.equal(
      normalized(beta?.path ?? ""),
      normalized(join(testHome, ".zcode", "skills", "beta")),
    );
    assert.equal(delta?.status, "synced");
    assert.ok(existsSync(join(testHome, ".ycode", "skills", "delta", "SKILL.md")));
    assert.equal(existsSync(join(testHome, ".zcode", "skills", "delta")), false);
    assert.equal(existsSync(join(testHome, ".agents", "skills", "delta")), false);
  } finally {
    rmSync(exportRoot, { recursive: true, force: true });
    rmSync(join(testHome, ".ycode", "skills", "delta"), { recursive: true, force: true });
  }
});
