import { stopDiskIoWorkerTelemetry } from "./diskIoWorkerBootstrap.js";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import {
  prepareAutomationStorage,
  prepareTasksIndexStorage,
} from "@zcode/services/storage-startup";
import {
  classifyDatabaseStartupError,
  databaseStartupErrorDetails,
  databaseMigrationFactsSchema,
} from "@zcode/shared";

const data = z
  .object({ id: z.enum(["tasks-index", "automations"]), path: z.string().min(1) })
  .strict()
  .parse(workerData);
try {
  const prepare = data.id === "automations" ? prepareAutomationStorage : prepareTasksIndexStorage;
  await prepare(data.path, (phase, migration) =>
    parentPort?.postMessage({ type: "progress", phase, migration }),
  );
  stopDiskIoWorkerTelemetry();
  parentPort?.postMessage({ type: "done" });
} catch (error) {
  stopDiskIoWorkerTelemetry();
  const migration = databaseMigrationFactsSchema.safeParse(
    error && typeof error === "object"
      ? (error as { startupMigration?: unknown }).startupMigration
      : undefined,
  );
  parentPort?.postMessage({
    type: "failed",
    migration: migration.success ? migration.data : undefined,
    errorCode: classifyDatabaseStartupError(error),
    ...databaseStartupErrorDetails(error),
  });
} finally {
  parentPort?.close();
}
