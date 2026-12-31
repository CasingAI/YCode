---
name: sandbox
title: Sandbox (session QuickJS)
description: Use in Ask or Plan for JavaScript computation and session-local investigation. In those modes Bash only allows a small command allowlist (a refusal does not mean the command had side effects). JSVM stays available. Workspace files go through controlled fs APIs (read-only in Ask/Plan, writable in Agent), including a supported `*Sync` subset. Talk to servers with global fetch (never asks). Not for shell or child processes. Load this skill before non-trivial JSVM use.
---

# Sandbox (session QuickJS)

This file is the Index. Load it, then Read only the chapters you need. Paths below are relative to this skill's base directory (also expanded from `${ZCODE_SKILL_DIR}`).

If this skill is listed, treat it as required reading before non-trivial Sandbox work.

## When to use

- **Ask / Plan:** prefer `JSVM` over Bash for computation and JS investigation. JSVM is allowed in these modes even though it is not a workspace read-only tool. `fs.promises` reads and supported `*Sync` reads are allowed; writes throw a mode error. `fetch` is allowed (including POST). Bash only allows a small command allowlist — being refused does not mean the command had side effects or was written wrong; it is often simply not on the list.
- **Agent:** use whichever tool fits. Bash can do more on disk. JSVM is the isolated JS world (live instance + LocalStorage + `fs` async/callback/sync + `fetch`).
- **Bare:** JSVM is refused. Do not load this skill to work around that.

## What exists today

JavaScript itself, `console`, timers, LocalStorage (5MB, survives restart), `return` to hand a value back, Node-shaped `fs` / `path` on the live instance (`require` / `import` / `import()` / globals for the same id set), read-only SQLite queries (`require("node:sqlite")` → `{ query, tables }`, all async, Ask/Plan/Agent can query), a frozen read-only `process` (`platform`, `arch`, `cwd()`), global `fetch`, and `TinyImage` for in-memory image crop / resize / offline OCR / X-icon detection.

`fs.promises` implements whole-file read/write, append, readdir, stat/lstat, access, mkdir, unlink/rmdir/rm, rename, realpath, and single-file copy. The matching root `fs.*` methods also accept Node-style callbacks. The same 15 operations are available synchronously as `readFileSync`, `writeFileSync`, `appendFileSync`, `readdirSync`, `statSync`, `lstatSync`, `accessSync`, `mkdirSync`, `unlinkSync`, `rmdirSync`, `rmSync`, `renameSync`, `copyFileSync`, `realpathSync`, plus `existsSync`. All three forms share one permission check, path resolution, mode gate, and FileSystemPort. `path` also exposes `sep`, `delimiter`, and `isAbsolute` alongside `join` / `dirname` / `basename` / `extname`. Ask/Plan refuse writes in every form. `fetch` talks to servers in every JSVM-capable mode and never asks. There is no `Buffer` (unencoded `readFile` and `fetch` bodies use `Uint8Array` / `ArrayBuffer`), no general Node module loader, and no child-process or shell API.

Inside an eval, `await TinyImage.fromBytes(bytes)` wraps PNG/JPEG/WebP bytes (no URL or file loading) into an immutable image with crop, resize, OCR, and X/close-icon detection; see `references/tiny-image.md`. `TinyImage` objects and phone action images stay inside the sandbox and are not sent to the model automatically; `emitImage(image)` explicitly sends a `TinyImage` or raw image bytes (see `references/images.md`), so OCR loops should return text only. When the `phone-connect` plugin is enabled, `devices()` and `new Phone(hash)` control a discovered Xiaomi/HyperOS phone through the desktop phone-connect daemon; `phone.snapshot()` is the default screen-reading call (returns `{ screen, elements }` with `center` coordinates for both OCR text and `✕` X-shaped close icons, no image), while action results return local `TinyImage` images (see `references/phone.md`).

One public page that should become readable text and an answered prompt still goes through WebFetch. Pagination, JSON, and keeping the response in the live world go through sandbox `fetch`.

Do not invent methods that are not in this handbook. Unimplemented `fs` names still exist so a call fails with a clear code.

## Call shape

Tool name: `JSVM` (the skill and history also refer to it as Sandbox).

- Required: one-sentence `description` in the user's language (the chat card shows only this when folded).
- Required: inline JavaScript `code`; `filePath` is not a supported tool parameter.
- Optional: `timeout` (default 120s, max 600s), `runInBackground`, `reset` (destroy the live instance first; LocalStorage remains).

Cross-call values must sit on globals of the live instance. The first result after a new instance includes a reminder that heap is gone and LocalStorage remains.

## Chapters

Read only what you need:

- `references/runtime.md` — live instance, `return` / console window, LocalStorage, reset
- `references/background.md` — background IDs, TaskOutput, stop (never kills JS)
- `references/fs.md` — supported Promise, callback, and sync FS methods, mode gate, refused unimplemented names
- `references/process.md` — frozen read-only `process` (`platform`, `arch`, `cwd()`), `path` platform members, what is deliberately absent
- `references/sqlite.md` — read-only `require("node:sqlite")` queries, limits, value shapes
- `references/fetch.md` — global `fetch`, headers/request/response/abort, egress hard blocks, vs WebFetch
- `references/tiny-image.md` — `TinyImage.fromBytes`: properties, crop / resize / offline OCR, coordinates, limits, errors
- `references/images.md` — `emitImage(image)`: accepted inputs (including `TinyImage`), limits, delivery with results and TaskOutput
- `references/phone.md` — `devices()` / `new Phone(hash)`: screen, pointer handles, actions, lease and errors
