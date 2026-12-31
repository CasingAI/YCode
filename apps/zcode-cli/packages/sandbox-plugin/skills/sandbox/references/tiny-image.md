# Sandbox images (`TinyImage`)

`TinyImage` is the image value object inside a `JSVM` live instance. It holds compressed image bytes plus metadata and exposes async crop, resize, offline OCR, and offline X/close-icon detection. It is not a browser `Image`: it never loads from a URL, file path, or network. All bytes must already be present when you construct it, so there is no loading state. Pixels never enter the guest heap; decoding, cropping, scaling, encoding, OCR, and icon detection run in a separate host worker.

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

## Crop, resize, OCR, and icons

All operations return a Promise, leave the original image unchanged, and return new values.

```js
const part = await image.crop({ x: 0, y: 0, width: 400, height: 200 });
const scaled = await image.resize({ width: 720 });
const byHeight = await image.resize({ height: 480 });
const half = await image.resize({ scale: 0.5 });

const { text, lines, width, height } = await image.ocr();
const { icons } = await image.icons();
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
- `icons()`: offline detection of X/✕/× close-style icons (two crossed diagonals), both dark-on-light and light-on-dark, any size or stroke width proportional to the image. It ignores `+`, check marks, squares, single diagonals, chevrons, and dots, and does not detect composite icons surrounded by a ring or frame.
  - Results: `{ icons: [{ label, box: { x, y, width, height } }], width, height }`; `label` is currently always `"✕"`, `box` is an integer pixel rectangle relative to the current image clamped into range; `width` / `height` are the current image's dimensions. Icons are sorted top-to-bottom, then left-to-right, with no duplicates; `icons` is `[]` when none are found.
  - Limit: at most 200 icons; exceeding throws `TINY_IMAGE_TOO_LARGE` instead of truncating.
  - `icons()` is separate from `ocr()`: `ocr()` returns the same text result as before and never includes icons. Call both when you need text and icons, or use `phone.snapshot()` which merges them.
- No pixel readback, drawing, filters, rotation, color sampling, or URL/file loading exists.
- JPEG and WebP crop/resize re-encode at quality 90; PNG is lossless.

## Images and OCR loops

`TinyImage` construction, `crop`, `resize`, `ocr`, `icons`, and phone action results stay inside the sandbox. They are **never sent to the model automatically**: only an explicit `emitImage(image)` call delivers pictures, up to 4 per eval. Do not call `emitImage` inside an OCR/search loop. On phones, use `phone.snapshot()` by default for UI elements; it runs OCR and icon detection on one capture and returns `{ screen: { width, height }, elements: [{ text, center: { x, y } }] }` with no image. Text lines appear as `{ text: "...", center }` and X-shaped close icons appear as `{ text: "✕", center }`; an icon overlapping an OCR line box by more than half its area is absorbed into the text line; elements are sorted top-to-bottom, then left-to-right. For a long list, process each snapshot (or screenshot) for recognition, keep only the recognized elements or matches you need, let each image go out of scope, and return a text summary or hit coordinates:

```js
const hits = [];
for (let i = 0; i < 40; i++) {
  const { elements } = await phone.snapshot();
  const match = elements.find((el) => el.text.includes("目标文字"));
  if (match) {
    hits.push({ page: i, text: match.text, center: match.center });
    break;
  }
  // move/scroll for the next page, then snapshot again
}
return hits; // no image blocks delivered
```

If you actually need the model to see one final screen or region for visual confirmation, call `emitImage` once outside the loop on that single final image (or a crop of it). Never emit one image per scroll, step, or action.

## Use with phone screenshots

On phones, prefer `await phone.snapshot()` for text and icon coordinates; use `screenshot()` when you need a `TinyImage` for visual inspection, raw `image.ocr()` (`box`/`confidence`/`region`/`scale`), `image.icons()` (raw icon `box` values), or crop/resize. Phone action results return a `TinyImage` directly in `image`:

```js
const list = await devices();
const phone = await new Phone(list[0].hash);
const { elements, screen } = await phone.snapshot();

const shot = await phone.screenshot();
const { text, lines, width, height } = await shot.image.ocr();
const { icons } = await shot.image.icons();
const title = await shot.image.crop({ x: 0, y: 0, width: shot.image.width, height: 240 });
const small = await shot.image.resize({ width: 540 });
return { elements, screen, text, lines, width, height };
```

- `snapshot()` elements use `center` (rounded box center, ready for `movePointer`); raw `image.ocr()` lines and `image.icons()` icons use `box.x` / `box.y` (top-left corner). Do not mix them.
- Phone `image.width` / `image.height`, snapshot `screen`, and all OCR boxes/centers are in phone display pixels.
- `emitImage(image)` accepts a `TinyImage` directly and uses its current format and bytes without re-encoding; `emitImage(image.bytes)` also works.
- `crop` / `resize` / `ocr` / `icons` are independent of pointer handles and control leases, but the phone image/snapshot is a capture: capture again after actions.

## Errors and limits

All errors have a `.code` property and can be caught with `try/catch` or `.catch()`.

| `code` | Meaning |
| --- | --- |
| `TINY_IMAGE_INVALID_ARGUMENT` | Bad option shape, type, range, or out-of-bounds rectangle; thrown as `TypeError` or `RangeError` with this code |
| `TINY_IMAGE_INVALID_DATA` | Empty, truncated, corrupted, or undecodable bytes |
| `TINY_IMAGE_UNSUPPORTED_FORMAT` | Bytes are not PNG, JPEG, or WebP |
| `TINY_IMAGE_TOO_LARGE` | Input/output bytes, dimensions, pixels, OCR lines, OCR text, or icon count exceed limits |
| `TINY_IMAGE_PROCESSING_FAILED` | Decode, crop, resize, encode, or icon detection failed |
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
const { elements } = await phone.snapshot();
return elements; // text and ✕ icon elements only: no image delivered
```

```js
const shot = await phone.screenshot();
const topBar = await shot.image.crop({ x: 0, y: 0, width: shot.image.width, height: 300 });
const { text } = await topBar.ocr();
return text; // raw OCR with crop: no image delivered
```

```js
const shot = await phone.screenshot();
const topBar = await shot.image.crop({ x: 0, y: 0, width: shot.image.width, height: 300 });
emitImage(topBar); // explicit visual confirmation: at most one final image
return "top bar captured";
```

Do not invent methods or properties not listed here.
