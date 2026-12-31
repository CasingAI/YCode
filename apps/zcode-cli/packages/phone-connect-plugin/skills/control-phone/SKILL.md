---
name: control-phone
title: Phone control
description: "Use when the user asks to see, verify, or operate a Xiaomi/HyperOS phone from Y Code: reading the screen as UI text elements and X-shaped close icons with snapshot and offline recognition, taking phone screenshots, tapping/swiping/typing on the phone, launching phone apps, reading recent apps, reading or clearing notifications, or driving a mobile app through its real UI. This skill drives the phone from JSVM through the `devices()` and `Phone` APIs backed by the desktop phone-connect daemon."
---

# Phone control (phone-connect)

Use this skill for Xiaomi/HyperOS phone tasks from `JSVM` calls: listing discovered phones, reading the screen as compact elements (text plus `✕` close icons) with `phone.snapshot()` and built-in offline recognition, viewing the screen, clicking, swiping, typing, pressing keys, launching apps, listing recent apps, and reading or updating the phone companion's settings. The phone must be a Xiaomi/HyperOS device signed into the same Xiaomi account as this machine and reachable over the network.

## Before you start

1. On the Xiaomi phone, Xiaomi 互联/跨屏协作 must be enabled, the same Xiaomi account signed in, and the YCode companion app「YCode 互联」installed with all permissions enabled (the app keeps the phone discoverable, turns on the screen automatically when unplugged, and while charging shows a built-in screensaver that exits with a single tap and no unlock; during screen mirroring, if the system briefly turns the screen off after a remote tap, the companion app re-lights it without bringing the screensaver back; after the one-time install it needs no ADB wake-up). The phone and this machine must be on the same network.
2. In `JSVM`, confirm discovery:

```js
const list = await devices();
return list; // [{ hash, name, status, lastConnectedMs? }]
```

`status` is `online` (currently broadcasting and online), `standby` (remembered but not broadcasting, usually asleep; connecting wakes it explicitly), or `offline` (confirmed unreachable; do not try to connect). If several devices are returned, prefer `online` first and do not pick an `offline` device. Devices this machine has successfully connected to before also carry `lastConnectedMs` — the epoch-millisecond time of the most recent successful connection (absent for devices only discovered but never connected, and for replies from older daemons). When the user means "the phone from last time" / "之前连的那台", pick the device with the largest `lastConnectedMs`; when two or more devices have been connected and the choice is ambiguous, present the candidates with that time and let the user confirm.

The phone-connect daemon starts automatically: when it is not running, the host launches the bundled `mcl mirror-serve` and retries, so a `devices()` call normally just works without opening the desktop panel first.

- If `devices()` fails with `PHONE_DAEMON_UNAVAILABLE` even after a retry, the bundled binary is missing or failed to start; ask the user to open the desktop Phone Connect panel and connect the phone there.
- If `devices()` succeeds but the list is empty, the daemon is up but has no discovered or remembered phone yet: wait a few seconds and call `devices()` again. If it is still empty, ask the user to check the preconditions in step 1 (including opening「YCode 互联」on the phone and enabling every permission), or to open the desktop Phone Connect panel to log in to the Xiaomi account.
- Calling `devices()` never wakes the phone. A remembered phone stays listed as `standby` while the screen is off and after the daemon restarts; only an explicit `new Phone(hash)` connection asks the companion app to wake it.

## Installing the companion app on a new phone

A brand-new phone does not need the companion app to be connected first: mDNS discovery, mirroring, input injection, and (on Windows) mirror-stream screenshots work without it. Only `startApp`, `recentApps`, settings, notifications, and wake-up require the paired companion app. `Phone.installServer()` starts a local LAN HTTP server (all routes under `/phonekeeper/`) and returns `{ url }`; it needs no control lease and never exposes the pairing key to you. Use the phone's mirror + input injection to install the app yourself:

1. Connect as usual (`devices()` → `await new Phone(hash)`). Confirm you can see the phone screen with `screenshot()` / `movePointer()`.
2. Call `const { url } = await Phone.installServer();` and keep `url` (for example `http://192.168.1.20:53412/phonekeeper/`).
3. On the phone, open a browser. Without the companion app `startApp` is unavailable, so use `nav("home")` and locate the browser icon (or the search bar) visually from the screenshot; tap it, then tap the address bar.
4. `typeText(url)` and press `enter`. Verify the page titled「YCode 互联」loads.
5. Tap the download button (「下载安装包」). When the browser warns about the APK or unknown apps, confirm download; in the system installer allow installing from this source if prompted, then tap install (「安装」). If a Play Protect / security warning appears, choose to continue installing.
6. After installation, return to the browser page (or switch back with `nav("recents")`) and tap the pairing button (「完成配对」). It opens `ycode-phonekeeper://pair?key=…` in「YCode 互联」and saves the pairing key automatically. Do not print, copy, or read the `key` query parameter; you only need the `url`. If the app shows paired, continue.
7. In「YCode 互联」open the「权限」page and enable every item the page lists, tapping「去开启」and confirming in the system/MIUI screen, then returning: 通知权限、通知使用权、悬浮窗 / 后台亮屏、电池优化白名单、小米自启动、后台弹出界面、锁屏显示、修改系统设置. The page shows「权限已齐全」when done.
8. If a mostly black screen with the faint hint「现在处在屏保模式」appears, tap anywhere to exit it and continue.
9. Call `await phone.stop()` then `await new Phone(hash)` (or keep using the same session after the companion connects) and verify `screenshot()` / `getSettings()` work through the companion app.

Common blockers: the browser may start with a welcome/consent page (dismiss it); the first download may require tapping a system confirmation; the installer may need the unknown-source switch enabled in system settings; after install use the system「完成」or return to the browser manually; if the pairing button opens nothing, open「YCode 互联」from the launcher and check the「配对」page. The install server stays up for the process lifetime, so the same `url` can be reused if the download is interrupted.

## Basic flow

`devices()` and `Phone` are available in the `JSVM` live instance; no import or bootstrap snippet is needed. State kept on globals persists across `JSVM` calls in the same live instance.

```js
const list = await devices();
const phone = await new Phone(list[0].hash);

const before = await phone.snapshot();
const match = before.elements.find((element) => element.text.includes("目标文字"));
if (!match) throw new Error("目标文字未出现在当前屏幕");

const { position } = await phone.movePointer(match.center.x, match.center.y);
const result = await phone.clickPointer(position);
const after = await phone.snapshot();
return { before: before.elements, after: after.elements, fresh: result.fresh };
```

`phone.snapshot()` is the default way to read the screen: it captures the current frame, runs offline OCR and X/close-icon detection on that frame, and returns `{ screen: { width, height }, elements: [{ text, center: { x, y } }] }`. OCR lines appear as their `text` and detected X-shaped close icons appear as `text: "✕"`; each `center` is the recognized box center in phone pixels, ready for `movePointer`; no image is delivered. An icon overlapping an OCR line box by more than half its area is merged into that text line, so only the text element remains. `emitImage(image)` is the only way to deliver a picture to the model, at most 4 images per eval; call `screenshot()` / `emitImage` only when the next step needs to see non-text visuals (pictures, layout, or snapshot found nothing useful). Action results still contain a local `TinyImage` in `image`; use `await image.ocr()` on it only when you need raw boxes, confidence, `region` / `scale`, or a crop/resize, and `await image.icons()` only when you need raw icon boxes—not for ordinary screen reading. For scanning multiple screens or long lists, keep the loop inside the script, accumulate only snapshot elements or needed text, and do not call `emitImage` in the loop.

Call `await phone.stop()` when finished. Without it, control is released when the `JSVM` instance is destroyed, reset, or the session closes. To continue over several `JSVM` calls, keep the `Phone` instance on a global; after `stop()` create a new `Phone` instead of reusing the closed one.

## API

| Call | Purpose |
| --- | --- |
| `await devices()` | List discovered and remembered phones as `{ hash, name, status, lastConnectedMs? }` (no `did`; `status`: `online` / `standby` / `offline`; `lastConnectedMs`: epoch ms of the most recent successful connection, absent when never connected) |
| `await new Phone(hash)` | Validate the device and acquire the exclusive control lease |
| `await phone.movePointer(x, y)` | Validate phone display (mirror-stream) pixel coordinates, move the pointer, return `{ image, position }` |
| `await phone.clickPointer(position)` | Tap at the pointer handle; returns `{ image, fresh }` |
| `await phone.longPressPointer(position, ms?)` | Long-press at the handle; optional `ms` integer 0–2000 (0 or omitted uses the daemon default) |
| `await phone.swipe(fromPosition, toPosition, ms?)` | Swipe between two handles on the same device and resolution; optional `ms` integer 0–2000 |
| `await phone.typeText("文本")` | Inject non-empty text; returns `{ image, fresh }` |
| `await phone.pressKey(key)` | Inject a supported key; returns `{ image, fresh }` |
| `await phone.nav("home"\|"back"\|"recents")` | Navigate; returns `{ image, fresh }` |
| `await phone.startApp("com.example.app")` | Launch an app by non-empty package name on the phone display; returns `{ image, fresh }` |
| `await phone.recentApps()` | List recent apps as `{ name, package }` |
| `await phone.screenshot()` | Capture the current frame without waiting for an input barrier; returns `{ image, fresh }` |
| `await phone.snapshot()` | Capture the current frame and run offline OCR plus X-icon detection; returns `{ screen: { width, height }, elements: [{ text, center: { x, y } }] }` (text lines and `"✕"` close icons), no image |
| `await phone.getSettings()` | Read the seven companion settings from the phone as a JSON object |
| `await phone.updateSettings(patch)` | Submit a partial settings object and return the full merged settings |
| `await phone.getStreamConfig()` | Read the WFD video bitrate ceiling in bits/s as `{ maxBitrateBps }` |
| `await phone.updateStreamConfig({ maxBitrateBps })` | Set the bitrate ceiling (integer 1–8 Mbps, default 4 Mbps); reconnects the video stream (about 1–2 s of blank frames) |
| `await phone.requestKeyframe()` | Ask the phone for an immediate keyframe (IDR); shares a 500 ms throttle with internal recovery requests |
| `await Phone.listNotifications(filters?)` | Static: list current phone notifications with optional `package` / `appName` / `content` filters |
| `await Phone.clearNotifications(options)` | Static: clear a notification (`scope: "key"`), one app's notifications (`scope: "app"`), or all clearable ones (`scope: "all"`) |
| `await Phone.installServer()` | Static: start or reuse the LAN install server and return `{ url }` (the install page address for the phone browser) |
| `await phone.stop()` | Release control (idempotent; does not stop the mirror stream) |

### Screen snapshot, images, OCR, and coordinates

`await phone.snapshot()` is the default way to inspect the phone screen. It takes a screenshot and runs offline OCR and X/close-icon detection on that same frame, returning only compact elements:

- `screen: { width, height }` is the current frame's size in phone display pixels (useful for swipes and screen-range calculations).
- `elements` contains recognized text lines (`{ text: "文字", center }`) and X-shaped close icons (`{ text: "✕", center }`), each with only `{ text, center: { x, y } }`; `center` is the geometric center of the recognized box rounded to integer pixels and can be passed directly to `movePointer`. An icon overlapping an OCR line box by more than half its area is merged into the text line and not returned separately. Elements are sorted top-to-bottom, then left-to-right.
- It returns no image, no joined full text, no per-element width/height, no confidence, and no raw box. It never delivers a picture and does not change pointer handles or the control lease. When nothing is recognized, `elements` is `[]`.
- `center` exists only on snapshot elements. Do not confuse it with `image.ocr()` / `image.icons()`, whose boxes have `x` / `y` at the top-left corner.

Every phone action returns `image` as a `TinyImage` (immutable, not a plain object); read-only `width`, `height`, `mimeType`, `byteLength`, and `bytes` (a fresh copy on each read). The image stays inside the sandbox and is never delivered to the model unless you explicitly call `emitImage(image)`; at most 4 images are delivered per eval. `emitImage` belongs to the current eval and returns `undefined`.

- `await image.ocr(options?)` is the raw image OCR API (use it when you need boxes, confidence, `region` / `scale`, or a crop/resized image) and returns `{ text, lines, width, height }`.
  - `options.region?: { x, y, width, height }` limits OCR to a rectangle in the current image's pixels; `options.scale?: number` scales the selected region before recognition (`0 < scale <= 4`, default `1`), useful for small text.
  - `width` / `height` are the current image's dimensions, not the region or scaled dimensions.
  - `lines` is sorted top-to-bottom, then left-to-right; each line is `{ text, box: { x, y, width, height }, confidence }` with integer pixel boxes in the current image and `confidence` between 0 and 1. `text` joins the line texts with `\n`; it is `""` and `lines` is `[]` when nothing is recognized.
  - Limits: 2000 lines and 200,000 UTF-16 code units of text; exceeding a limit throws instead of truncating. OCR runs locally with bundled models and never calls a cloud service or OS text recognizer. `image.ocr()` does not include geometric icons in its results.
- `await image.icons()` is the offline icon-detection API: it finds X/✕/× close-style icons (dark-on-light and light-on-dark) and returns `{ icons: [{ label: "✕", box: { x, y, width, height } }], width, height }`, sorted top-to-bottom then left-to-right with integer pixel boxes in the current image; at most 200 icons. `ocr()` and `icons()` are independent; use `snapshot()` when you just need all tappable text and `✕` centers.
- `await image.crop({ x, y, width, height })` and `await image.resize({ width } | { height } | { scale })` return new `TinyImage` values and leave the original unchanged. Crop or restrict `region` to read only the area you need, or scale up small text before OCR. OCR/icons/crop/resize are independent of pointer handles and control leases, but the image is a snapshot: capture again after actions.
- To tap a snapshot element, pass its `center.x` / `center.y` to `movePointer(x, y)` to obtain a pointer handle, then `clickPointer(position)`; raw coordinates cannot be tapped directly. If you use raw `image.ocr()` or `image.icons()` instead, compute the center from `box` yourself.
- Return only the text, matched elements, or boxes the model needs. Do not send a screenshot every step or call `emitImage` inside a snapshot/OCR loop. Use `emitImage` (optionally on a crop) only when pictures, layout, or visual confirmation matter, or when snapshot returns nothing useful.
- The first snapshot/OCR call loads the local models and can take noticeably longer than crop/resize; allow for it in eval timeouts and run long snapshot/OCR loops in the background when needed. `crop` / `resize` / `ocr` / `icons` failures carry `TINY_IMAGE_*` error codes (for example `TINY_IMAGE_OCR_FAILED`, `TINY_IMAGE_INVALID_ARGUMENT`, `TINY_IMAGE_TOO_LARGE`); catch them in the script and fall back to `emitImage` when visual inspection can still complete the task.

### Companion settings and AI takeover

The phone companion app「YCode 互联」stores one JSON settings object in its private files. Read it with `await phone.getSettings()` and change it with `await phone.updateSettings(patch)`. Only these seven flat keys exist and unknown keys are rejected:

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `aiTakeover.dimScreen` | boolean | `true` | Lower screen brightness while AI controls the phone |
| `aiTakeover.screenBrightnessPercent` | integer 0–100 | `0` | Target brightness percentage (0 = minimum) |
| `aiTakeover.silenceAllSounds` | boolean | `true` | Silence all sounds (including alarms) while AI controls the phone |
| `aiTakeover.soundVolumePercent` | integer 0–100 | `0` | Target volume percentage for all audio streams (0 = silent) |
| `screensaver.enabled` | boolean | `true` | Enable the plug-in low-brightness screensaver after idle screen timeout; when `false`, the phone uses the system default screen-off |
| `screensaver.brightnessPercent` | integer 0–100 | `6` | Screensaver screen brightness percentage |
| `screensaver.showHint` | boolean | `true` | Show a faint grey "现在处在屏保模式" hint that jumps to a random position every 5 seconds (off = pure black) |

- `updateSettings(patch)` accepts a plain JSON object (not an array/null) with any subset of the keys and returns the full seven-key object. Invalid keys, wrong types, non-integer or out-of-range percentages fail with `PHONE_INVALID_ARGUMENT` and change nothing; read the error text and correct the patch instead of guessing.
- The screensaver appears only when the phone is plugged in, untouched for the system screen timeout, and unlocked; a tap anywhere exits it. When taking a screenshot during the screensaver you will see a mostly black frame with the faint moving hint text unless `screensaver.showHint` is `false`.
- While you hold the control lease and the mirror session is alive, the companion automatically lowers brightness (requires the phone's "modify system settings" permission, otherwise brightness is skipped) and silences all controllable audio streams; it restores the original values when AI control ends, times out, or the session stops. This does not affect the mirrored picture or screenshots.
- The user can change these settings with graphical controls in the phone app (the screensaver page also has an immediate preview button); the phone is the only owner and there is no cache. Read settings again if you need the current values after the user might have changed them.
- Read or update settings only when it serves the user's request (for example changing how AI takeover behaves); do not change them silently as a side effect of unrelated phone work.

### Stream bitrate and keyframes

- `getStreamConfig()` / `updateStreamConfig(patch)` read and set the WFD video bitrate ceiling (`maxBitrateBps`, integer `1000000`–`8000000`, default `4000000`). The patch must be a plain JSON object containing only `maxBitrateBps`; anything else fails with `PHONE_INVALID_ARGUMENT` and changes nothing.
- The ceiling caps the phone encoder's bitrate, trading bandwidth against motion detail; the stream and screenshots always stay at the phone's native resolution. It is negotiated at WFD handshake, so an update reconnects the video stream: the control session stays alive and the picture resumes after about 1–2 seconds. The daemon restores the default 4 Mbps when your control lease ends (stop, takeover, expiry, or mirror session end).
- `requestKeyframe()` asks the phone for an immediate keyframe without changing state and resolves to `undefined`; it shares a 500 ms throttle with internal recovery requests. Transport (UDP first, automatic TCP fallback) is internal and not configurable. Adjust the bitrate only when it serves the user's request.

### Notifications

`Phone.listNotifications(filters?)` and `Phone.clearNotifications(options)` are static methods on `Phone`: they work without `new Phone(hash)`, do not require a control lease, and do not wake the phone.

```js
const { notifications, total } = await Phone.listNotifications({
  package: "com.tencent.mm",
  content: "转账",
});
const { cleared, skipped } = await Phone.clearNotifications({
  scope: "key",
  key: notifications[0].key,
});
```

- `filters` may be omitted or `null`; otherwise a plain object with any of `package` (exact, case-sensitive), `appName` (official app display name, exact ignoring case), `content` (substring ignoring case, matched against `title` or `text`). Multiple filters must all match. Values must be non-empty strings.
- Result: `{ notifications, total }`. `total` is the count before filtering. Each item has `package`, `app_name`, `key`, `id`, `title`, `text`, `sub_text`, `big_text`, `post_time` (system arrival time, ms), `when` (app-declared display time, ms), `clearable` (false for ongoing/foreground notifications that cannot be cleared). Snapshots keep at most the newest 100 notifications and truncate text fields to 500 characters.
- `clearNotifications(options)` requires a plain object with `scope`:
  - `{ scope: "key", key }`: clear one notification using a `key` from the current list; must not include `package`. If the notification is gone, fails with `PHONE_NOTIF_NOT_FOUND`.
  - `{ scope: "app", package }`: clear all clearable notifications of one app; must not include `key`.
  - `{ scope: "all" }`: clear all clearable notifications; must not include `key` or `package`.
- Clear returns `{ cleared, skipped }`. Non-clearable notifications are listed in `skipped` as `{ key, package, reason: "ongoing" }` and are not counted in `cleared`. Cancellation is asynchronous; verify with a fresh `listNotifications()` call.
- Clearing with no mirror session needs no lease. While a mirror session exists, clearing must come from the current lease owner, otherwise it fails with `PHONE_BUSY` / `PHONE_NO_LEASE`; listing always works regardless of the lease.
- Errors: `PHONE_NOTIF_NO_LISTENER` means 「通知使用权」(permission row 8) is not enabled in「YCode 互联」; `PHONE_NOTIF_UNSUPPORTED` means the companion app is outdated and must be updated; `PHONE_DEVICE_OFFLINE` means the phone could not be located/reached (never woken); `PHONE_NOTIF_NOT_FOUND` means the key is no longer active; `PHONE_INVALID_ARGUMENT` means invalid filters/options and no request was sent. For notifications this is a one-shot read on demand, not a subscription.

### Freshness

- `fresh` is `true` when no input barrier was given or the returned frame is at/after the input barrier, and `false` when the barrier wait timed out and the newest buffered frame was returned. Captures come from decoding the mirror stream's current GOP; the picture is negotiated by the mirroring session, so there is no separate raw capture channel.
- If `fresh` is `false` for a just-performed action, capture again or repeat the action rather than assuming the old frame shows the result.

### Pointer handles

- Creating a new `Phone` in the same session releases the previous lease and invalidates its pointer handles.
- Coordinates cannot be tapped directly. Call `movePointer(x, y)` first to get `position` (an opaque 32-hex string), then pass it to `clickPointer`, `longPressPointer`, or `swipe`.
- A handle expires after 60 seconds and is bound to the session, device, and resolution.
- Mirror display resolution changes clear all handles (`PHONE_RESOLUTION_CHANGED`). Unknown, expired, or cross-device handles fail with `PHONE_INVALID_HANDLE`. Call `movePointer` again to recover.
- `swipe` requires two handles from the same device and resolution.
- `pressKey` supports `enter`, `backspace`, `delete`, `dpad-up`, `dpad-down`, `dpad-left`, `dpad-right`, `dpad-center`.

## Operating rules

- Inspect the screen before acting: call `await phone.snapshot()` first, locate targets by `elements[].text` (including `"✕"` for X-shaped close buttons), and tap at `center.x` / `center.y`; call `snapshot()` again after each action to verify the result instead of assuming it worked. Use `image.ocr()` only when you need raw boxes, confidence, `region` / `scale`, or crop/resize, and `image.icons()` only when you need raw icon boxes.
- Default to snapshot elements, not pictures: action results already carry a local `TinyImage`, so only call `emitImage(image)` when the next step truly needs to see a picture (pictures, layout, visual confirmation, or snapshot found no useful elements). Never call `emitImage` once per step or inside an OCR loop; at most 4 images are delivered per eval.
- Coordinates are mirror-stream pixels (the phone's negotiated display resolution). Use snapshot `elements[].center` for targets and snapshot `screen.width` / `screen.height` for relative swipe positions; raw OCR/icon `box.x/y` is the top-left corner, not the center.
- The mirror session is exclusive. If the phone is controlled by another client, `new Phone(hash)` or an action fails with a busy error naming the owner; ask the user to release control in the desktop Phone Connect panel or wait for the lease to expire. Surface the error instead of retrying in a loop. If the busy error names another AI session as a Markdown link like `[sess_…](ycode://session/open?sessionId=…)`, copy that link unchanged into your reply (not inside backticks or a code block) so the user can click it to open that session.
- If `new Phone(hash)` fails with `PHONE_DEVICE_OFFLINE`, the remembered phone is unreachable; surface the error and ask the user to check that the phone is powered on and on the same Wi-Fi. Do not automatically retry waking it.
- If `new Phone(hash)` fails with `PHONE_DEVICE_NOT_FOUND`, the hash is not in the current device list; call `devices()` again and use a listed hash rather than retrying the same one.
- If `new Phone(hash)` fails with `PHONE_WAKE_FAILED`, the companion app rejected the wake request; surface the error and ask the user to open「YCode 互联」and confirm it is enabled. Do not automatically retry in a loop.
- Other errors: `PHONE_INVALID_ARGUMENT` means bad coordinates, empty text, an unsupported key/nav target, or an invalid settings/stream-config/notification argument (fix the input; nothing was sent). `PHONE_COMMAND_FAILED` means the phone or daemon rejected the command (for example an uninstalled package or missing launch entry for `startApp`, or an outdated companion app); surface its message instead of retrying blindly. `PHONE_HOST_DISPOSED` means the sandbox instance was reset or replaced by a newer `Phone` instance; re-run the script with a fresh `new Phone(hash)`. `PHONE_DAEMON_PROTOCOL` means the daemon returned a malformed reply; report it instead of looping.
- If control is lost mid-task, the error code tells you what happened:
  - `PHONE_MIRROR_DROPPED`: the mirroring session itself dropped (network, phone side, or the phone screen locked). This is not something the user did — re-acquire control with `new Phone(hash)` and continue the task without asking; only explain to the user if it keeps dropping or re-acquiring fails (for example the screen stays locked).
  - `PHONE_NO_LEASE`: control was released, expired, or taken over (for example the user closed the phone tab in the side pane). Do not re-acquire automatically: explain what happened and ask before continuing phone operations.
- The user touching or swiping on the phone screen never revokes control and does not disturb the AI session; do not stop or ask for confirmation just because the user interacted with the phone.
- If `getSettings()` / `updateSettings()` fails with `PHONE_COMMAND_FAILED` saying the companion app is outdated, tell the user to update「YCode 互联」on the phone. If it fails with `PHONE_INVALID_ARGUMENT`, quote the returned reason and fix the patch keys/types/ranges before retrying.
- If notification calls fail with `PHONE_NOTIF_NO_LISTENER`, ask the user to open「YCode 互联」and enable permission item 8「通知使用权」; with `PHONE_NOTIF_UNSUPPORTED`, tell the user to update the companion app. Never retry a clear in a loop; when a key is missing, re-list first.
- Hiding the phone panel in the UI does not necessarily stop the backend session; do not stop a session just because a panel was closed.
- If an action fails with `PHONE_STREAM_NOT_READY`, the phone display resolution was not reported within 5 seconds; wait briefly and retry once, and surface the error if it persists. If `Phone.installServer()` fails with `PHONE_INSTALL_SERVER_FAILED`, the bundled companion APK or local install server failed to start; report the error instead of guessing a URL.
- This plugin injects inputs and reads the screen. It has no accessibility tree or structured element hierarchy: `phone.snapshot()` returns recognized text lines with `center` points (Chinese and English) plus X-shaped close icons as `text: "✕"` with `center` points, not buttons, roles, or an XML view; `image.ocr()` returns raw text lines with top-left `box` values and confidence; `image.icons()` returns raw icon labels and top-left `box` values. Use `snapshot()` first to locate text and close buttons; use `emitImage` for pictures, layout, or visual confirmation when snapshot is insufficient.
- Never use CDP, DevTools, or UI automation to drive Y Code itself while working with the phone; phone control goes exclusively through this API.
