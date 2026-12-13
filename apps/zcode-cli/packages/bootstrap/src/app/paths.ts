import { basename, join } from "node:path";
import { createProjectId, type ProjectId } from "@zcode/contracts";
import { resolveOfficialPluginStorageRoot as resolveOfficialPluginStorageRootPath } from "@zcode/shared/node";
import { resolveYCodeDataBaseDirSync } from "@zcode/shared/node";
import { resolveProjectMemoryRoot } from "@zcode/core";

export function getCliStorageRoot(storageRoot: string): string {
  return basename(storageRoot) === "cli" ? storageRoot : join(storageRoot, "cli");
}

export function getPluginStorageRoot(cliStorageRoot: string): string {
  return join(cliStorageRoot, "plugins");
}

/** 官方插件存储根：`<dataBaseDir>/.ycode/cli/official-plugins`，与第三方插件存储分离。 */
export function resolveOfficialPluginStorageRoot(env?: NodeJS.ProcessEnv): string {
  return resolveOfficialPluginStorageRootPath(resolveYCodeDataBaseDirSync(env ?? process.env));
}

export function getModelIoDir(cliStorageRoot: string, isDevelopment: boolean): string {
  return join(cliStorageRoot, isDevelopment ? "debug" : "rollout");
}

export function getProjectMemoryRoot(
  cliStorageRoot: string,
  workingDirectory: string,
  workspaceIdentity?: string,
): string {
  return resolveProjectMemoryRoot({
    cliStorageRoot,
    workspaceIdentity,
    workspacePath: workingDirectory,
  });
}

export function projectIdFromDirectory(directory: string): ProjectId {
  return createProjectId(
    directory
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "default",
  );
}
