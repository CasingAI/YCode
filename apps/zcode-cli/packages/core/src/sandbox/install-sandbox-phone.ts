// 往 Worker 内活实例安装手机控制 guest API：devices() 与 Phone。
// guest 负责入参形态/键名白名单、JSON 往返与 PNG base64→字节解码；
// 租约、句柄、动作编排与 daemon 通信全在主线程 phone host。

import type { QuickJS } from "quickjs-wasi";
import { hostAsyncFunction } from "./fs-host-bridge.js";
import { SandboxHostError } from "./host-args.js";
import type { SandboxHostCaller } from "./worker-protocol.js";

export function installSandboxPhone(vm: QuickJS, host: SandboxHostCaller): void {
  using devicesFn = hostAsyncFunction(vm, "__sandboxPhoneDevices", async () => {
    const result = await host.call("phone.devices", []);
    return vm.newString(JSON.stringify(result));
  });
  vm.setProp(vm.global, "__sandboxPhoneDevices", devicesFn);

  using openFn = hostAsyncFunction(vm, "__sandboxPhoneOpen", async (args) => {
    const hash = args[0];
    if (!hash || hash.kind !== "string") {
      throw new SandboxHostError("EINVAL", "Phone requires a device hash from devices()");
    }
    const result = await host.call("phone.open", [hash]);
    return vm.newString(JSON.stringify(result));
  });
  vm.setProp(vm.global, "__sandboxPhoneOpen", openFn);

  using actionFn = hostAsyncFunction(vm, "__sandboxPhoneAction", async (args) => {
    const token = args[0];
    const method = args[1];
    const argsJson = args[2];
    if (!token || token.kind !== "string") {
      throw new SandboxHostError("EINVAL", "Phone control token is required");
    }
    if (!method || method.kind !== "string") {
      throw new SandboxHostError("EINVAL", "Phone action name is required");
    }
    let parsed: unknown = [];
    if (argsJson?.kind === "string") {
      try {
        parsed = JSON.parse(argsJson.value);
      } catch {
        throw new SandboxHostError("EINVAL", "Phone action arguments are not valid JSON");
      }
    }
    if (!Array.isArray(parsed)) {
      throw new SandboxHostError("EINVAL", "Phone action arguments must be an array");
    }
    const result = await host.call("phone.action", [
      token,
      method,
      { kind: "array", value: parsed },
    ]);
    return vm.newString(JSON.stringify(result));
  });
  vm.setProp(vm.global, "__sandboxPhoneAction", actionFn);

  using stopFn = hostAsyncFunction(vm, "__sandboxPhoneStop", async (args) => {
    const token = args[0];
    if (!token || token.kind !== "string") {
      throw new SandboxHostError("EINVAL", "Phone control token is required");
    }
    await host.call("phone.stop", [token]);
    return vm.undefined;
  });
  vm.setProp(vm.global, "__sandboxPhoneStop", stopFn);

  using listNotificationsFn = hostAsyncFunction(
    vm,
    "__sandboxPhoneListNotifications",
    async (args) => {
      const payload = args[0];
      if (!payload || payload.kind !== "string") {
        throw new SandboxHostError(
          "PHONE_INVALID_ARGUMENT",
          "通知筛选条件必须序列化为 JSON 字符串",
        );
      }
      const result = await host.call("phone.listNotifications", [payload]);
      return vm.newString(JSON.stringify(result));
    },
  );
  vm.setProp(vm.global, "__sandboxPhoneListNotifications", listNotificationsFn);

  using clearNotificationsFn = hostAsyncFunction(
    vm,
    "__sandboxPhoneClearNotifications",
    async (args) => {
      const payload = args[0];
      if (!payload || payload.kind !== "string") {
        throw new SandboxHostError(
          "PHONE_INVALID_ARGUMENT",
          "通知清除选项必须序列化为 JSON 字符串",
        );
      }
      const result = await host.call("phone.clearNotifications", [payload]);
      return vm.newString(JSON.stringify(result));
    },
  );
  vm.setProp(vm.global, "__sandboxPhoneClearNotifications", clearNotificationsFn);

  using installServerFn = hostAsyncFunction(vm, "__sandboxPhoneInstallServer", async () => {
    const result = await host.call("phone.installServer", []);
    return vm.newString(JSON.stringify(result));
  });
  vm.setProp(vm.global, "__sandboxPhoneInstallServer", installServerFn);

  vm.evalCode(PHONE_GUEST_BOOTSTRAP).dispose();
}

// guest 侧：devices()、Phone（构造器返回 thenable，成功 await 后删除 then）
// 以及 PNG base64 解码；动作返回的 image 是 TinyImage 实例，可直接 emitImage 或 OCR。
const PHONE_GUEST_BOOTSTRAP = `
(function () {
  var B64_LOOKUP = new Int16Array(128);
  for (var i = 0; i < 128; i++) B64_LOOKUP[i] = -1;
  var alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (var j = 0; j < alphabet.length; j++) B64_LOOKUP[alphabet.charCodeAt(j)] = j;
  function b64Code(code) {
    var value = code < 128 ? B64_LOOKUP[code] : -1;
    if (value < 0) throw new Error("phone image contains invalid base64 data");
    return value;
  }
  function decodeBase64(text) {
    var input = String(text);
    if (input.length % 4 !== 0) throw new Error("phone image base64 length is invalid");
    var padding = input.slice(-2) === "==" ? 2 : input.slice(-1) === "=" ? 1 : 0;
    var outLength = (input.length / 4) * 3 - padding;
    var out = new Uint8Array(outLength);
    var pos = 0;
    for (var offset = 0; offset < input.length; offset += 4) {
      var c0 = b64Code(input.charCodeAt(offset));
      var c1 = b64Code(input.charCodeAt(offset + 1));
      var at2 = input.charCodeAt(offset + 2);
      var at3 = input.charCodeAt(offset + 3);
      var c2 = at2 === 61 ? 0 : b64Code(at2);
      var c3 = at3 === 61 ? 0 : b64Code(at3);
      var triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
      if (pos < outLength) out[pos++] = (triple >> 16) & 255;
      if (pos < outLength) out[pos++] = (triple >> 8) & 255;
      if (pos < outLength) out[pos++] = triple & 255;
    }
    return out;
  }
  function makeImage(raw) {
    if (!raw || typeof raw !== "object" || typeof raw.png_b64 !== "string") {
      return Promise.reject(new Error("phone host returned no image"));
    }
    return TinyImage.fromBytes(decodeBase64(raw.png_b64));
  }
  function makeImageResult(raw) {
    return makeImage(raw && raw.image).then(function (image) {
      return {
        image: image,
        fresh: raw ? raw.fresh : false,
      };
    });
  }
  function requireSettingsPatch(value) {
    var prototype = value !== null && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      (prototype !== Object.prototype && prototype !== null)
    ) {
      var error = new TypeError("settings patch must be a non-null, non-array JSON object");
      error.code = "PHONE_INVALID_ARGUMENT";
      throw error;
    }
    return value;
  }
  function readSettingsReply(raw) {
    var malformed = function () {
      var error = new Error("phone host returned malformed settings");
      error.code = "PHONE_COMMAND_FAILED";
      return error;
    };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw malformed();
    var settings = raw.settings;
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw malformed();
    var boolKeys = [
      "aiTakeover.dimScreen",
      "aiTakeover.silenceAllSounds",
      "screensaver.enabled",
      "screensaver.showHint",
    ];
    var percentKeys = [
      "aiTakeover.screenBrightnessPercent",
      "aiTakeover.soundVolumePercent",
      "screensaver.brightnessPercent",
    ];
    var keys = Object.keys(settings);
    if (keys.length !== 7) throw malformed();
    for (var i = 0; i < boolKeys.length; i++) {
      var boolKey = boolKeys[i];
      if (!Object.prototype.hasOwnProperty.call(settings, boolKey) || typeof settings[boolKey] !== "boolean") {
        throw malformed();
      }
    }
    for (var j = 0; j < percentKeys.length; j++) {
      var percentKey = percentKeys[j];
      if (!Object.prototype.hasOwnProperty.call(settings, percentKey)) throw malformed();
      var percent = settings[percentKey];
      if (typeof percent !== "number" || !isFinite(percent) || Math.floor(percent) !== percent || percent < 0 || percent > 100) {
        throw malformed();
      }
    }
    return settings;
  }
  function requirePosition(value) {
    if (typeof value !== "string" || !/^[0-9a-f]{32}$/.test(value)) {
      throw new TypeError("position must be a string returned by movePointer()");
    }
    return value;
  }
  function requireNonNegativeInt(value, name) {
    if (typeof value !== "number" || !isFinite(value) || Math.floor(value) !== value || value < 0) {
      throw new TypeError(name + " must be a non-negative integer");
    }
    return value;
  }
  function requireDurationMs(value) {
    var ms = requireNonNegativeInt(value, "ms");
    if (ms > 2000) {
      throw new TypeError("ms must be between 0 and 2000 milliseconds");
    }
    return ms;
  }
  function requireNonEmptyString(value, name) {
    if (typeof value !== "string" || value.length === 0) {
      throw new TypeError(name + " must be a non-empty string");
    }
    return value;
  }
  function requireString(value, name) {
    if (typeof value !== "string") throw new TypeError(name + " must be a string");
    return value;
  }
  function invalidNotificationArgument(message) {
    var error = new TypeError(message);
    error.code = "PHONE_INVALID_ARGUMENT";
    return error;
  }
  function isPlainJsonObject(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    var prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }
  function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  }
  function utf8ByteLength(text) {
    var bytes = 0;
    for (var i = 0; i < text.length; i++) {
      var code = text.charCodeAt(i);
      if (code < 0x80) {
        bytes += 1;
      } else if (code < 0x800) {
        bytes += 2;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        var next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }
  function requireNotificationString(value, name) {
    if (typeof value !== "string" || value.length === 0) {
      throw invalidNotificationArgument(name + " must be a non-empty string");
    }
    return value;
  }
  function normalizeNotificationFilters(filters) {
    if (filters === undefined || filters === null) return {};
    if (!isPlainJsonObject(filters)) {
      throw invalidNotificationArgument("filters must be a plain object");
    }
    var allowed = { package: true, appName: true, content: true };
    var keys = Object.keys(filters);
    var out = {};
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (!hasOwn(allowed, key)) {
        throw invalidNotificationArgument("unsupported notification filter: " + key);
      }
      out[key] = requireNotificationString(filters[key], key);
    }
    return out;
  }
  function normalizeClearOptions(options) {
    if (!isPlainJsonObject(options)) {
      throw invalidNotificationArgument("options must be a plain object");
    }
    var allowed = { scope: true, key: true, "package": true };
    var keys = Object.keys(options);
    for (var i = 0; i < keys.length; i++) {
      var optionKey = keys[i];
      if (!hasOwn(allowed, optionKey)) {
        throw invalidNotificationArgument("unsupported clear option: " + optionKey);
      }
    }
    var scope = options.scope;
    if (scope !== "key" && scope !== "app" && scope !== "all") {
      throw invalidNotificationArgument("scope must be key, app, or all");
    }
    var hasKey = hasOwn(options, "key") && options.key !== undefined;
    var hasPackage = hasOwn(options, "package") && options.package !== undefined;
    if (scope === "key") {
      if (hasPackage) {
        throw invalidNotificationArgument("scope key cannot include package");
      }
      if (typeof options.key !== "string" || options.key.length === 0) {
        throw invalidNotificationArgument("scope key requires a non-empty key");
      }
      if (utf8ByteLength(options.key) > 512) {
        throw invalidNotificationArgument("key must be at most 512 UTF-8 bytes");
      }
      return { scope: "key", key: options.key };
    }
    if (scope === "app") {
      if (hasKey) {
        throw invalidNotificationArgument("scope app cannot include key");
      }
      if (typeof options.package !== "string" || !/^[A-Za-z][A-Za-z0-9_.]{0,254}$/.test(options.package)) {
        throw invalidNotificationArgument("scope app requires a valid package name");
      }
      return { scope: "app", "package": options.package };
    }
    if (hasKey || hasPackage) {
      throw invalidNotificationArgument("scope all cannot include key or package");
    }
    return { scope: "all" };
  }
  function isJsonInteger(value) {
    return typeof value === "number" && isFinite(value) && Math.floor(value) === value;
  }
  function malformedNotificationReply(message) {
    var error = new Error(message);
    error.code = "PHONE_COMMAND_FAILED";
    return error;
  }
  function readNotificationsReply(raw) {
    var malformed = function () {
      return malformedNotificationReply("phone host returned malformed notifications");
    };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw malformed();
    if (!Array.isArray(raw.notifications)) throw malformed();
    if (!isJsonInteger(raw.total) || raw.total < 0) throw malformed();
    var notifications = [];
    for (var i = 0; i < raw.notifications.length; i++) {
      var item = raw.notifications[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) throw malformed();
      if (
        typeof item["package"] !== "string" ||
        typeof item.app_name !== "string" ||
        typeof item.key !== "string" ||
        !isJsonInteger(item.id) ||
        typeof item.title !== "string" ||
        typeof item.text !== "string" ||
        typeof item.sub_text !== "string" ||
        typeof item.big_text !== "string" ||
        !isJsonInteger(item.post_time) ||
        !isJsonInteger(item.when) ||
        typeof item.clearable !== "boolean"
      ) {
        throw malformed();
      }
      notifications.push({
        "package": item["package"],
        app_name: item.app_name,
        key: item.key,
        id: item.id,
        title: item.title,
        text: item.text,
        sub_text: item.sub_text,
        big_text: item.big_text,
        post_time: item.post_time,
        when: item.when,
        clearable: item.clearable
      });
    }
    return { notifications: notifications, total: raw.total };
  }
  function readClearNotificationsReply(raw) {
    var malformed = function () {
      return malformedNotificationReply("phone host returned malformed clear result");
    };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw malformed();
    if (!isJsonInteger(raw.cleared) || raw.cleared < 0) throw malformed();
    if (!Array.isArray(raw.skipped)) throw malformed();
    var skipped = [];
    for (var i = 0; i < raw.skipped.length; i++) {
      var item = raw.skipped[i];
      if (
        !item ||
        typeof item !== "object" ||
        Array.isArray(item) ||
        typeof item.key !== "string" ||
        typeof item["package"] !== "string" ||
        typeof item.reason !== "string"
      ) {
        throw malformed();
      }
      skipped.push({ key: item.key, "package": item["package"], reason: item.reason });
    }
    return { cleared: raw.cleared, skipped: skipped };
  }
  var STREAM_MAX_BITRATE_MIN_BPS = 1000000;
  var STREAM_MAX_BITRATE_MAX_BPS = 8000000;
  function invalidStreamArgument(message) {
    var error = new TypeError(message);
    error.code = "PHONE_INVALID_ARGUMENT";
    return error;
  }
  function requireStreamConfigPatch(value) {
    if (!isPlainJsonObject(value)) {
      throw invalidStreamArgument("stream config patch must be a non-null, non-array JSON object");
    }
    var keys = Object.keys(value);
    if (keys.length !== 1 || keys[0] !== "maxBitrateBps") {
      throw invalidStreamArgument("stream config only supports the maxBitrateBps field");
    }
    var bps = value.maxBitrateBps;
    if (!isJsonInteger(bps)) {
      throw invalidStreamArgument("maxBitrateBps must be an integer");
    }
    if (bps < STREAM_MAX_BITRATE_MIN_BPS || bps > STREAM_MAX_BITRATE_MAX_BPS) {
      throw invalidStreamArgument(
        "maxBitrateBps must be between " + STREAM_MAX_BITRATE_MIN_BPS + " and " + STREAM_MAX_BITRATE_MAX_BPS
      );
    }
    return value;
  }
  function malformedStreamReply() {
    var error = new Error("phone host returned malformed stream config");
    error.code = "PHONE_COMMAND_FAILED";
    return error;
  }
  function readStreamConfigReply(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw malformedStreamReply();
    if (!isJsonInteger(raw.maxBitrateBps) || raw.maxBitrateBps <= 0) throw malformedStreamReply();
    return { maxBitrateBps: raw.maxBitrateBps };
  }
  var KEY_CODES = {
    "enter": 66,
    "backspace": 67,
    "delete": 112,
    "dpad-up": 19,
    "dpad-down": 20,
    "dpad-left": 21,
    "dpad-right": 22,
    "dpad-center": 23
  };
  var NAV_MAP = { "home": "home", "back": "back", "recents": "menu" };
  function durationArgs(position, ms) {
    var args = [requirePosition(position)];
    if (ms !== undefined && ms !== null) args.push(requireDurationMs(ms));
    return args;
  }
  function devices() {
    return __sandboxPhoneDevices().then(function (raw) {
      return JSON.parse(raw);
    });
  }
  function Phone(hash) {
    if (!(this instanceof Phone)) throw new TypeError("Phone must be called with new");
    if (typeof hash !== "string" || !/^[0-9a-f]{16}$/.test(hash)) {
      throw new TypeError("Phone requires a device hash returned by devices()");
    }
    var self = this;
    this._token = null;
    this._closed = false;
    var ready = __sandboxPhoneOpen(hash).then(function (raw) {
      var result = JSON.parse(raw);
      self._token = result.token;
      // 构造器是 thenable：成功时先移除 then，避免 await 把 phone 当 thenable 继续展开。
      delete self.then;
      return result;
    });
    this._ready = ready;
    this.then = function (onFulfilled, onRejected) {
      return ready.then(function () {
        return typeof onFulfilled === "function" ? onFulfilled(self) : self;
      }, onRejected);
    };
  }
  Phone.prototype._call = function (method, buildArgs) {
    var self = this;
    return this._ready.then(function () {
      if (self._closed) {
        var released = new Error("Phone control has been released");
        released.code = "PHONE_NO_LEASE";
        throw released;
      }
      var args = typeof buildArgs === "function" ? buildArgs() : buildArgs;
      return __sandboxPhoneAction(self._token, method, JSON.stringify(args || [])).then(function (raw) {
        return JSON.parse(raw);
      });
    });
  };
  Phone.prototype.movePointer = function (x, y) {
    return this._call("movePointer", function () {
      return [requireNonNegativeInt(x, "x"), requireNonNegativeInt(y, "y")];
    }).then(function (raw) {
      return makeImage(raw.image).then(function (image) {
        return { image: image, position: raw.position };
      });
    });
  };
  Phone.prototype.clickPointer = function (position) {
    return this._call("clickPointer", function () {
      return [requirePosition(position)];
    }).then(makeImageResult);
  };
  Phone.prototype.longPressPointer = function (position, ms) {
    return this._call("longPressPointer", function () {
      return durationArgs(position, ms);
    }).then(makeImageResult);
  };
  Phone.prototype.swipe = function (fromPosition, toPosition, ms) {
    return this._call("swipe", function () {
      var args = durationArgs(fromPosition, ms);
      args.splice(1, 0, requirePosition(toPosition));
      return args;
    }).then(makeImageResult);
  };
  Phone.prototype.typeText = function (text) {
    return this._call("typeText", function () {
      return [requireNonEmptyString(text, "text")];
    }).then(makeImageResult);
  };
  Phone.prototype.pressKey = function (key) {
    return this._call("pressKey", function () {
      var name = requireString(key, "key");
      if (!Object.prototype.hasOwnProperty.call(KEY_CODES, name)) {
        throw new TypeError("Unsupported key: " + name);
      }
      return [name];
    }).then(makeImageResult);
  };
  Phone.prototype.nav = function (which) {
    return this._call("nav", function () {
      var name = requireString(which, "which");
      if (!Object.prototype.hasOwnProperty.call(NAV_MAP, name)) {
        throw new TypeError("Unsupported nav target: " + name);
      }
      return [name];
    }).then(makeImageResult);
  };
  Phone.prototype.startApp = function (pkg) {
    return this._call("startApp", function () {
      return [requireNonEmptyString(pkg, "package")];
    }).then(makeImageResult);
  };
  Phone.prototype.recentApps = function () {
    return this._call("recentApps", []).then(function (raw) {
      return Array.isArray(raw.apps) ? raw.apps : [];
    });
  };
  Phone.prototype.getSettings = function () {
    return this._call("getSettings", []).then(readSettingsReply);
  };
  Phone.prototype.updateSettings = function (patch) {
    return this._call("updateSettings", function () {
      return [requireSettingsPatch(patch)];
    }).then(readSettingsReply);
  };
  Phone.prototype.getStreamConfig = function () {
    return this._call("getStreamConfig", []).then(readStreamConfigReply);
  };
  Phone.prototype.updateStreamConfig = function (patch) {
    return this._call("updateStreamConfig", function () {
      return [requireStreamConfigPatch(patch)];
    }).then(readStreamConfigReply);
  };
  Phone.prototype.requestKeyframe = function () {
    return this._call("requestKeyframe", []).then(function () {
      return undefined;
    });
  };
  Phone.prototype.screenshot = function () {
    return this._call("screenshot", []).then(makeImageResult);
  };
  Phone.prototype.snapshot = function () {
    return this.screenshot().then(function (shot) {
      return Promise.all([shot.image.ocr(), shot.image.icons()]).then(function (results) {
        var ocr = results[0];
        var detected = results[1];
        var entries = [];
        for (var i = 0; i < ocr.lines.length; i++) {
          var line = ocr.lines[i];
          entries.push({
            box: line.box,
            y: line.box.y,
            x: line.box.x,
            text: line.text
          });
        }
        for (var j = 0; j < detected.icons.length; j++) {
          var icon = detected.icons[j];
          var iconBox = icon.box;
          var iconArea = iconBox.width * iconBox.height;
          var overlapped = false;
          for (var k = 0; k < ocr.lines.length; k++) {
            var lineBox = ocr.lines[k].box;
            var overlapWidth =
              Math.min(iconBox.x + iconBox.width, lineBox.x + lineBox.width) -
              Math.max(iconBox.x, lineBox.x);
            var overlapHeight =
              Math.min(iconBox.y + iconBox.height, lineBox.y + lineBox.height) -
              Math.max(iconBox.y, lineBox.y);
            if (overlapWidth > 0 && overlapHeight > 0 && overlapWidth * overlapHeight * 2 > iconArea) {
              overlapped = true;
              break;
            }
          }
          if (overlapped) continue;
          entries.push({
            box: iconBox,
            y: iconBox.y,
            x: iconBox.x,
            text: icon.label
          });
        }
        entries.sort(function (a, b) {
          return a.y - b.y || a.x - b.x;
        });
        var elements = [];
        for (var m = 0; m < entries.length; m++) {
          var item = entries[m];
          elements.push({
            text: item.text,
            center: {
              x: Math.round(item.box.x + item.box.width / 2),
              y: Math.round(item.box.y + item.box.height / 2)
            }
          });
        }
        return {
          screen: { width: ocr.width, height: ocr.height },
          elements: elements
        };
      });
    });
  };
  Phone.prototype.stop = function () {
    var self = this;
    return this._ready.then(function () {
      if (self._closed) return undefined;
      self._closed = true;
      return __sandboxPhoneStop(self._token);
    });
  };
  Phone.listNotifications = function (filters) {
    var normalized = normalizeNotificationFilters(filters);
    return __sandboxPhoneListNotifications(JSON.stringify(normalized)).then(function (raw) {
      return readNotificationsReply(JSON.parse(raw));
    });
  };
  Phone.clearNotifications = function (options) {
    var normalized = normalizeClearOptions(options);
    return __sandboxPhoneClearNotifications(JSON.stringify(normalized)).then(function (raw) {
      return readClearNotificationsReply(JSON.parse(raw));
    });
  };
  Phone.installServer = function () {
    return __sandboxPhoneInstallServer().then(function (raw) {
      var result = JSON.parse(raw);
      if (!result || typeof result.url !== "string" || result.url.length === 0) {
        var error = new Error("phone host returned invalid install server address");
        error.code = "PHONE_INSTALL_SERVER_FAILED";
        throw error;
      }
      return { url: result.url };
    });
  };
  globalThis.devices = devices;
  globalThis.Phone = Phone;
})();
`;
