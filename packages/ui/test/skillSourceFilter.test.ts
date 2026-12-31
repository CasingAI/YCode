import assert from "node:assert/strict";
import test from "node:test";
import { filterSkillsForProvider } from "../src/lib/skillSourceFilter.js";

test("原生技能识别同时覆盖 .ycode/skills 与 .zcode/skills", () => {
  const skills = [
    { id: "a", path: "/home/user/.ycode/skills/native/SKILL.md", scope: "user" },
    { id: "b", path: "/home/user/.zcode/skills/legacy/SKILL.md", scope: "workspace" },
    { id: "c", path: "/tmp/unknown/skill/SKILL.md", scope: "workspace" },
  ];
  const filtered = filterSkillsForProvider(skills, "glm");
  assert.deepEqual(
    filtered.map((skill) => skill.id),
    ["a", "b"],
  );
});
