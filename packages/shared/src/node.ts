/**
 * Node-only shared utilities.
 *
 * This subpath must not be imported by renderer/browser bundles.
 */
export {
  resolveYCodeHomeDir,
  resolveYCodeSettingsFile,
  resolveYCodeStartupDataBaseDir,
  resolveYCodeDataBaseDirSync,
  resolveOfficialPluginStorageRoot,
  resolveYCodeSubagentStatePath,
  initializeYCodeDatabaseMode,
  getYCodeIndependentDatabaseMode,
  resolveYCodeSessionDatabasePath,
  YCODE_INDEPENDENT_DATABASE_ENV,
  isInsideOfficialZCodeDataDir,
  officialZCodeDataDirConflictError,
  OFFICIAL_ZCODE_DATA_DIR_CONFLICT_ERROR_CODE,
} from "./node/ycodeConfigPaths.js";
export { acquireFileLock } from "./node/atomicFileLock.js";
export { scanOfficialPluginCacheRoots } from "./node/officialPluginCache.js";
export {
  migrateUserSubagentMarkdown,
  migrateSubagentStateFile,
} from "./node/subagentMarkdownMigration.js";
export {
  atomicWritePrivateTextFile,
  backupCorruptFile,
  withFileLock,
  type SharedFileLockOptions,
} from "./node/privateFilePersistence.js";
export {
  createNodeSelfResourceSampler,
  NODE_SELF_RESOURCE_SAMPLE_INTERVAL_MS,
  type NodeSelfResourceSampler,
  type NodeSelfResourceSamplerOptions,
} from "./node/nodeSelfResourceTelemetry.js";
export {
  installNodeDiskIoInstrumentation,
  classifyDiskIoModule,
  type NodeDiskIoInstrumentation,
} from "./node/diskIoInstrumentation.js";
export {
  lowerProcessPriority,
  type LowerProcessPriorityOptions,
  type ProcessPriority,
  type ProcessPriorityResult,
} from "./node/processPriority.js";
