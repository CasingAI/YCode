export type ForkCommitFaultStage =
  | "afterChild"
  | "afterMessages"
  | "afterGoal"
  | "afterEntries"
  | "afterInput"
  | "afterCommandFact"
  | "beforeCommit";

/** 每个暂存批提交并释放写锁后触发；仅供发布边界测试观察交错，生产调用不得设置。 */
export type ForkCopyBatchEvent = {
  index: number;
  kind: "messages" | "checkpoint";
  sessionIds: string[];
};

export interface SqliteSessionStoreOptions {
  dbPath?: string;
  /** 仅供事务原子性测试；生产调用不得设置。 */
  forkCommitFaultAt?: ForkCommitFaultStage;
  /** 仅供启动锁等待边界测试；生产调用使用默认值。 */
  startupLockTimeoutMs?: number;
  /** 仅供接管过期分叉复制作业的测试；生产调用使用默认值。 */
  forkCopyJobTtlMs?: number;
  /** 仅供发布边界测试在批间暂停复制；生产调用不得设置。 */
  onForkCopyBatch?: (event: ForkCopyBatchEvent) => void | Promise<void>;
}

export interface SessionStoreDebugCounts {
  sessions: number;
  messages: number;
  parts: number;
  todos: number;
  targets: number;
  sessionEntries: number;
  permissions: number;
  localSettings: number;
  schemaMigrations: number;
  inputHistory: number;
  modelUsage: number;
  toolUsage: number;
  turnUsage: number;
}
