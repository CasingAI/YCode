import assert from "node:assert/strict";
import test from "node:test";
import { logger } from "../src/logger.js";
import { playSoundForStatus, prepareTerminalSounds } from "../src/lib/taskNotificationSound.js";

test("只预载选中的终态音，手势激活不漏出声音，复用播放器并记录播放失败", async (t) => {
  const instances: AudioStub[] = [];
  const doc = new EventTarget();
  let enabled = true;
  class AudioStub {
    preload = "";
    paused = true;
    muted = false;
    currentTime = 0;
    plays = 0;
    blocked = false;
    constructor(readonly src: string) {
      instances.push(this);
    }
    async play() {
      if (this.blocked) throw new DOMException("denied", "NotAllowedError");
      this.plays++;
      this.paused = false;
    }
    pause() {
      this.paused = true;
    }
  }
  const storage = { getItem: (key: string) => (key.endsWith("-enabled") ? String(enabled) : null) };
  for (const [name, value] of Object.entries({
    Audio: AudioStub,
    document: doc,
    localStorage: storage,
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, name, old);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const warn = t.mock.method(logger.lifecycle, "warn", () => {});
  const dispose = prepareTerminalSounds(true);
  assert.equal(instances.length, 2);
  assert.ok(instances.every((audio) => audio.preload === "auto" && audio.plays === 0));
  doc.dispatchEvent(new Event("click"));
  await Promise.resolve();
  assert.ok(instances.every((audio) => audio.paused && !audio.muted && audio.plays === 1));
  await playSoundForStatus("completed");
  const audio = instances.find((item) => !item.paused);
  assert.ok(audio);
  assert.equal(audio.plays, 2);
  assert.equal(instances.length, 2);
  audio.pause();
  const cleanup = prepareTerminalSounds(true);
  doc.dispatchEvent(new Event("keydown"));
  assert.equal(audio.muted, true);
  await playSoundForStatus("completed");
  assert.equal(audio.paused, false, "激活收尾不得暂停已接管的真实提醒");
  assert.equal(audio.muted, false);
  cleanup();
  audio.blocked = true;
  await playSoundForStatus("completed");
  assert.equal(warn.mock.callCount(), 1);
  assert.match(JSON.stringify(warn.mock.calls[0]?.arguments), /NotAllowedError/);
  enabled = false;
  await playSoundForStatus("completed");
  assert.equal(warn.mock.callCount(), 1);
  dispose();
});
