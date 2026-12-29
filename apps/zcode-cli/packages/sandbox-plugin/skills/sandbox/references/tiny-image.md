# Sandbox images (`TinyImage`)

`TinyImage` is the image value object inside a `JSVM` live instance. It holds compressed image bytes plus metadata and exposes async crop, resize, and offline OCR. It is not a browser `Image`: it never loads from a URL, file path, or network. All bytes must already be present when you construct it, so there is no loading state. Pixels never enter the guest heap; decoding, cropping, scaling, encoding, and OCR run in a separate host worker.

## Construct and inspect

```js
const image = await TinyImage.fromBytes(bytes);
image.width;       // integer pixels, 1..8192
image.height;      // integer pixels, 1..8192
image.mimeType;    // "image/png" | "image/jpeg" | "image/webp"
image.byteLength;  // compressed byte length
image.bytes;       // fresh Uint8Array copy; modifying it does not change image
```

- `TinyImage.fromBytes(input)` accepts a `Uint8Array`, `ArrayBuffer`, or any `ArrayBufferView`. It copies the bytes; later changes to the source do not affect the instance.
- The format is detected from the file header; only PNG, JPEG, and WebP are supported.
- Instances are immutable and frozen. `bytes` returns a new copy on every read.
- `new TinyImage()` is not supported; always use `await TinyImage.fromBytes(bytes)`.
- `TinyImage` is a per-session global and is not kept across `reset` or a new live instance.
- Limits: compressed bytes <= 8 MiB; width and height each 1..8192; `width * height <= 16_000_000`.

## Crop, resize, and OCR

All operations return a Promise, leave the original image unchanged, and return new values.

```js
const part = await image.crop({ x: 0, y: 0, width: 400, height: 200 });
const scaled = await image.resize({ width: 720 });
const byHeight = await image.resize({ height: 480 });
const half = await image.resize({ scale: 0.5 });

const { text, lines, width, height } = await image.ocr();
```

- `crop({ x, y, width, height })`: pixel coordinates relative to the current image. `x` and `y` are non-negative integers; `width` and `height` are positive integers; the rectangle must stay inside the image. Output keeps the original format.
- `resize({ width } | { height } | { scale })`: provide exactly one of `width` (positive integer), `height` (positive integer), or `scale` (positive finite number). The other dimension is scaled proportionally, rounded to the nearest integer and at least 1. Output dimensions must satisfy the global limits; output keeps the original format.
- `ocr(options?)`: offline OCR with Chinese and English. Options:
  - `region?: { x, y, width, height }` limits recognition to a rectangle relative to the current image (same rules as `crop`).
  - `scale?: number` scales the selected region before recognition, `0 < scale <= 4`, default `1`; useful for small text.
- OCR results:
  - `width` / `height` are always the current image's dimensions, not the region or scaled dimensions.
  - `lines` is an array of `{ text, box: { x, y, width, height }, confidence }`.
  - `box` is an axis-aligned integer pixel rectangle relative to the current image, clamped into range.
  - `confidence` is between `0` and `1`.
  - Lines are sorted top-to-bottom, then left-to-right for lines at the same height.
  - `text` joins all line texts with `\n`; it is `""` and `lines` is `[]` when nothing is recognized.
  - Limits: at most 2000 lines and 200,000 UTF-16 code units of text; exceeding a limit throws instead of truncating.
- OCR runs locally with bundled models. It never calls a cloud service, model API, or OS text recognition.
- No pixel readback, drawing, filters, rotation, color sampling, or URL/file loading exists.
- JPEG and WebP crop/resize re-encode at quality 90; PNG is lossless.

## Use with phone screenshots

Phone action results return a `TinyImage` directly in `image`:

```js
const list = await devices();
const phone = await new Phone(list[0].hash);
const shot = await phone.screenshot();
emitImage(shot.image);

const { text, lines, width, height } = await shot.image.ocr();
const title = await shot.image.crop({ x: 0, y: 0, width: shot.image.width, height: 240 });
const small = await shot.image.resize({ width: 540 });
return { text, lines, width, height };
```

- Phone `image.width` / `image.height` and all OCR boxes are in phone display pixels.
- `emitImage(image)` accepts a `TinyImage` directly and uses its current format and bytes without re-encoding; `emitImage(image.bytes)` also works.
- `crop` / `resize` / `ocr` are independent of pointer handles and control leases, but the phone image is a snapshot: capture again after actions.

## Errors and limits

All errors have a `.code` property and can be caught with `try/catch` or `.catch()`.

| `code` | Meaning |
| --- | --- |
| `TINY_IMAGE_INVALID_ARGUMENT` | Bad option shape, type, range, or out-of-bounds rectangle; thrown as `TypeError` or `RangeError` with this code |
| `TINY_IMAGE_INVALID_DATA` | Empty, truncated, corrupted, or undecodable bytes |
| `TINY_IMAGE_UNSUPPORTED_FORMAT` | Bytes are not PNG, JPEG, or WebP |
| `TINY_IMAGE_TOO_LARGE` | Input/output bytes, dimensions, pixels, OCR lines, or OCR text exceed limits |
| `TINY_IMAGE_PROCESSING_FAILED` | Decode, crop, resize, or encode failed |
| `TINY_IMAGE_OCR_FAILED` | OCR runtime or model failure |
| `TINY_IMAGE_NO_HOST` | Current runtime has no image processing host configured |

Invalid argument errors may reject from the returned Promise even when the method was called normally, so `await` or `.catch()` is always required. OCR may take noticeably longer than crop/resize, especially on the first call while models load; be mindful of the eval timeout or run long scripts in the background.

## Common patterns

```js
try {
  const image = await TinyImage.fromBytes(fs.readFileSync("scan.png"));
  const { text } = await image.ocr({ region: { x: 0, y: 0, width: image.width, height: 300 } });
  return text;
} catch (error) {
  return { code: error.code, message: error.message };
}
```

```js
const shot = await phone.screenshot();
const topBar = await shot.image.crop({ x: 0, y: 0, width: shot.image.width, height: 300 });
emitImage(topBar);
const { text } = await topBar.ocr();
return text;
```

Do not invent methods or properties not listed here.
