import assert from "node:assert/strict";
import test from "node:test";
import {
  createReadOnlyOverlayController,
  READ_ONLY_OVERLAY_HOLD_MS,
  type ReadOnlyOverlaySchedule,
} from "../src/phone-connect/readOnlyOverlayController.js";

/** 手动时钟：调度与按下/松开时间戳同一条时间线，精确断言"补满 1 秒"。 */
function createManualClock() {
  let now = 0;
  let sequence = 0;
  const tasks = new Map<number, { at: number; fn: () => void; canceled: boolean }>();
  const schedule: ReadOnlyOverlaySchedule = (fn, delayMs) => {
    const id = ++sequence;
    tasks.set(id, { at: now + delayMs, fn, canceled: false });
    return {
      cancel: () => {
        const task = tasks.get(id);
        if (task) task.canceled = true;
      },
    };
  };
  const flush = (): void => {
    for (const task of Array.from(tasks.values())) {
      if (!task.canceled && task.at <= now) {
        task.canceled = true;
        task.fn();
      }
    }
  };
  return {
    schedule,
    /** 把虚拟时间拨到 toMs，随后触发所有到点任务。 */
    set(toMs: number): void {
      now = toMs;
      flush();
    },
    time: (): number => now,
  };
}

function createTracker() {
  const changes: boolean[] = [];
  return {
    changes,
    attach(controller: ReturnType<typeof createReadOnlyOverlayController>) {
      controller.onChange((visible) => changes.push(visible));
    },
  };
}

test("悬停显示、移开消失；初始不可见", () => {
  const clock = createManualClock();
  const controller = createReadOnlyOverlayController({ schedule: clock.schedule });
  assert.equal(controller.isVisible(), false);
  controller.hoverStart();
  assert.equal(controller.isVisible(), true);
  controller.hoverEnd();
  assert.equal(controller.isVisible(), false);
});

test("按住不满 1 秒：松开后不立即消失，补满 1 秒才消失", () => {
  const clock = createManualClock();
  const controller = createReadOnlyOverlayController({ schedule: clock.schedule });
  controller.pressStart(clock.time());
  assert.equal(controller.isVisible(), true);
  clock.set(300);
  controller.pressEnd(clock.time());
  assert.equal(controller.isVisible(), true, "松开（300ms）时仍显示");
  clock.set(999);
  assert.equal(controller.isVisible(), true, "按下起 999ms 时仍显示");
  clock.set(1000);
  assert.equal(controller.isVisible(), false, "按下起满 1 秒消失");
  assert.equal(READ_ONLY_OVERLAY_HOLD_MS, 1000);
});

test("按住满 1 秒：松开立即消失", () => {
  const clock = createManualClock();
  const controller = createReadOnlyOverlayController({ schedule: clock.schedule });
  controller.pressStart(clock.time());
  clock.set(READ_ONLY_OVERLAY_HOLD_MS);
  controller.pressEnd(clock.time());
  assert.equal(controller.isVisible(), false);
});

test("重复按下重置计时并取消上一次的补满", () => {
  const clock = createManualClock();
  const controller = createReadOnlyOverlayController({ schedule: clock.schedule });
  controller.pressStart(clock.time());
  clock.set(300);
  controller.pressEnd(clock.time()); // 安排 1000ms 收尾
  clock.set(600);
  controller.pressStart(clock.time()); // 重置
  clock.set(1000);
  assert.equal(controller.isVisible(), true, "旧收尾已被取消");
  controller.pressEnd(clock.time()); // 第二次按了 800ms
  clock.set(1599);
  assert.equal(controller.isVisible(), true);
  clock.set(1600); // 600+1000
  assert.equal(controller.isVisible(), false);
});

test("悬停期间按住：移开鼠标不消失，松开满 1 秒立即消失", () => {
  const clock = createManualClock();
  const controller = createReadOnlyOverlayController({ schedule: clock.schedule });
  controller.hoverStart();
  controller.pressStart(clock.time());
  controller.hoverEnd();
  assert.equal(controller.isVisible(), true, "按住期间移开鼠标仍显示");
  clock.set(1200);
  controller.pressEnd(clock.time());
  assert.equal(controller.isVisible(), false);
});

test("按住补满期间悬停接管：遮罩保持，移开才消失", () => {
  const clock = createManualClock();
  const controller = createReadOnlyOverlayController({ schedule: clock.schedule });
  controller.pressStart(clock.time());
  clock.set(200);
  controller.pressEnd(clock.time()); // 安排 1000ms 收尾
  controller.hoverStart(); // 悬停接管
  clock.set(5000);
  assert.equal(controller.isVisible(), true, "悬停接管取消收尾");
  controller.hoverEnd();
  assert.equal(controller.isVisible(), false);
});

test("中断（pointercancel）按松开规则收尾", () => {
  const clock = createManualClock();
  const controller = createReadOnlyOverlayController({ schedule: clock.schedule });
  clock.set(500);
  controller.pressStart(clock.time());
  clock.set(900);
  controller.pressEnd(clock.time()); // 系统中断，等同松开：按了 400ms
  assert.equal(controller.isVisible(), true);
  clock.set(1500);
  assert.equal(controller.isVisible(), false);
});

test("onChange 按变化顺序通知；dispose 后停止", () => {
  const clock = createManualClock();
  const controller = createReadOnlyOverlayController({ schedule: clock.schedule });
  const tracker = createTracker();
  tracker.attach(controller);
  controller.hoverStart();
  controller.hoverEnd();
  assert.deepEqual(tracker.changes, [true, false]);
  controller.pressStart(clock.time());
  controller.dispose();
  clock.set(READ_ONLY_OVERLAY_HOLD_MS);
  assert.equal(controller.isVisible(), false);
  // 释放的收尾会清一次显示态（true→false 各一次），此后不再有任何通知。
  assert.deepEqual(tracker.changes, [true, false, true, false]);
});
