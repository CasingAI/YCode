import assert from "node:assert/strict";
import { mkdtemp, mkdir, lstat, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSettingService } from "../src/setting/settingService.js";
import { copyDataDirectory } from "../src/paths.js";

test("设置不继承旧实验开关和 dataBaseDir，只写 .ycode；再次读取保持新值", async () => {
  const home = await mkdtemp(join(tmpdir(), "ycode-settings-"));
  const previous = process.env.ZCODE_DESKTOP_HOME_DIR;
  process.env.ZCODE_DESKTOP_HOME_DIR = home;
  try {
    const oldPath = join(home, ".zcode", "v2", "setting.json");
    await mkdir(join(home, ".zcode", "v2"), { recursive: true });
    const oldContent = JSON.stringify({
      useIndependentDatabase: true,
      dataBaseDir: "/legacy-root",
      automationEnabled: true,
    });
    await writeFile(oldPath, oldContent);
    const service = createSettingService();
    const defaults = await service.get();
    assert.equal(defaults.useIndependentDatabase, false);
    assert.equal(defaults.dataBaseDir, undefined);
    await service.update({ useIndependentDatabase: true });
    const stored = JSON.parse(await readFile(join(home, ".ycode", "v2", "setting.json"), "utf8"));
    assert.equal(stored.useIndependentDatabase, true);
    assert.equal((await createSettingService().get()).useIndependentDatabase, true);
    await service.update({ useIndependentDatabase: false });
    assert.equal((await service.get()).useIndependentDatabase, false);
    assert.equal(await readFile(oldPath, "utf8"), oldContent);
  } finally {
    if (previous === undefined) delete process.env.ZCODE_DESKTOP_HOME_DIR;
    else process.env.ZCODE_DESKTOP_HOME_DIR = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("旧思考显示字段不会触发设置迁移写入", async () => {
  const home = await mkdtemp(join(tmpdir(), "ycode-reasoning-settings-"));
  const previous = process.env.ZCODE_DESKTOP_HOME_DIR;
  process.env.ZCODE_DESKTOP_HOME_DIR = home;
  try {
    const settingsFile = join(home, ".ycode", "v2", "setting.json");
    await mkdir(join(home, ".ycode", "v2"), { recursive: true });
    const oldContent = JSON.stringify({
      messageStreamShowReasoning: false,
      messageStreamShowReasoningMigrationInitialized: true,
      closeToTrayOnWindowsMigrationInitialized: true,
    });
    await writeFile(settingsFile, oldContent);

    const settings = await createSettingService().get();

    assert.equal("messageStreamShowReasoning" in settings, false);
    assert.equal(await readFile(settingsFile, "utf8"), oldContent);
  } finally {
    if (previous === undefined) delete process.env.ZCODE_DESKTOP_HOME_DIR;
    else process.env.ZCODE_DESKTOP_HOME_DIR = previous;
    await rm(home, { recursive: true, force: true });
  }
});

for (const messageStreamShowTodos of [false, true]) {
  test(`旧待办显示字段为 ${messageStreamShowTodos} 时不触发迁移写入，正常更新后自然移除`, async () => {
    const home = await mkdtemp(join(tmpdir(), "ycode-todo-display-settings-"));
    const previous = process.env.ZCODE_DESKTOP_HOME_DIR;
    process.env.ZCODE_DESKTOP_HOME_DIR = home;
    try {
      const settingsFile = join(home, ".ycode", "v2", "setting.json");
      await mkdir(join(home, ".ycode", "v2"), { recursive: true });
      const oldContent = JSON.stringify({
        messageStreamShowTodos,
        closeToTrayOnWindowsMigrationInitialized: true,
      });
      await writeFile(settingsFile, oldContent);

      const service = createSettingService();
      const settings = await service.get();

      assert.equal("messageStreamShowTodos" in settings, false);
      assert.equal(await readFile(settingsFile, "utf8"), oldContent);

      await service.update({ locale: "en-US" });
      const stored = JSON.parse(await readFile(settingsFile, "utf8")) as Record<string, unknown>;
      assert.equal("messageStreamShowTodos" in stored, false);
      assert.equal(stored.locale, "en-US");
    } finally {
      if (previous === undefined) delete process.env.ZCODE_DESKTOP_HOME_DIR;
      else process.env.ZCODE_DESKTOP_HOME_DIR = previous;
      await rm(home, { recursive: true, force: true });
    }
  });
}

test("用户显式修改数据根只写 .ycode：旧 .zcode 数据并入新根，同名保留现值", async () => {
  const home = await mkdtemp(join(tmpdir(), "ycode-data-root-"));
  try {
    const oldRoot = join(home, "old");
    const newRoot = join(home, "new");
    for (const product of [".zcode", ".ycode"]) {
      await mkdir(join(oldRoot, product, "v2"), { recursive: true });
      await writeFile(join(oldRoot, product, "v2", "tasks-index.sqlite"), product);
      await writeFile(join(oldRoot, product, "v2", "setting.json"), "excluded");
    }
    // 同名冲突：新根必须保留 .ycode 源的现值，.zcode 源跳过。
    await writeFile(join(oldRoot, ".zcode", "v2", "state.json"), "legacy");
    await writeFile(join(oldRoot, ".ycode", "v2", "state.json"), "current");
    await writeFile(join(oldRoot, ".ycode", "v2", "provider_config.json"), "new-provider");
    const automationFiles = [
      "automations.sqlite",
      "automations.sqlite-wal",
      "automations.sqlite-shm",
      "automations.sqlite-journal",
    ];
    for (const file of automationFiles) {
      await writeFile(join(oldRoot, ".ycode", "v2", file), "original");
    }
    await copyDataDirectory(oldRoot, newRoot);
    // 迁移目标一律是新根 .ycode/v2：新根 .zcode 下不产生任何写入。
    await assert.rejects(lstat(join(newRoot, ".zcode")), { code: "ENOENT" });
    assert.equal(await readFile(join(newRoot, ".ycode", "v2", "state.json"), "utf8"), "current");
    assert.equal(
      await readFile(join(newRoot, ".ycode", "v2", "provider_config.json"), "utf8"),
      "new-provider",
    );
    for (const file of automationFiles) {
      assert.equal(await readFile(join(oldRoot, ".ycode", "v2", file), "utf8"), "original");
      await assert.rejects(readFile(join(newRoot, ".ycode", "v2", file)), { code: "ENOENT" });
    }
    // 任务索引库与 setting.json 是 bootstrap/owner 专属，不复制。
    await assert.rejects(readFile(join(newRoot, ".ycode", "v2", "tasks-index.sqlite")), {
      code: "ENOENT",
    });
    await assert.rejects(readFile(join(newRoot, ".ycode", "v2", "setting.json")), {
      code: "ENOENT",
    });
    // 迁移可重试：源不删除，重复迁移不抛错、结果不变。
    await copyDataDirectory(oldRoot, newRoot);
    assert.equal(await readFile(join(newRoot, ".ycode", "v2", "state.json"), "utf8"), "current");
    await copyDataDirectory(join(home, "missing"), join(home, "empty"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("dataBaseDir 指回官方 ~/.zcode 时显式报错：不迁移也不写入 setting", async () => {
  const home = await mkdtemp(join(tmpdir(), "ycode-dbdir-guard-"));
  const previousHome = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  // 守卫以 os.homedir() 为官方目录锚点（spec 规则 1）；Windows 下 homedir() 读
  // USERPROFILE，POSIX 读 HOME，测试用它把官方目录锚到临时目录。
  if (process.platform === "win32") {
    process.env.USERPROFILE = home;
  } else {
    process.env.HOME = home;
  }
  try {
    await mkdir(join(home, ".ycode", "v2"), { recursive: true });
    const service = createSettingService();
    await assert.rejects(
      service.updateDataBaseDir(join(home, ".zcode")),
      (error: NodeJS.ErrnoException) => error.code === "OFFICIAL_ZCODE_DATA_DIR_CONFLICT",
    );
    // 守卫抛错发生在设置写入之前：setting.json 不会被创建，dataBaseDir 不落盘。
    await assert.rejects(readFile(join(home, ".ycode", "v2", "setting.json")), {
      code: "ENOENT",
    });
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
    await rm(home, { recursive: true, force: true });
  }
});
