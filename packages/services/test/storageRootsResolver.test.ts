import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import { resolveStorageRoots } from "../src/storage/adapters/rootsResolver.js";

// 数据分离：`.zcode` 归官方 ZCode，存储统计只扫 YCode 私有根（home 与自定义数据根下的 .ycode）。

test("storage scan covers both product roots at home and custom data base", () => {
  const home = resolve("/home/user");
  const dataBase = resolve("/data");
  assert.deepEqual(
    resolveStorageRoots({ homeDir: home, dataBaseDir: "/data" }).map((root) => [root.id, root.path]),
    [
      ["ycodeHome", join(home, ".ycode")],
      ["ycodeDataBaseDir", join(dataBase, ".ycode")],
    ],
  );
});

test("storage scan does not duplicate product roots when data base is home", () => {
  const home = resolve("/home/user");
  assert.deepEqual(
    resolveStorageRoots({ homeDir: home, dataBaseDir: "/home/user" }).map((root) => [
      root.id,
      root.path,
    ]),
    [["ycodeHome", join(home, ".ycode")]],
  );
});
