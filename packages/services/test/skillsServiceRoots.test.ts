import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// 技能三根与优先级契约（docs/specs/skill-directory-priority.md）：
// 用户级 + 工作区级都按 .ycode > .zcode > .agents 发现，同名只激活首个；
// 写入只落 .ycode，旧根仅做只读兼容（显式删除除外）。

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const testHome = mkdtempSync(join(tmpdir(), "skills-roots-home-"));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
const { createSkillsService } = await import("../src/skills/skillsService.js");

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

function writeWorkspaceSkillAt(
  baseDir: string,
  directoryName: string,
  skillName: string,
  marker: string,
) {
  const skillDir = join(baseDir, directoryName, "skills", skillName);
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

test("列表按用户级再工作区、三根优先级排列同名技能，提示上下文只激活首个", async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), "skills-roots-ws-"));
  try {
    writeWorkspaceSkillAt(testHome, ".ycode", "shared", "user-ycode");
    writeWorkspaceSkillAt(testHome, ".zcode", "shared", "user-zcode");
    writeWorkspaceSkillAt(testHome, ".agents", "shared", "user-agents");
    writeWorkspaceSkillAt(workspacePath, ".ycode", "shared", "workspace-ycode");
    writeWorkspaceSkillAt(workspacePath, ".zcode", "shared", "workspace-zcode");
    writeWorkspaceSkillAt(workspacePath, ".agents", "shared", "workspace-agents");

    const service = createSkillsService({ isDesktopRuntime: true });
    const result = await service.list({ workspacePath });
    const sharedSkills = result.skills.filter((skill) => skill.name === "shared");
    assert.deepEqual(
      sharedSkills.map((skill) => skill.description),
      [
        "user-ycode",
        "user-zcode",
        "user-agents",
        "workspace-ycode",
        "workspace-zcode",
        "workspace-agents",
      ],
    );

    const context = await service.buildPromptContext({
      workspacePath,
      prompt: "请使用 $shared",
    });
    assert.deepEqual(context.activatedSkillNames, ["shared"]);
    assert.match(context.prompt, /BODY-user-ycode/);
    assert.doesNotMatch(context.prompt, /BODY-user-zcode/);
    assert.doesNotMatch(context.prompt, /BODY-workspace-ycode/);
  } finally {
    rmSync(workspacePath, { recursive: true, force: true });
    for (const directoryName of [".ycode", ".zcode", ".agents"]) {
      rmSync(join(testHome, directoryName, "skills", "shared"), {
        recursive: true,
        force: true,
      });
    }
  }
});

test("三根内不同名称的工作区技能都被列出", async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), "skills-roots-distinct-"));
  try {
    writeWorkspaceSkillAt(workspacePath, ".ycode", "native-only", "native-only");
    writeWorkspaceSkillAt(workspacePath, ".zcode", "legacy-only", "legacy-only");
    writeWorkspaceSkillAt(workspacePath, ".agents", "agents-only", "agents-only");
    const service = createSkillsService({ isDesktopRuntime: true });
    const result = await service.list({ workspacePath });
    const names = result.skills.map((skill) => skill.name);
    assert.ok(names.includes("native-only"));
    assert.ok(names.includes("legacy-only"));
    assert.ok(names.includes("agents-only"));
  } finally {
    rmSync(workspacePath, { recursive: true, force: true });
  }
});

test("复制到通用目录只写入工作区 .ycode/skills", async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), "skills-roots-copy-"));
  try {
    const sourceDir = writeWorkspaceSkillAt(workspacePath, ".agents", "copy-source", "copy-source");
    const service = createSkillsService({ isDesktopRuntime: true });
    const { skills } = await service.list({ workspacePath });
    const source = skills.find(
      (skill) =>
        skill.scope === "workspace" &&
        normalized(skill.path).includes("/.agents/skills/copy-source/skill.md"),
    );
    assert.ok(source);
    assert.ok(existsSync(join(sourceDir, "SKILL.md")));

    const { newPath } = await service.copyToCommon({
      workspacePath,
      skillId: source.id,
    });
    assert.equal(
      normalized(newPath),
      normalized(join(workspacePath, ".ycode", "skills", "copy-source", "SKILL.md")),
    );
    assert.ok(existsSync(newPath));
    assert.equal(existsSync(join(workspacePath, ".zcode")), false);
  } finally {
    rmSync(workspacePath, { recursive: true, force: true });
  }
});

test("显式移出通用目录与删除只作用于受控三根，兼容根技能可显式删除", async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), "skills-roots-delete-"));
  try {
    const nativeDir = writeWorkspaceSkillAt(workspacePath, ".ycode", "native-remove", "native");
    const legacyDir = writeWorkspaceSkillAt(workspacePath, ".zcode", "legacy-remove", "legacy");
    const agentsDir = writeWorkspaceSkillAt(workspacePath, ".agents", "agents-remove", "agents");
    const userLegacyDir = writeWorkspaceSkillAt(testHome, ".zcode", "user-legacy-remove", "u");
    const service = createSkillsService({ isDesktopRuntime: true });
    const { skills } = await service.list({ workspacePath });
    const byName = (name: string) => {
      const found = skills.find((skill) => skill.name === name);
      assert.ok(found, `未找到技能 ${name}`);
      return found;
    };

    await service.removeFromCommon({ workspacePath, skillId: byName("native-remove").id });
    assert.equal(existsSync(nativeDir), false);
    await assert.rejects(
      service.removeFromCommon({ workspacePath, skillId: byName("legacy-remove").id }),
      /该技能不在通用目录中/,
    );

    await service.deleteSkill({ workspacePath, skillId: byName("legacy-remove").id });
    assert.equal(existsSync(legacyDir), false);
    await service.deleteSkill({ workspacePath, skillId: byName("agents-remove").id });
    assert.equal(existsSync(agentsDir), false);
    await service.deleteSkill({ workspacePath, skillId: byName("user-legacy-remove").id });
    assert.equal(existsSync(userLegacyDir), false);
  } finally {
    rmSync(workspacePath, { recursive: true, force: true });
    rmSync(join(testHome, ".zcode", "skills", "user-legacy-remove"), {
      recursive: true,
      force: true,
    });
  }
});
