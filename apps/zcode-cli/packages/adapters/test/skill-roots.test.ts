import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeSkillAdapter } from "../src/skills/index.js";
import { resolveDefaultSkillRoots } from "../src/skills/roots.js";

// 技能三根与优先级契约（docs/specs/skill-directory-priority.md）：
// 用户级与工作区级都按 .ycode > .zcode > .agents 扫描，同名取首个。

function writeSkill(baseDir: string, directoryName: string, skillName: string, marker: string) {
  const skillDir = join(baseDir, directoryName, "skills", skillName);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: ${marker}\n---\n\nBODY-${marker}\n`,
  );
  return skillDir;
}

function normalized(path: string): string {
  return path.replaceAll("\\", "/");
}

test("默认技能根：用户级与工作区级均为 .ycode > .zcode > .agents", async () => {
  const root = mkdtempSync(join(tmpdir(), "skill-roots-order-"));
  try {
    const home = join(root, "home");
    const repo = join(root, "repo");
    const workspace = join(repo, "packages", "app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const roots = await resolveDefaultSkillRoots(workspace, { homeDirectory: home });
    assert.deepEqual(
      roots.map((item) => [item.scope, item.source, normalized(item.path)]),
      [
        ["user", "zcode", normalized(join(home, ".ycode", "skills"))],
        ["user", "zcode", normalized(join(home, ".zcode", "skills"))],
        ["user", "agents", normalized(join(home, ".agents", "skills"))],
        ["project", "zcode", normalized(join(workspace, ".ycode", "skills"))],
        ["project", "zcode", normalized(join(workspace, ".zcode", "skills"))],
        ["project", "agents", normalized(join(workspace, ".agents", "skills"))],
        ["project", "zcode", normalized(join(repo, "packages", ".ycode", "skills"))],
        ["project", "zcode", normalized(join(repo, "packages", ".zcode", "skills"))],
        ["project", "agents", normalized(join(repo, "packages", ".agents", "skills"))],
        ["project", "zcode", normalized(join(repo, ".ycode", "skills"))],
        ["project", "zcode", normalized(join(repo, ".zcode", "skills"))],
        ["project", "agents", normalized(join(repo, ".agents", "skills"))],
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("同名技能按用户优先与 .ycode > .zcode > .agents 顺序加载，移除后逐级回退", async () => {
  const root = mkdtempSync(join(tmpdir(), "skill-roots-priority-"));
  try {
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    mkdirSync(join(workspace, ".git"), { recursive: true });
    const userYcode = writeSkill(home, ".ycode", "shared", "user-ycode");
    writeSkill(home, ".zcode", "shared", "user-zcode");
    writeSkill(home, ".agents", "shared", "user-agents");
    writeSkill(workspace, ".ycode", "shared", "workspace-ycode");
    writeSkill(workspace, ".zcode", "shared", "workspace-zcode");
    writeSkill(workspace, ".agents", "shared", "workspace-agents");

    const adapter = new NodeSkillAdapter({ homeDirectory: home });
    const loadDescription = async () => {
      const loaded = await adapter.loadSkill({ name: "shared", workingDirectory: workspace });
      return loaded.metadata.description;
    };

    assert.equal(await loadDescription(), "user-ycode");
    rmSync(userYcode, { recursive: true, force: true });
    assert.equal(await loadDescription(), "user-zcode");
    rmSync(join(home, ".zcode", "skills", "shared"), { recursive: true, force: true });
    assert.equal(await loadDescription(), "user-agents");
    rmSync(join(home, ".agents", "skills", "shared"), { recursive: true, force: true });
    assert.equal(await loadDescription(), "workspace-ycode");
    rmSync(join(workspace, ".ycode", "skills", "shared"), { recursive: true, force: true });
    assert.equal(await loadDescription(), "workspace-zcode");
    rmSync(join(workspace, ".zcode", "skills", "shared"), { recursive: true, force: true });
    assert.equal(await loadDescription(), "workspace-agents");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("三根内不同名称技能都会出现在发现结果中", async () => {
  const root = mkdtempSync(join(tmpdir(), "skill-roots-list-"));
  try {
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    mkdirSync(join(workspace, ".git"), { recursive: true });
    writeSkill(home, ".ycode", "user-y", "user-y");
    writeSkill(home, ".zcode", "user-z", "user-z");
    writeSkill(home, ".agents", "user-a", "user-a");
    writeSkill(workspace, ".ycode", "ws-y", "ws-y");
    writeSkill(workspace, ".zcode", "ws-z", "ws-z");
    writeSkill(workspace, ".agents", "ws-a", "ws-a");

    const adapter = new NodeSkillAdapter({ homeDirectory: home });
    const outcome = await adapter.discoverSkills({ workingDirectory: workspace });
    assert.deepEqual(
      outcome.skills.map((skill) => skill.name),
      ["user-a", "user-y", "user-z", "ws-a", "ws-y", "ws-z"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
