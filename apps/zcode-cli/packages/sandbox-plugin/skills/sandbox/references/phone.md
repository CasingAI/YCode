# Sandbox phone control (`devices` / `Phone`)

The `JSVM` live instance can list discovered Xiaomi/HyperOS phones and control one through the desktop `mcl mirror-serve` daemon. The daemon starts automatically: when it is not running, the host launches the bundled binary and retries, so a `devices()` call normally just works without opening the desktop Phone Connect panel first. `JSVM` never talks to the phone directly.

## Discover and acquire control

```js
const list = await devices(); // [{ hash, name }]
const phone = await new Phone(list[0].hash);
```

- `devices()` resolves to `Array<{ hash: string; name: string }>`. `hash` is a 16-character lowercase hex device identifier; there is no `did`.
- `await new Phone(hash)` validates the hash against the current `devices()` list and acquires control. It rejects when the device is unknown or when another client owns the control lease.
- The session uses one fixed client identifier (`sandbox-<sessionId>`). A second `new Phone(hash)` in the same session releases the first lease and invalidates its pointer handles.
- If `devices()` fails with `PHONE_DAEMON_UNAVAILABLE` even after the automatic retry, the bundled binary is missing or failed to start; ask the user to open the desktop Phone Connect panel.
- If `devices()` succeeds but the list is empty, the daemon is up but has not discovered the phone yet: wait a few seconds and retry, then ask the user to check the phone preconditions (same Xiaomi account, 互联/跨屏协作 enabled, same network, companion app「YCode 唤醒」installed with every permission enabled — after installation it wakes the phone automatically without ADB; while charging it shows a screensaver that a single tap dismisses without unlocking; during screen mirroring, if the system briefly turns the screen off after a remote tap, the companion app re-lights it without bringing the screensaver back) or to log in via the desktop panel.
- If control is lost mid-task (`PHONE_NO_LEASE`), do not re-acquire automatically: the user may have taken control back (for example by closing the phone side-pane tab). Explain and ask before continuing.

## Instance methods

All methods return a Promise. Results of actions have `{ image, fresh }`.

| Call | Result | Purpose |
| --- | --- | --- |
| `movePointer(x, y)` | `{ image, position }` | Move the pointer to phone pixel coordinates; returns an opaque 32-hex pointer handle |
| `clickPointer(position)` | `{ image, fresh }` | Tap at the handle's coordinates |
| `longPressPointer(position, ms?)` | `{ image, fresh }` | Long-press; `ms` is an optional non-negative integer |
| `swipe(fromPosition, toPosition, ms?)` | `{ image, fresh }` | Swipe between two handles on the same device and resolution |
| `typeText(text)` | `{ image, fresh }` | Inject non-empty text |
| `pressKey(key)` | `{ image, fresh }` | Inject a supported key |
| `nav(which)` | `{ image, fresh }` | Navigate with `home`, `back`, or `recents` |
| `startApp(pkg)` | `{ image, fresh }` | Launch a non-empty package name |
| `recentApps()` | `Array<{ name, package }>` | List recent apps |
| `screenshot()` | `{ image, fresh }` | Capture the current frame without waiting for an input barrier |
| `stop()` | `Promise<void>` | Release control; idempotent, and does not stop the mirror stream |

### Images

`image` is a `TinyImage` instance built from the raw PNG frame (see `references/tiny-image.md`). Its read-only `width` / `height` / `mimeType` / `byteLength` / `bytes` describe the phone's native display resolution; pass it directly to `emitImage(image)` or run `await image.ocr()` / `crop()` / `resize()` and the original stays unchanged:

```js
const { image, position } = await phone.movePointer(540, 1200);
emitImage(image);
const clicked = await phone.clickPointer(position);
emitImage(clicked.image);

const shot = await phone.screenshot();
const { text, lines } = await shot.image.ocr();
const top = await shot.image.crop({ x: 0, y: 0, width: shot.image.width, height: 300 });
emitImage(top);
```

OCR line boxes are in phone display pixels relative to the original capture (not preview-stream resolution). Capture again after actions; OCR does not change the control lease or pointer handles.

### Freshness

`fresh` tells you how the result image was obtained:

- `true`: a frame at or after the input barrier was decoded.
- `false`: waiting timed out; the latest available frame was returned.
- `"degraded"`: no PTS barrier was available; the daemon requested a fresh IDR and returned that frame.

If `fresh` is `false` closely after an input, capture again with `screenshot()` or the next action instead of assuming the effect is visible.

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

- Control is exclusive. While another client (for example the desktop panel) holds a live lease, `new Phone(hash)` and actions fail with a busy error that names the owner. Ask the user to release control in the desktop Phone Connect panel, or wait for the lease to expire.
- A 10-second heartbeat keeps the session's lease fresh while it is open.
- Call `await phone.stop()` when finished. Instance destruction, reset, and session close also release the lease automatically. Old handles and tokens stop working after release.

## Errors

Errors carry a `.code` property. Common codes:

- `PHONE_DAEMON_UNAVAILABLE`: the local daemon is not running or its endpoint is missing.
- `PHONE_DEVICE_NOT_FOUND`: the hash is not in the current device list.
- `PHONE_BUSY`: another client owns the control lease.
- `PHONE_STREAM_NOT_READY`: resolution was not ready within 5 seconds.
- `PHONE_INVALID_HANDLE`, `PHONE_RESOLUTION_CHANGED`: re-run `movePointer`.
- `PHONE_INVALID_ARGUMENT`: invalid coordinates, text, package, or an unsupported key/nav name.
- `PHONE_NO_LEASE`: the Phone instance's control was released.

## Operating rules

- Inspect the screen before acting: call `screenshot()` or `movePointer()` first and `emitImage` the returned image; use `await image.ocr()` when you need text from the screen. Re-capture after actions instead of assuming they worked.
- Coordinates are phone pixels; use the returned image `width` / `height` or `screenshot()` dimensions to map normalized positions.
- Never use CDP, DevTools, or UI automation to drive Y Code itself while working with the phone; phone traffic goes only through this API.
