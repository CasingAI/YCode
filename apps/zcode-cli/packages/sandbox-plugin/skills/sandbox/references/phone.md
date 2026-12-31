# Sandbox phone control (`devices` / `Phone`)

The `JSVM` live instance can list discovered Xiaomi/HyperOS phones and control one through the desktop `mcl mirror-serve` daemon. The daemon starts automatically: when it is not running, the host launches the bundled binary and retries, so a `devices()` call normally just works without opening the desktop Phone Connect panel first. `JSVM` never talks to the phone directly. While an AI session controls the phone, the companion app「YCode 互联」automatically lowers brightness and silences all sounds by default according to its settings, restoring them when AI control ends; use `Phone.getSettings()` / `Phone.updateSettings(patch)` to read or change those settings.

## Discover and acquire control

```js
const list = await devices(); // [{ hash, name, status, lastConnectedMs? }]
const phone = await new Phone(list[0].hash);
```

- `devices()` resolves to `Array<{ hash: string; name: string; status: "online" | "standby" | "offline"; lastConnectedMs?: number }>`. `hash` is a 16-character lowercase hex device identifier; there is no `did`. `status` is `online` (currently broadcasting), `standby` (remembered but not broadcasting, usually asleep; connecting wakes it), or `offline` (confirmed unreachable; do not try to connect). `lastConnectedMs` is the epoch-millisecond time of the most recent successful connection from this machine; it is absent for devices only discovered but never connected. To find "the phone from last time", pick the device with the largest `lastConnectedMs`.
- `await new Phone(hash)` validates the hash against the current `devices()` list and acquires control. It rejects when the device is unknown or when another client owns the control lease.
- The session uses one fixed client identifier (`sandbox-<sessionId>`). A second `new Phone(hash)` in the same session releases the first lease and invalidates its pointer handles.
- If `devices()` fails with `PHONE_DAEMON_UNAVAILABLE` even after the automatic retry, the bundled binary is missing or failed to start; ask the user to open the desktop Phone Connect panel.
- If `devices()` succeeds but the list is empty, the daemon is up but has not discovered the phone yet: wait a few seconds and retry, then ask the user to check the phone preconditions (same Xiaomi account, 互联/跨屏协作 enabled, same network, companion app「YCode 互联」installed with every permission enabled — after installation it wakes the phone automatically without ADB; while charging it shows a screensaver that a single tap dismisses without unlocking; during screen mirroring, if the system briefly turns the screen off after a remote tap, the companion app re-lights it without bringing the screensaver back) or to log in via the desktop panel.
- If control is lost mid-task, the error code tells you what happened:
  - `PHONE_MIRROR_DROPPED`: the mirroring session itself dropped (network, phone side, or the phone screen locked). This is not something the user did — re-acquire control with `new Phone(hash)` and continue the task without asking; only explain to the user if it keeps dropping or re-acquiring fails (for example the screen stays locked).
  - `PHONE_NO_LEASE`: control was released, expired, or taken over (for example the user closed the phone side-pane tab). Do not re-acquire automatically: explain and ask before continuing.
- The user touching or swiping on the phone screen never revokes control and does not disturb the AI session; do not stop or ask for confirmation just because the user interacted with the phone.

## Instance methods

All methods return a Promise. Results of actions have `{ image, fresh }`.

| Call | Result | Purpose |
| --- | --- | --- |
| `movePointer(x, y)` | `{ image, position }` | Move the pointer to phone pixel coordinates; returns an opaque 32-hex pointer handle |
| `clickPointer(position)` | `{ image, fresh }` | Tap at the handle's coordinates |
| `longPressPointer(position, ms?)` | `{ image, fresh }` | Long-press; `ms` is optional integer 0–2000 (0 or omitted uses the daemon default) |
| `swipe(fromPosition, toPosition, ms?)` | `{ image, fresh }` | Swipe between two handles on the same device and resolution; `ms` is optional integer 0–2000 |
| `typeText(text)` | `{ image, fresh }` | Inject non-empty text |
| `pressKey(key)` | `{ image, fresh }` | Inject a supported key |
| `nav(which)` | `{ image, fresh }` | Navigate with `home`, `back`, or `recents` |
| `startApp(pkg)` | `{ image, fresh }` | Launch a non-empty package name |
| `recentApps()` | `Array<{ name, package }>` | List recent apps |
| `screenshot()` | `{ image, fresh }` | Capture the current frame without waiting for an input barrier; use only when visual inspection or raw OCR is needed |
| `snapshot()` | `{ screen: { width, height }, elements: [{ text, center: { x, y } }] }` | Default way to read the screen: capture once, run offline OCR and X-icon detection, returning text elements (`text`) and close icons (`text: "✕"`) with center coordinates and no image |
| `getSettings()` | settings object | Read the companion's seven JSON settings from the phone |
| `updateSettings(patch)` | full settings object | Submit a partial settings patch and return the merged seven-key settings |
| `getStreamConfig()` | `{ maxBitrateBps }` | Read the WFD video bitrate ceiling in bits/s |
| `updateStreamConfig(patch)` | `{ maxBitrateBps }` | Set the WFD bitrate ceiling (`patch` = `{ maxBitrateBps }`, integer 1–8 Mbps); reconnects the video stream |
| `requestKeyframe()` | `Promise<void>` | Ask the phone for an immediate keyframe (IDR); 500 ms shared throttle |
| `stop()` | `Promise<void>` | Release control; idempotent, and does not stop the mirror stream |

## Static notification methods

`Phone.listNotifications(filters?)` and `Phone.clearNotifications(options)` are static methods on the `Phone` constructor. They need no `new Phone(hash)`, no mirror session, and no control lease, and they never wake the phone.

```js
const { notifications, total } = await Phone.listNotifications({
  package: "com.tencent.mm",
  content: "转账",
});
const cleared = await Phone.clearNotifications({ scope: "key", key: notifications[0].key });
```

| Call | Result | Purpose |
| --- | --- | --- |
| `Phone.listNotifications(filters?)` | `{ notifications, total }` | List current phone notifications; `filters` may be omitted/`null` or a plain object with `package` (exact), `appName` (app display name, exact ignoring case), `content` (substring ignoring case over title or text); all provided filters must match |
| `Phone.clearNotifications(options)` | `{ cleared, skipped }` | Clear notifications; `options` is a plain object with `scope`: `"key"` + `key` (no `package`), `"app"` + `package` (no `key`), or `"all"` (no `key`/`package`) |
| `Phone.installServer()` | `{ url }` | Start or reuse the LAN install server and return the install page address for the phone browser; needs no lease and never reveals the pairing key |

## Installing the companion app on a new phone

A new phone can be connected before「YCode 互联」is installed: discovery, mirroring, input injection and (on Windows) mirror-stream screenshots work without it. Only `startApp`, `recentApps`, settings, notifications and wake-up need the paired companion app. Install it yourself with the phone's mirror + input injection:

```js
const { url } = await Phone.installServer(); // e.g. http://192.168.1.20:53412/phonekeeper/
```

1. Connect normally (`devices()` → `await new Phone(hash)`) and confirm `screenshot()` shows the phone screen.
2. On the phone open a browser. `startApp` is unavailable before pairing, so use `nav("home")` and tap the browser icon or search bar visually, then tap the address bar.
3. `typeText(url)` + `pressKey("enter")` and confirm the「YCode 互联」install page opens.
4. Tap the download button（「下载安装包」）, confirm the download, allow unknown-source installation if asked, and install the APK.
5. Return to the browser page (or switch back with `nav("recents")`) and tap「完成配对」. It opens `ycode-phonekeeper://pair?key=…` in「YCode 互联」and writes the pairing key. Never print, copy, or inspect the `key` parameter; you only need `url`.
6. In「YCode 互联」open the「权限」page and enable all listed items: 通知权限、通知使用权、悬浮窗 / 后台亮屏、电池优化白名单、小米自启动、后台弹出界面、锁屏显示、修改系统设置. The page shows「权限已齐全」when done.
7. If a mostly black screen with the faint hint「现在处在屏保模式」appears, tap anywhere to exit it.
8. Verify `screenshot()` still works and `getSettings()` now returns the phone's settings, then continue the task.

Common blockers: browser welcome/consent page (dismiss), download confirmation dialog, unknown-source authorization, installer「完成」button, pairing button not opening the app (open「YCode 互联」manually and check「配对」), and the 15-second idle screensaver (tap to exit). The same `url` stays valid for the process lifetime.

- Each notification: `{ package, app_name, key, id, title, text, sub_text, big_text, post_time, when, clearable }`. `post_time` is the system arrival time in ms and `when` is the app-declared display time in ms. At most the newest 100 notifications are returned, newest first, with text fields truncated to 500 characters. `total` is the count before filtering.
- `skipped` lists notifications the system does not allow clearing as `{ key, package, reason: "ongoing" }`; `cleared` counts cancellations initiated. Clearing is asynchronous: re-list to verify.
- With no mirror session clearing needs no lease; while a mirror session exists, clearing requires the current lease owner, otherwise `PHONE_BUSY` / `PHONE_NO_LEASE`. Listing is never lease-gated.
- Filter/clear values are validated in both guest and host; invalid input fails with `PHONE_INVALID_ARGUMENT` without sending a request. Error codes: `PHONE_NOTIF_NO_LISTENER` (permission item 8「通知使用权」not enabled on the phone), `PHONE_NOTIF_UNSUPPORTED` (outdated companion app), `PHONE_DEVICE_OFFLINE` (phone not located/reached; not woken), `PHONE_NOTIF_NOT_FOUND` (cleared key no longer active).

### Companion settings and AI takeover

The companion app「YCode 互联」owns a JSON settings file on the phone. `await phone.getSettings()` returns all seven keys; `await phone.updateSettings(patch)` accepts a plain JSON object (not an array or null) containing any subset of the keys and returns the full merged object. The allowed keys, types, and defaults are:

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `aiTakeover.dimScreen` | boolean | `true` | Lower screen brightness during AI control |
| `aiTakeover.screenBrightnessPercent` | integer 0–100 | `0` | Target brightness percentage (0 = minimum) |
| `aiTakeover.silenceAllSounds` | boolean | `true` | Silence all sounds including alarms during AI control |
| `aiTakeover.soundVolumePercent` | integer 0–100 | `0` | Target volume percentage for all audio streams (0 = silent) |
| `screensaver.enabled` | boolean | `true` | Enable the plug-in low-brightness screensaver after idle screen timeout; `false` uses the system default screen-off |
| `screensaver.brightnessPercent` | integer 0–100 | `6` | Screensaver brightness percentage |
| `screensaver.showHint` | boolean | `true` | Show a faint grey "现在处在屏保模式" hint that moves to a random position every 5 seconds (`false` = pure black) |

Unknown keys, wrong types, non-integer or out-of-range percentages are rejected with `PHONE_INVALID_ARGUMENT` (the message includes the phone's Chinese reason) and nothing is written. Read the error and submit a corrected patch. While the AI session holds the control lease and the mirror session is alive, the phone automatically applies these effects (brightness requires the phone's "modify system settings" permission; without it brightness is skipped while silencing still applies) and restores the original brightness and stream volumes after control ends or times out. The mirrored picture and screenshots are unaffected. The screensaver only appears when the phone is plugged in, untouched for the system screen timeout, and unlocked; a tap anywhere exits it, and during the screensaver a screenshot shows a mostly black frame with the faint moving hint text unless `screensaver.showHint` is `false`. The user can edit the same settings with graphical controls in the phone app (the screensaver page includes an immediate preview button); neither the daemon nor the sandbox caches settings. Read or change settings only when the user asks for it or it is needed for the task.

### Stream parameters and keyframes

- `await phone.getStreamConfig()` returns `{ maxBitrateBps }`, the current WFD encoder bitrate ceiling in bits/s. `await phone.updateStreamConfig(patch)` accepts a plain JSON object with the single key `maxBitrateBps` (integer `1000000`–`8000000`) and returns the new `{ maxBitrateBps }`. Invalid keys, non-integers, or out-of-range values fail with `PHONE_INVALID_ARGUMENT` and change nothing.
- The default is `4000000` (4 Mbps). The ceiling caps the phone encoder's video bitrate: lowering it reduces bandwidth use and motion detail, raising it improves motion sharpness. It never changes the stream resolution or screenshot resolution — frames always stay at the phone's native display resolution.
- The bitrate is negotiated during WFD handshake, so an update reconnects the video stream: the control session stays alive, the picture pauses for about 1–2 seconds, then resumes with a fresh keyframe.
- The override is tied to your control lease: when control ends (stop, takeover, expiry) or the mirror session stops, the daemon restores the default 4 Mbps.
- `await phone.requestKeyframe()` asks the phone for an immediate IDR keyframe and resolves to `undefined`. It shares a 500 ms throttle with the daemon's internal recovery requests, so rapid calls coalesce; call it once when motion detail is needed instead of looping.
- The transport (UDP unicast first, automatic TCP fallback) is chosen internally and is not configurable. Change the bitrate only when it serves the task; do not lower it as a side effect of unrelated phone work.

### Screen snapshot, images, and OCR

`await phone.snapshot()` is the default way to read the screen. It captures the current frame, runs offline OCR and X/close-icon detection on that same frame, and returns `{ screen: { width, height }, elements: [{ text, center: { x, y } }] }` with no image. OCR lines become `{ text: line.text, center }`; detected X-shaped close icons become `{ text: "✕", center }`. Each element `center` is the rounded geometric center of its recognized box in phone display pixels, ready to pass to `movePointer(center.x, center.y)`. An icon overlapping an OCR line box by more than half its own area is merged into that text line (only the text element is kept). `elements` is sorted top-to-bottom, then left-to-right. There is no joined `text`, element width/height, `confidence`, `label`, or raw `box`; `screen` gives the display size for swipes and bounds; no text or icons returns `elements: []`. Calling `snapshot()` performs one capture, one OCR, and one icon detection on the same frame, does not deliver an image, and does not change pointer handles or the control lease; capture or recognition errors reject unchanged.

```js
const { elements, screen } = await phone.snapshot();
const target = elements.find((el) => el.text.includes("设置"));
if (target) {
  const { position } = await phone.movePointer(target.center.x, target.center.y);
  await phone.clickPointer(position);
}
const after = await phone.snapshot();
return { before: elements, after: after.elements, screen };
```

Use `phone.screenshot()` only when you need to see pictures, layout, or visuals that snapshot's text and `✕` icons cannot describe; deliver that image explicitly with `emitImage(image)` (at most 4 images per eval). Use raw `await image.ocr()` only when you need `lines[].box` (top-left corner), `confidence`, `region`/`scale`, or crop/resize; use `await image.icons()` when you need raw icon boxes (`{ icons: [{ label: "✕", box }], width, height }`). `image.ocr()` keeps the raw shape `{ text, lines: [{ text, box: { x, y, width, height }, confidence }], width, height }`; `box.x` / `box.y` is the top-left corner, not a center — do not mix it with `snapshot()`'s `center`. `ocr()` results never include geometric icons.

`image` is a `TinyImage` instance built from the decoded mirror-stream PNG frame (see `references/tiny-image.md`). Its read-only `width` / `height` / `mimeType` / `byteLength` / `bytes` describe the phone's negotiated mirror resolution; run `await image.ocr()` (including `region` / `scale` options) / `icons()` / `crop()` / `resize()` and the original stays unchanged. The image stays inside the sandbox and is never delivered to the model unless you explicitly call `emitImage(image)`:

```js
const { image } = await phone.screenshot();
const { lines } = await image.ocr();
emitImage(image); // visual inspection only; at most one final image
return lines;
```

When scanning a long list or repeated screens, loop on `snapshot()`/OCR results only: do not save every `image`, and do not call `emitImage` inside the loop. Return elements or matched coordinates; call `emitImage` at most once on a final crop if visual confirmation is truly needed.

```js
const hits = [];
for (let i = 0; i < 40; i++) {
  const { elements } = await phone.snapshot();
  const match = elements.find((el) => el.text.includes("目标"));
  if (match) {
    hits.push({ page: i, text: match.text, center: match.center });
    break;
  }
  // swipe/scroll for the next page, then snapshot again
}
return hits;
```

Snapshot centers, OCR line boxes, icon boxes, and `screen` dimensions are in mirror-stream pixels relative to the returned capture. Capture again after actions; OCR and snapshot do not change the control lease or pointer handles.

### Freshness

`fresh` tells you how the result image was obtained:

- `true`: no barrier was given, or a frame at or after the input barrier was decoded.
- `false`: waiting timed out; the latest available frame was returned.

If `fresh` is `false` closely after an input, capture again with `snapshot()`/`screenshot()` or the next action instead of assuming the effect is visible.

### Pointer handles

You cannot tap by raw coordinates. First obtain a handle with `movePointer(x, y)`; then pass that handle to `clickPointer`, `longPressPointer`, or `swipe`.

- Handles are valid for 60 seconds and are bound to one session, device, and resolution.
- A resolution change clears all handles; operations with old handles fail with `PHONE_RESOLUTION_CHANGED`.
- An unknown, expired, or cross-device handle fails with `PHONE_INVALID_HANDLE`.
- Recover by calling `movePointer` again.
- `swipe` needs two valid handles from the same device and resolution.

### Supported keys

`pressKey` accepts only: `enter`, `backspace`, `delete`, `dpad-up`, `dpad-down`, `dpad-left`, `dpad-right`, `dpad-center`.

`nav` accepts only: `home`, `back`, `recents`. `recents` maps to the daemon's `menu` navigation action.

## Control lease and lifecycle

- Control is exclusive. While another client (for example the desktop panel) holds a live lease, `new Phone(hash)` and actions fail with a busy error that names the owner. Ask the user to release control in the desktop Phone Connect panel, or wait for the lease to expire. If the busy error names the owner as a Markdown link like `[sess_…](ycode://session/open?sessionId=sess_…)`, the owner is another AI session: copy that link unchanged into your reply (not inside backticks or a code block) so the user can click it to open that session.
- A 10-second heartbeat keeps the session's lease fresh while it is open.
- Call `await phone.stop()` when finished. Instance destruction, reset, and session close also release the lease automatically. Old handles and tokens stop working after release.

## Errors

Errors carry a `.code` property. Common codes:

- `PHONE_DAEMON_UNAVAILABLE`: the local daemon is not running or its endpoint is missing.
- `PHONE_DAEMON_PROTOCOL`: the daemon replied with malformed data; report it instead of retrying.
- `PHONE_DEVICE_NOT_FOUND`: the hash is not in the current device list.
- `PHONE_DEVICE_OFFLINE`: the remembered phone is unreachable; do not retry waking it automatically.
- `PHONE_WAKE_FAILED`: the companion app rejected the wake request; ask the user to open「YCode 互联」and confirm it is enabled.
- `PHONE_INSTALL_SERVER_FAILED`: `Phone.installServer()` could not start (missing APK or local server failure).
- `PHONE_BUSY`: another client owns the control lease.
- `PHONE_STREAM_NOT_READY`: resolution was not ready within 5 seconds.
- `PHONE_INVALID_HANDLE`, `PHONE_RESOLUTION_CHANGED`: re-run `movePointer`.
- `PHONE_INVALID_ARGUMENT`: invalid coordinates, text, package, unsupported key/nav name, notification filters/options, or a malformed/rejected settings patch or stream-config patch (the message carries the phone's reason for settings).
- `PHONE_COMMAND_FAILED`: the phone or daemon rejected the command (for example uninstalled package or missing launch entry for `startApp`, outdated companion app); surface the message instead of retrying blindly.
- `PHONE_HOST_DISPOSED`: the sandbox instance was reset or replaced by a newer `Phone` instance; start over with a fresh `new Phone(hash)`.
- `PHONE_MIRROR_DROPPED`: the mirroring session dropped and the control lease died with it; re-acquire with `new Phone(hash)` and continue without asking.
- `PHONE_NO_LEASE`: control was released, expired, or was taken over (release the lease again before continuing; see the guidance above), or clearing notifications without a lease while a mirror session is active.
- `PHONE_NOTIF_NO_LISTENER`, `PHONE_NOTIF_UNSUPPORTED`, `PHONE_NOTIF_NOT_FOUND`: notification permission off on the phone, outdated companion app, or key no longer present.

## Operating rules

- Inspect the screen before acting: default to `await phone.snapshot()` for screen text elements (`text`) and X-shaped close buttons (`text: "✕"`) with `center` coordinates; tap with `movePointer(center.x, center.y)`. Use `screenshot()` + `emitImage(image)` only when pictures, layout, or other visuals are needed, and never once per step or inside an OCR loop. Use raw `image.ocr()` only when you need `box`, `confidence`, `region`/`scale`, or crop/resize; use `image.icons()` only when you need raw icon boxes. Action results already carry a `TinyImage` locally. Re-capture with `snapshot()` after actions instead of assuming they worked.
- Coordinates are phone pixels; use `element.center` from `snapshot()` (not raw OCR `box.x`/`box.y`, which are top-left corners), and use `screen.width` / `screen.height` from `snapshot()` or the image dimensions for swipes and normalized positions.
- Never use CDP, DevTools, or UI automation to drive Y Code itself while working with the phone; phone traffic goes only through this API.
