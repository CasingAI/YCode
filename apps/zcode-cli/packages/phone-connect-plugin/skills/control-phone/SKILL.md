---
name: control-phone
title: Phone control
description: "Use when the user asks to see, verify, or operate a Xiaomi/HyperOS phone from Y Code: taking phone screenshots, tapping/swiping/typing on the phone, launching phone apps, reading recent apps, or driving a mobile app through its real UI. This skill drives the phone from JSVM through the `devices()` and `Phone` APIs backed by the desktop phone-connect daemon."
---

# Phone control (phone-connect)

Use this skill for Xiaomi/HyperOS phone tasks from `JSVM` calls: listing discovered phones, viewing the screen, clicking, swiping, typing, pressing keys, launching apps, listing recent apps, and reading or updating the phone companion's settings. The phone must be a Xiaomi/HyperOS device signed into the same Xiaomi account as this machine and reachable over the network.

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

## Basic flow

`devices()` and `Phone` are available in the `JSVM` live instance; no import or bootstrap snippet is needed. State kept on globals persists across `JSVM` calls in the same live instance.

```js
const list = await devices();
const phone = await new Phone(list[0].hash);

const { image, position } = await phone.movePointer(x, y);
emitImage(image);

const result = await phone.clickPointer(position);
emitImage(result.image);
return result.fresh;
```

Call `await phone.stop()` when finished. Without it, control is released when the `JSVM` instance is destroyed, reset, or the session closes. To continue over several `JSVM` calls, keep the `Phone` instance on a global; after `stop()` create a new `Phone` instead of reusing the closed one.

## API

| Call | Purpose |
| --- | --- |
| `await devices()` | List discovered and remembered phones as `{ hash, name, status, lastConnectedMs? }` (no `did`; `status`: `online` / `standby` / `offline`; `lastConnectedMs`: epoch ms of the most recent successful connection, absent when never connected) |
| `await new Phone(hash)` | Validate the device and acquire the exclusive control lease |
| `await phone.movePointer(x, y)` | Validate phone native-display pixel coordinates, move the pointer, return `{ image, position }` |
| `await phone.clickPointer(position)` | Tap at the pointer handle; returns `{ image, fresh }` |
| `await phone.longPressPointer(position, ms?)` | Long-press at the handle; optional duration in milliseconds |
| `await phone.swipe(fromPosition, toPosition, ms?)` | Swipe between two handles on the same device and resolution |
| `await phone.typeText("文本")` | Inject non-empty text; returns `{ image, fresh }` |
| `await phone.pressKey(key)` | Inject a supported key; returns `{ image, fresh }` |
| `await phone.nav("home"\|"back"\|"recents")` | Navigate; returns `{ image, fresh }` |
| `await phone.startApp("com.example.app")` | Launch an app on the phone display; returns `{ image, fresh }` |
| `await phone.recentApps()` | List recent apps as `{ name, package }` |
| `await phone.screenshot()` | Capture the current frame; returns `{ image, fresh }` |
| `await phone.getSettings()` | Read the seven companion settings from the phone as a JSON object |
| `await phone.updateSettings(patch)` | Submit a partial settings object and return the full merged settings |
| `await Phone.listNotifications(filters?)` | Static: list current phone notifications with optional `package` / `appName` / `content` filters |
| `await Phone.clearNotifications(options)` | Static: clear a notification (`scope: "key"`), one app's notifications (`scope: "app"`), or all clearable ones (`scope: "all"`) |
| `await phone.stop()` | Release control (idempotent; does not stop the mirror stream) |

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
- While you hold the control lease and the mirror session is alive, the companion automatically lowers brightness (requires the phone's "modify system settings" permission, otherwise brightness is skipped) and silences all controllable audio streams; it restores the original values when AI control ends, times out, or the session stops. This does not affect screenshots, raw captures, or future internal audio capture.
- The user can change these settings with graphical controls in the phone app (the screensaver page also has an immediate preview button); the phone is the only owner and there is no cache. Read settings again if you need the current values after the user might have changed them.
- Read or update settings only when it serves the user's request (for example changing how AI takeover behaves); do not change them silently as a side effect of unrelated phone work.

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

### Images and freshness

- `image` is `{ bytes: Uint8Array, mimeType: "image/png", width, height }`. Pass it straight to `emitImage(image)`.
- `fresh` is `true` when the frame is the current raw display frame (no barrier) or at/after the input barrier, and `false` when waiting timed out and the newest raw frame was returned. Captures come from the raw uncompressed display channel, independent of the preview stream, codec parameters, or keyframes.
- If `fresh` is `false` for a just-performed action, capture again or repeat the action rather than assuming the old frame shows the result.

### Pointer handles

- Coordinates cannot be tapped directly. Call `movePointer(x, y)` first to get `position` (an opaque 32-hex string), then pass it to `clickPointer`, `longPressPointer`, or `swipe`.
- A handle expires after 60 seconds and is bound to the session, device, and resolution.
- Native display resolution changes clear all handles (`PHONE_RESOLUTION_CHANGED`); changing only the preview stream resolution does not affect coordinates or existing handles. Unknown, expired, or cross-device handles fail with `PHONE_INVALID_HANDLE`. Call `movePointer` again to recover.
- `swipe` requires two handles from the same device and resolution.
- `pressKey` supports `enter`, `backspace`, `delete`, `dpad-up`, `dpad-down`, `dpad-left`, `dpad-right`, `dpad-center`.

## Operating rules

- Inspect the screen before acting: call `screenshot()` or `movePointer()` first, pass the image to `emitImage`, and re-capture after each action to verify the result instead of assuming it worked.
- Coordinates are phone native-display pixels. Use the returned image's `width` and `height` to scale from a normalized position.
- The mirror session is exclusive. If the phone is controlled by another client, `new Phone(hash)` or an action fails with a busy error naming the owner; ask the user to release control in the desktop Phone Connect panel or wait for the lease to expire. Surface the error instead of retrying in a loop.
- If `new Phone(hash)` fails with `PHONE_DEVICE_OFFLINE`, the remembered phone is unreachable; surface the error and ask the user to check that the phone is powered on and on the same Wi-Fi. Do not automatically retry waking it.
- If `new Phone(hash)` fails with `PHONE_WAKE_FAILED`, the companion app rejected the wake request; surface the error and ask the user to open「YCode 互联」and confirm it is enabled. Do not automatically retry in a loop.
- If control is lost mid-task (`PHONE_NO_LEASE`), do not re-acquire automatically: the user may have taken control back (for example by closing the phone tab in the side pane). Explain what happened and ask before continuing phone operations.
- If `getSettings()` / `updateSettings()` fails with `PHONE_COMMAND_FAILED` saying the companion app is outdated, tell the user to update「YCode 互联」on the phone. If it fails with `PHONE_INVALID_ARGUMENT`, quote the returned reason and fix the patch keys/types/ranges before retrying.
- If notification calls fail with `PHONE_NOTIF_NO_LISTENER`, ask the user to open「YCode 互联」and enable permission item 8「通知使用权」; with `PHONE_NOTIF_UNSUPPORTED`, tell the user to update the companion app. Never retry a clear in a loop; when a key is missing, re-list first.
- Hiding the phone panel in the UI does not necessarily stop the backend session; do not stop a session just because a panel was closed.
- This plugin injects inputs and reads the screen; it has no OCR or element tree. Locate UI elements visually from the captured images.
- Never use CDP, DevTools, or UI automation to drive Y Code itself while working with the phone; phone control goes exclusively through this API.
