import { create } from "zustand";
import { logger } from "@/logger.js";

export interface ConfirmDialogRequest {
  title: string;
  testId?: string;
  description?: string;
  /** 特定业务弹框的稳定视觉规范；默认确认框不受影响。 */
  presentation?: "automation-confirmation";
  confirmLabel?: string;
  cancelLabel?: string;
  confirmVariant?: "default" | "destructive";
  showCloseButton?: boolean;
  showKeyboardHints?: boolean;
  compact?: boolean;
  /**
   * 隐藏「取消」按钮。用于纯告知型弹窗（如失败原因提示）：一个确认键就够了，
   * 双按钮会暗示存在第二种选择。Esc/遮罩点击仍按 dismiss 结算，不受阻拦。
   */
  hideCancel?: boolean;
  checkbox?: { label: string; onCheckedChange: (checked: boolean) => void };
}

type ConfirmDialogChoice = "confirm" | "cancel" | "dismiss";

/** 一次确认请求的句柄：供发起方在本尝试失效时定向关闭自己那一单，不误关他人的弹窗。 */
export type ConfirmDialogHandle = number;

interface PendingConfirmDialogRequest extends ConfirmDialogRequest {
  id: ConfirmDialogHandle;
  resolve: (choice: ConfirmDialogChoice) => void;
}

interface ConfirmDialogState {
  pendingRequest?: PendingConfirmDialogRequest;
  requestConfirmation: (payload: ConfirmDialogRequest) => Promise<boolean>;
  requestChoice: (payload: ConfirmDialogRequest) => Promise<ConfirmDialogChoice>;
  requestConfirmationTracked: (payload: ConfirmDialogRequest) => {
    handle: ConfirmDialogHandle | null;
    result: Promise<boolean>;
  };
  requestChoiceTracked: (payload: ConfirmDialogRequest) => {
    handle: ConfirmDialogHandle | null;
    result: Promise<ConfirmDialogChoice>;
  };
  /** 仅当在途请求正是该句柄时才按 dismiss 结算；句柄不匹配（含已被他人占用）时 no-op。 */
  dismissRequest: (handle: ConfirmDialogHandle) => void;
  settleConfirmation: (confirmed: boolean) => void;
  settleChoice: (choice: ConfirmDialogChoice) => void;
}

let nextConfirmDialogHandle = 1;

/** 构造一次确认请求的新句柄；store 单例进程内自增不回绕（回绕后旧句柄可能误命中新单）。 */
function allocateConfirmDialogHandle(): ConfirmDialogHandle {
  const handle = nextConfirmDialogHandle;
  nextConfirmDialogHandle += 1;
  return handle;
}

export const useConfirmDialogStore = create<ConfirmDialogState>((set, get) => ({
  pendingRequest: undefined,
  requestConfirmation: async (payload) => (await get().requestChoice(payload)) === "confirm",
  requestChoice: (payload) => get().requestChoiceTracked(payload).result,
  requestConfirmationTracked: (payload) => {
    const tracked = get().requestChoiceTracked(payload);
    return {
      handle: tracked.handle,
      result: tracked.result.then((choice) => choice === "confirm"),
    };
  },
  requestChoiceTracked: (payload) => {
    if (get().pendingRequest) {
      logger.warn("[ConfirmDialogStore] confirmation already in progress");
      return { handle: null, result: Promise.resolve("dismiss") };
    }

    const handle = allocateConfirmDialogHandle();
    const result = new Promise<ConfirmDialogChoice>((resolve) => {
      set({
        pendingRequest: {
          ...payload,
          id: handle,
          resolve,
        },
      });
    });
    return { handle, result };
  },
  dismissRequest: (handle) => {
    const pendingRequest = get().pendingRequest;
    // 句柄不匹配时不得误关他人正在进行的确认：保持现弹窗原样、也不 resolve 它。
    if (!pendingRequest || pendingRequest.id !== handle) {
      return;
    }
    set({ pendingRequest: undefined });
    pendingRequest.resolve("dismiss");
  },
  settleConfirmation: (confirmed) => get().settleChoice(confirmed ? "confirm" : "cancel"),
  settleChoice: (choice) => {
    const pendingRequest = get().pendingRequest;
    if (!pendingRequest) {
      return;
    }

    set({ pendingRequest: undefined });
    pendingRequest.resolve(choice);
  },
}));
