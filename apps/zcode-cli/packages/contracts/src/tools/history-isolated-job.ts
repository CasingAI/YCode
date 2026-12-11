// ============================================================
// History 隔离作业 — SessionStorePort 旁路扫描的作业形状
// ============================================================
// SQLite 文件库把 List/Read/Search 整次作业交到只读旁路；假 store / 内存库
// 不实现 runIsolatedHistoryJob，handler 走同一套 history-query 装配。
// 此外 listSessions / historyTextMessages 两个直连读也登记经同一旁路执行
// （kind: "listSessions" / "historyTextMessages"），避免会话列表与跨会话
// 正文扫描在主连接上同步阻塞事件循环；内存库回落主连接。
// 详见 docs/specs/session-history-tools.md 与 database-execution-governance.md。

import type { SessionId } from "../interfaces/shared.js";
import type {
  HistoryTextPageFacts,
  ListSessionsInput,
  MessageWithParts,
  SessionInfo,
} from "../interfaces/session-store.port.js";
import type {
  HistoryListInput,
  HistoryListOutput,
  HistoryReadInput,
  HistoryReadOutput,
  HistorySearchInput,
  HistorySearchOutput,
} from "./history.js";

export type IsolatedHistoryJob =
  | { kind: "list"; input: HistoryListInput }
  | { kind: "read"; input: HistoryReadInput; currentSessionId: SessionId }
  | { kind: "search"; input: HistorySearchInput }
  | { kind: "listSessions"; input: ListSessionsInput }
  | { kind: "historyTextMessages"; input: { sessionIDs: SessionId[] } }
  | {
      kind: "historyTextPage";
      input: {
        sessionID: SessionId;
        role: "assistant" | "user" | "both";
        fromSegment?: number | null;
        offset?: number;
        maxChars?: number;
      };
    };

export type IsolatedHistoryJobResult =
  | { kind: "list"; output: HistoryListOutput }
  | { kind: "read"; output: HistoryReadOutput }
  | { kind: "search"; output: HistorySearchOutput }
  | { kind: "listSessions"; output: SessionInfo[] }
  | { kind: "historyTextMessages"; output: Record<string, MessageWithParts[]> }
  | { kind: "historyTextPage"; output: HistoryTextPageFacts };

export interface IsolatedHistoryJobOptions {
  signal?: AbortSignal;
}
