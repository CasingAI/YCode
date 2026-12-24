---
name: control-phone
title: Phone control
description: "Use when the user asks to see, verify, or operate a Xiaomi/HyperOS phone from Y Code: taking phone screenshots, tapping/swiping/typing on the phone, launching phone apps, reading recent apps, or driving a mobile app through its real UI. This skill drives the phone through the phone-connect plugin (mcl mirror-serve control protocol)."
---

# Phone control (phone-connect)

Use this skill for Xiaomi phone tasks: capturing the phone screen, injecting taps/swipes/text/keys, opening apps, and listing recent apps. The phone must be signed into the same Xiaomi account as this machine and reachable over the network.

## Before you start

1. The phone side needs Xiaomi 互联/跨屏协作 enabled and the phone awake; the desktop side needs the `mcl mirror-serve` daemon (bundled with Y Code desktop).
2. Run the doctor once per session before the first control attempt:

```js
const root = process.env.ZCODE_PLUGIN_ROOT;
const { pathToFileURL } = await import("node:url");
const { join } = await import("node:path");
await import(pathToFileURL(join(root, "skills", "control-phone", "scripts", "doctor.mjs")).href);
```

If the doctor reports the daemon is missing, say so and stop; do not try to install system tools or spawn the daemon from arbitrary paths.

## Bootstrap every JavaScript call

State does not persist between `mcp__node_repl__js` calls. Re-import the client at the start of each call:

```js
const root = process.env.ZCODE_PLUGIN_ROOT;
const { pathToFileURL } = await import("node:url");
const { join } = await import("node:path");
const phone = await import(
  pathToFileURL(join(root, "skills", "control-phone", "scripts", "phone-connect.mjs")).href
);
```

## Capabilities

| Call | Purpose |
| --- | --- |
| `phone.status()` | daemon + session + stream facts (codec, width/height, buffered frames) |
| `phone.mirrorStart("ip:port")` / `phone.mirrorStop()` | open/close the mirror session |
| `phone.screenshot(path)` | decode the newest frame to PNG at `path` (use `.h264` to dump the raw GOP for ffplay debugging) |
| `phone.tap(x, y)` / `phone.swipe(x1, y1, x2, y2, ms)` / `phone.longPress(x, y, ms)` | inject touch; coordinates are **phone pixel coordinates** (use `status().stream.width/height` to scale from a normalized position) |
| `phone.typeText("文本")` / `phone.pressKey(code)` / `phone.nav("back"\|"home"\|"menu")` | inject text / Android keycode / navigation |
| `phone.startApp("com.example.app")` | launch an app on the phone's virtual display |
| `phone.recentApps()` | list recent apps (needs the Xiaomi account certificate) |
| `phone.requestIdr()` | force a fresh keyframe after stalls |

Every call returns the daemon's JSON reply (`ok: true` or `{ok:false, error}`). Check `ok` before proceeding; on failure report the daemon's error text verbatim.

## Operating rules

- Take a screenshot first (`phone.screenshot`) to see the current state before tapping; re-screenshot after each action to verify the effect instead of assuming.
- The mirror session is exclusive: one phone stream at a time. If another viewer owns it, surface the daemon's error instead of retrying in a loop.
- Hiding the phone panel in the UI does not stop the backend session, and vice versa; do not stop the session just because a panel closed.
- This plugin injects inputs and reads the screen only. It has no OCR/element-tree layer yet (planned for phase 2), so locate UI elements visually from screenshots.
- Never use CDP, DevTools, or UI automation to drive YCode itself while working with the phone; phone control traffic goes exclusively through this client.
