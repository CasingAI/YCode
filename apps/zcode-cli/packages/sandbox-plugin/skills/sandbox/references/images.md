# Sandbox images (`emitImage`)

Inside a `JSVM` eval, call `emitImage(image)` to hand pictures to the model. Images are delivered as image content blocks before the text result and do not count toward the 30_000-byte text budget. Chat tool cards and history do not show thumbnails.

Images are opt-in: creating or operating on a `TinyImage`, returning it from the eval, or receiving `image` in phone action results does not automatically deliver it. Only explicit `emitImage` calls deliver pictures (at most 4 per eval). For OCR loops and long-list searches, return only text/coordinates and do not call `emitImage` inside the loop; emit at most one final confirmation image when needed. Extra calls beyond 4 do not throw and do not stop the script: the first 4 are delivered and the rest are counted in the dropped notice.

`emitImage` belongs to the current eval. Call it while that eval is running; do not save it on globals for later `JSVM` calls. It returns `undefined`, so no `await` is needed.

## Accepted inputs

```js
const image = await TinyImage.fromBytes(pngBytes);
emitImage(image); // TinyImage, uses its current bytes and mimeType without re-encoding
emitImage(bytes); // Uint8Array, default image/png
emitImage({ bytes, mimeType: "image/png" });
emitImage({ base64, mimeType: "image/jpeg" });
emitImage("data:image/png;base64,...");
```

- Allowed `mimeType`: `image/png`, `image/jpeg`, `image/webp`. The default is `image/png`.
- Accepted shapes: a `TinyImage` instance (see `references/tiny-image.md`); `Uint8Array`; `{ bytes: Uint8Array, mimeType? }`; `{ base64: string, mimeType? }`; a `data:image/<type>;base64,...` string.
- A `TinyImage` keeps its detected format (PNG, JPEG, or WebP) and current compressed bytes; `emitImage` does not re-encode it.
- No file paths, URLs, or other image sources.
- Changing the mime in a data URL selects that type; it must still be one of the three allowed types.

## Limits and validation

- Bad shape or mime type: throws `TypeError` synchronously.
- One image whose original input exceeds 8 MB: throws `Error`.
- At most 4 images are delivered per eval; calls after the 4th are ignored without throwing, and the result reports how many were not delivered.
- Catch validation errors inside the eval if you want the rest of the script to continue.
- To crop, resize, or OCR an image before emitting it, use `TinyImage` (see `references/tiny-image.md`).

The host normalizes accepted images (decode, resize, encode) before delivery. If one image fails normalization, only that image is dropped: the eval still succeeds, `imagesDropped` counts it, and a console error line explains it. Images from a failed eval, a reset, or a destroyed instance are discarded.

## Where images appear

- Foreground eval: the image blocks appear in the tool result for that call, before the text projection of `return` / `<console>`.
- Background eval: the initial `backgrounded` result carries no images; read them from `TaskOutput` after the eval settles.
- Images are ordered by `emitImage` call order.

```js
const bytes = fs.readFileSync("chart.png");
emitImage(bytes);
return "chart ready";
```
