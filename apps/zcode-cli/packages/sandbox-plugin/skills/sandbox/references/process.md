# Read-only process and path platform info

The live instance exposes a frozen global `process` with exactly three members. It is a host-provided constant surface, not a Node runtime: the sandbox engine is QuickJS.

## Members

- `process.platform` — Node-style string (`win32`, `darwin`, `linux`). It describes the machine running the CLI, which is where sandbox `fs` operations actually execute; for a remote workspace this is the remote machine, not the machine showing the UI.
- `process.arch` — Node-style string (`x64`, `arm64`). Same machine as above.
- `process.cwd()` — the session working directory. The main thread reads it fresh before each `JSVM` call and hands it to the worker with the eval message; relative paths in sandbox `fs` resolve against this same value.

`path` also exposes `sep`, `delimiter` (constants), and `isAbsolute(p)` alongside `join` / `dirname` / `basename` / `extname`. Their values match `node:path` on the runtime machine.

## Refresh timing for `cwd()`

- The value is refreshed at the start of each `JSVM` call (model, background, and console user eval all go through the same path). Multiple calls inside one eval return the same value.
- A timer or unsettled promise that fires between two evals reads the `cwd` from the previous eval. Do not cache `cwd()` for logic that must be exact across calls — read it again in the same eval where you use it.
- If the session has no filesystem host, `process.cwd()` throws a catchable Error with code `SANDBOX_CWD_UNAVAILABLE`. The instance stays usable for pure computation.

## What is deliberately absent

`process` is frozen. Everything else on it is `undefined` — including:

- `process.env` (credentials live there), `process.pid`, `process.argv`, `process.execPath`, `process.title` — host process details with no use for computation.
- `process.version` / `process.versions` — this is not Node. `process.versions?.node` being `undefined` is the correct Node-detection result; do not treat the presence of `process` as evidence of Node.
- `process.exit` / `kill` / `on` / `nextTick` / `memoryUsage` — behavior and lifecycle methods, which do not fit the "never interrupt JS" runtime rules.

`require("node:process")` and `require("os")` (including `homedir()`) are not registered and fail with `SANDBOX_NO_MODULE`, like every other unregistered module id.
