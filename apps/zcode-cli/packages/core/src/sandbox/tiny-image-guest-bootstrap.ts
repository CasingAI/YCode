// guest 侧 TinyImage 形状：只保留压缩字节与元数据，所有校验均在实例化与操作前执行。

import {
  SANDBOX_TINY_IMAGE_MAX_BYTES,
  SANDBOX_TINY_IMAGE_MAX_DIMENSION,
  SANDBOX_TINY_IMAGE_MAX_ICONS,
  SANDBOX_TINY_IMAGE_MAX_OCR_LINES,
  SANDBOX_TINY_IMAGE_MAX_OCR_SCALE,
  SANDBOX_TINY_IMAGE_MAX_OCR_TEXT_LENGTH,
  SANDBOX_TINY_IMAGE_MAX_PIXELS,
} from "./constants.js";

export const TINY_IMAGE_GUEST_BOOTSTRAP = `
(function () {
  var MAX_BYTES = ${SANDBOX_TINY_IMAGE_MAX_BYTES};
  var MAX_DIM = ${SANDBOX_TINY_IMAGE_MAX_DIMENSION};
  var MAX_PIXELS = ${SANDBOX_TINY_IMAGE_MAX_PIXELS};
  var MAX_SCALE = ${SANDBOX_TINY_IMAGE_MAX_OCR_SCALE};
  var MAX_OCR_LINES = ${SANDBOX_TINY_IMAGE_MAX_OCR_LINES};
  var MAX_OCR_TEXT = ${SANDBOX_TINY_IMAGE_MAX_OCR_TEXT_LENGTH};
  var MAX_ICONS = ${SANDBOX_TINY_IMAGE_MAX_ICONS};
  var ALLOWED = { "image/png": 1, "image/jpeg": 1, "image/webp": 1 };
  var STATE = new WeakMap();

  function codedError(name, code, message) {
    var Ctor = name === "TypeError" ? TypeError : name === "RangeError" ? RangeError : Error;
    var error = new Ctor(message);
    error.code = code;
    return error;
  }
  function typeError(message) {
    return codedError("TypeError", "TINY_IMAGE_INVALID_ARGUMENT", message);
  }
  function rangeError(message) {
    return codedError("RangeError", "TINY_IMAGE_INVALID_ARGUMENT", message);
  }
  function codeError(code, message) {
    return codedError("Error", code, message);
  }
  function stateOf(image) {
    var state = STATE.get(image);
    if (!state) throw typeError("Expected a TinyImage instance");
    return state;
  }
  function normalizeBytes(input) {
    if (input instanceof Uint8Array) return new Uint8Array(input);
    if (typeof ArrayBuffer !== "undefined") {
      if (input instanceof ArrayBuffer) return new Uint8Array(input).slice();
      if (ArrayBuffer.isView(input)) {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength).slice();
      }
    }
    throw typeError("TinyImage.fromBytes expects a Uint8Array, ArrayBuffer, or ArrayBufferView");
  }
  function checkDimensions(width, height, code) {
    if (
      typeof width !== "number" ||
      typeof height !== "number" ||
      Math.floor(width) !== width ||
      Math.floor(height) !== height ||
      width < 1 ||
      height < 1 ||
      width > MAX_DIM ||
      height > MAX_DIM ||
      width * height > MAX_PIXELS
    ) {
      throw codeError(code, "Image dimensions " + String(width) + "x" + String(height) + " exceed the supported limit");
    }
  }
  function makeInstance(state) {
    var image = Object.create(TinyImage.prototype);
    STATE.set(image, {
      width: state.width,
      height: state.height,
      mimeType: state.mimeType,
      bytes: state.bytes
    });
    return Object.freeze(image);
  }
  function imageFromHost(raw, expectedMime, expectedWidth, expectedHeight) {
    if (!raw || typeof raw !== "object") {
      throw codeError("TINY_IMAGE_PROCESSING_FAILED", "Image processing returned an invalid result");
    }
    if (!(raw.bytes instanceof Uint8Array)) {
      throw codeError("TINY_IMAGE_PROCESSING_FAILED", "Image processing returned no bytes");
    }
    if (raw.mimeType !== expectedMime || !ALLOWED[raw.mimeType]) {
      throw codeError("TINY_IMAGE_PROCESSING_FAILED", "Image processing changed the image format");
    }
    var bytes = new Uint8Array(raw.bytes);
    if (bytes.byteLength === 0) {
      throw codeError("TINY_IMAGE_INVALID_DATA", "Processed image has no bytes");
    }
    if (bytes.byteLength > MAX_BYTES) {
      throw codeError("TINY_IMAGE_TOO_LARGE", "Processed image exceeds the byte limit");
    }
    checkDimensions(raw.width, raw.height, "TINY_IMAGE_TOO_LARGE");
    if (raw.width !== expectedWidth || raw.height !== expectedHeight) {
      throw codeError("TINY_IMAGE_PROCESSING_FAILED", "Processed image dimensions do not match the request");
    }
    return makeInstance({
      width: raw.width,
      height: raw.height,
      mimeType: raw.mimeType,
      bytes: bytes
    });
  }
  function requireOptions(value, method) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw typeError(method + " options must be an object");
    }
    return value;
  }
  function requireNonNegativeInt(value, label) {
    if (typeof value !== "number") throw typeError(label + " must be a number");
    if (!isFinite(value) || Math.floor(value) !== value || value < 0) {
      throw rangeError(label + " must be a non-negative integer");
    }
    return value;
  }
  function isNonNegativeInt(value) {
    return typeof value === "number" && isFinite(value) && Math.floor(value) === value && value >= 0;
  }
  function requirePositiveInt(value, label) {
    if (typeof value !== "number") throw typeError(label + " must be a number");
    if (!isFinite(value) || Math.floor(value) !== value || value < 1) {
      throw rangeError(label + " must be a positive integer");
    }
    return value;
  }
  function requireRect(value, width, height, label) {
    var rect = requireOptions(value, label);
    var x = requireNonNegativeInt(rect.x, label + ".x");
    var y = requireNonNegativeInt(rect.y, label + ".y");
    var w = requirePositiveInt(rect.width, label + ".width");
    var h = requirePositiveInt(rect.height, label + ".height");
    if (x + w > width || y + h > height) {
      throw rangeError(label + " must stay inside the image");
    }
    return { x: x, y: y, width: w, height: h };
  }
  function TinyImage() {
    throw typeError("Use TinyImage.fromBytes(bytes) to create a TinyImage");
  }
  TinyImage.fromBytes = function (input) {
    return (async function () {
      var bytes = normalizeBytes(input);
      if (bytes.byteLength === 0) {
        throw codeError("TINY_IMAGE_INVALID_DATA", "Image data is empty");
      }
      if (bytes.byteLength > MAX_BYTES) {
        throw codeError("TINY_IMAGE_TOO_LARGE", "Image data exceeds " + MAX_BYTES + " bytes");
      }
      var raw = await __sandboxTinyImageInspect(bytes);
      var meta;
      try {
        meta = JSON.parse(raw);
      } catch (_) {
        throw codeError("TINY_IMAGE_PROCESSING_FAILED", "Image metadata is invalid");
      }
      if (!meta || typeof meta !== "object" || !ALLOWED[meta.mimeType]) {
        throw codeError("TINY_IMAGE_UNSUPPORTED_FORMAT", "TinyImage supports PNG, JPEG, and WebP only");
      }
      checkDimensions(meta.width, meta.height, "TINY_IMAGE_TOO_LARGE");
      if (meta.byteLength !== bytes.byteLength) {
        throw codeError("TINY_IMAGE_PROCESSING_FAILED", "Image metadata does not match the input bytes");
      }
      return makeInstance({
        width: meta.width,
        height: meta.height,
        mimeType: meta.mimeType,
        bytes: bytes
      });
    })();
  };
  Object.defineProperties(TinyImage.prototype, {
    width: {
      enumerable: true,
      get: function () { return stateOf(this).width; }
    },
    height: {
      enumerable: true,
      get: function () { return stateOf(this).height; }
    },
    mimeType: {
      enumerable: true,
      get: function () { return stateOf(this).mimeType; }
    },
    byteLength: {
      enumerable: true,
      get: function () { return stateOf(this).bytes.byteLength; }
    },
    bytes: {
      enumerable: true,
      get: function () { return new Uint8Array(stateOf(this).bytes); }
    }
  });
  TinyImage.prototype.crop = function (options) {
    var self = this;
    return (async function () {
      var state = stateOf(self);
      var rect = requireRect(options, state.width, state.height, "crop");
      var raw = await __sandboxTinyImageCrop(
        state.bytes,
        state.mimeType,
        rect.x,
        rect.y,
        rect.width,
        rect.height
      );
      return imageFromHost(raw, state.mimeType, rect.width, rect.height);
    })();
  };
  TinyImage.prototype.resize = function (options) {
    var self = this;
    return (async function () {
      var state = stateOf(self);
      var opts = requireOptions(options, "resize");
      var hasWidth = opts.width !== undefined;
      var hasHeight = opts.height !== undefined;
      var hasScale = opts.scale !== undefined;
      if ((hasWidth ? 1 : 0) + (hasHeight ? 1 : 0) + (hasScale ? 1 : 0) !== 1) {
        throw typeError("resize requires exactly one of width, height, or scale");
      }
      var width = undefined;
      var height = undefined;
      var scale = undefined;
      if (hasWidth) {
        width = requirePositiveInt(opts.width, "width");
      } else if (hasHeight) {
        height = requirePositiveInt(opts.height, "height");
      } else {
        if (typeof opts.scale !== "number") throw typeError("scale must be a number");
        if (!isFinite(opts.scale) || opts.scale <= 0) {
          throw rangeError("scale must be a positive finite number");
        }
        scale = opts.scale;
      }
      var targetWidth;
      var targetHeight;
      if (width !== undefined) {
        targetWidth = width;
        targetHeight = Math.max(1, Math.round((state.height * width) / state.width));
      } else if (height !== undefined) {
        targetHeight = height;
        targetWidth = Math.max(1, Math.round((state.width * height) / state.height));
      } else {
        targetWidth = Math.max(1, Math.round(state.width * scale));
        targetHeight = Math.max(1, Math.round(state.height * scale));
      }
      checkDimensions(targetWidth, targetHeight, "TINY_IMAGE_TOO_LARGE");
      var raw = await __sandboxTinyImageResize(
        state.bytes,
        state.mimeType,
        width,
        height,
        scale
      );
      return imageFromHost(raw, state.mimeType, targetWidth, targetHeight);
    })();
  };
  TinyImage.prototype.ocr = function (options) {
    var self = this;
    return (async function () {
      var state = stateOf(self);
      var opts = options === undefined ? {} : requireOptions(options, "ocr");
      var region = undefined;
      if (opts.region !== undefined) {
        region = requireRect(opts.region, state.width, state.height, "ocr.region");
      }
      var scale = undefined;
      if (opts.scale !== undefined) {
        if (typeof opts.scale !== "number") throw typeError("ocr.scale must be a number");
        if (!isFinite(opts.scale) || opts.scale <= 0 || opts.scale > MAX_SCALE) {
          throw rangeError("ocr.scale must be in (0, " + MAX_SCALE + "]");
        }
        scale = opts.scale;
      }
      var regionForCheck = region || { x: 0, y: 0, width: state.width, height: state.height };
      var factor = scale === undefined ? 1 : scale;
      var scaledWidth = Math.max(1, Math.round(regionForCheck.width * factor));
      var scaledHeight = Math.max(1, Math.round(regionForCheck.height * factor));
      checkDimensions(scaledWidth, scaledHeight, "TINY_IMAGE_TOO_LARGE");
      var raw = await __sandboxTinyImageOcr(state.bytes, state.mimeType, region, scale);
      var result;
      try {
        result = JSON.parse(raw);
      } catch (_) {
        throw codeError("TINY_IMAGE_OCR_FAILED", "OCR result is invalid");
      }
      if (!result || typeof result !== "object" || !Array.isArray(result.lines) || typeof result.text !== "string") {
        throw codeError("TINY_IMAGE_OCR_FAILED", "OCR result is incomplete");
      }
      if (result.width !== state.width || result.height !== state.height) {
        throw codeError("TINY_IMAGE_OCR_FAILED", "OCR result dimensions do not match the image");
      }
      if (result.lines.length > MAX_OCR_LINES || result.text.length > MAX_OCR_TEXT) {
        throw codeError("TINY_IMAGE_TOO_LARGE", "OCR result exceeds the supported limit");
      }
      var lines = [];
      for (var i = 0; i < result.lines.length; i++) {
        var rawLine = result.lines[i];
        if (!rawLine || typeof rawLine !== "object" || typeof rawLine.text !== "string") {
          throw codeError("TINY_IMAGE_OCR_FAILED", "OCR result contains an invalid line");
        }
        if (
          typeof rawLine.confidence !== "number" ||
          !isFinite(rawLine.confidence) ||
          rawLine.confidence < 0 ||
          rawLine.confidence > 1
        ) {
          throw codeError("TINY_IMAGE_OCR_FAILED", "OCR result contains an invalid confidence");
        }
        var rawBox = rawLine.box;
        if (
          !rawBox ||
          typeof rawBox !== "object" ||
          typeof rawBox.x !== "number" ||
          typeof rawBox.y !== "number" ||
          typeof rawBox.width !== "number" ||
          typeof rawBox.height !== "number" ||
          Math.floor(rawBox.x) !== rawBox.x ||
          Math.floor(rawBox.y) !== rawBox.y ||
          Math.floor(rawBox.width) !== rawBox.width ||
          Math.floor(rawBox.height) !== rawBox.height ||
          rawBox.x < 0 ||
          rawBox.y < 0 ||
          rawBox.width < 0 ||
          rawBox.height < 0 ||
          rawBox.x + rawBox.width > state.width ||
          rawBox.y + rawBox.height > state.height
        ) {
          throw codeError("TINY_IMAGE_OCR_FAILED", "OCR result contains an invalid box");
        }
        lines.push({
          text: rawLine.text,
          box: {
            x: rawBox.x,
            y: rawBox.y,
            width: rawBox.width,
            height: rawBox.height
          },
          confidence: rawLine.confidence
        });
      }
      var joined = "";
      for (var j = 0; j < lines.length; j++) {
        if (j > 0) joined += "\\n";
        joined += lines[j].text;
      }
      if (joined !== result.text) {
        throw codeError("TINY_IMAGE_OCR_FAILED", "OCR result text does not match its lines");
      }
      return { text: result.text, lines: lines, width: state.width, height: state.height };
    })();
  };
  TinyImage.prototype.icons = function () {
    var self = this;
    return (async function () {
      var state = stateOf(self);
      var raw = await __sandboxTinyImageIcons(state.bytes, state.mimeType);
      var result;
      try {
        result = JSON.parse(raw);
      } catch (_) {
        throw codeError("TINY_IMAGE_PROCESSING_FAILED", "Icon result is invalid");
      }
      if (!result || typeof result !== "object" || !Array.isArray(result.icons)) {
        throw codeError("TINY_IMAGE_PROCESSING_FAILED", "Icon result is incomplete");
      }
      if (result.width !== state.width || result.height !== state.height) {
        throw codeError("TINY_IMAGE_PROCESSING_FAILED", "Icon result dimensions do not match the image");
      }
      if (result.icons.length > MAX_ICONS) {
        throw codeError("TINY_IMAGE_TOO_LARGE", "Icon result exceeds the supported limit");
      }
      var icons = [];
      for (var i = 0; i < result.icons.length; i++) {
        var rawIcon = result.icons[i];
        if (!rawIcon || typeof rawIcon.label !== "string" || rawIcon.label.length === 0) {
          throw codeError("TINY_IMAGE_PROCESSING_FAILED", "Icon result contains an invalid icon");
        }
        var rawBox = rawIcon.box;
        if (
          !rawBox ||
          !isNonNegativeInt(rawBox.x) ||
          !isNonNegativeInt(rawBox.y) ||
          !isNonNegativeInt(rawBox.width) ||
          !isNonNegativeInt(rawBox.height) ||
          rawBox.x + rawBox.width > state.width ||
          rawBox.y + rawBox.height > state.height
        ) {
          throw codeError("TINY_IMAGE_PROCESSING_FAILED", "Icon result contains an invalid box");
        }
        icons.push({ label: rawIcon.label, box: { x: rawBox.x, y: rawBox.y, width: rawBox.width, height: rawBox.height } });
      }
      return { icons: icons, width: state.width, height: state.height };
    })();
  };
  globalThis.TinyImage = TinyImage;
})();
`;
