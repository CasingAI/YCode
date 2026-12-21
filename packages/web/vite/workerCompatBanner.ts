/**
 * Worker 产物统一 banner。
 *
 * Worker 是独立 JS realm，主线程 import 的 browserCompat 补丁对它不生效；
 * 这里以 IIFE 形式注入与 packages/web/src/compat/browserCompat.ts 同一组
 * 特性探测补丁（monaco ts.worker 等三方代码在 Safari 16.0–16.3 上调用
 * Promise.withResolvers 等方法会直接抛错）。
 *
 * 约束：banner 文本必须保持 Safari 16.0 可解析的保守语法（不依赖构建转译）；
 * 修改 API 覆盖范围时必须与 browserCompat.ts 同步。
 */
export const WORKER_COMPAT_BANNER = `/* zcode worker compat (Safari/iOS 16.0), keep in sync with src/compat/browserCompat.ts */
(function () {
  var proto = Array.prototype;
  if (typeof proto.toSorted !== "function") {
    Object.defineProperty(proto, "toSorted", {
      value: function (c) { return Array.prototype.slice.call(this).sort(c); },
      writable: true,
      configurable: true,
    });
  }
  if (typeof proto.toReversed !== "function") {
    Object.defineProperty(proto, "toReversed", {
      value: function () { return Array.prototype.slice.call(this).reverse(); },
      writable: true,
      configurable: true,
    });
  }
  if (typeof proto.toSpliced !== "function") {
    Object.defineProperty(proto, "toSpliced", {
      value: function () {
        var copy = Array.prototype.slice.call(this);
        copy.splice.apply(copy, arguments);
        return copy;
      },
      writable: true,
      configurable: true,
    });
  }
  if (typeof proto.with !== "function") {
    Object.defineProperty(proto, "with", {
      value: function (index, value) {
        var copy = Array.prototype.slice.call(this);
        var length = copy.length;
        var normalized = index < 0 ? length + index : index;
        if (normalized < 0 || normalized >= length) {
          throw new RangeError("Invalid index : " + index);
        }
        copy[normalized] = value;
        return copy;
      },
      writable: true,
      configurable: true,
    });
  }
  if (typeof Promise.withResolvers !== "function") {
    Object.defineProperty(Promise, "withResolvers", {
      value: function () {
        var resolve;
        var reject;
        var promise = new Promise(function (res, rej) {
          resolve = res;
          reject = rej;
        });
        return { promise: promise, resolve: resolve, reject: reject };
      },
      writable: true,
      configurable: true,
    });
  }
  if (typeof URL.canParse !== "function") {
    Object.defineProperty(URL, "canParse", {
      value: function (url, base) {
        try {
          new URL(url, base);
          return true;
        } catch (error) {
          return false;
        }
      },
      writable: true,
      configurable: true,
    });
  }
  if (typeof String.prototype.isWellFormed !== "function") {
    Object.defineProperty(String.prototype, "isWellFormed", {
      value: function () {
        for (var i = 0; i < this.length; i++) {
          var codePoint = this.codePointAt(i);
          if (codePoint !== undefined && codePoint >= 0xd800 && codePoint <= 0xdfff) {
            return false;
          }
          if (codePoint !== undefined && codePoint > 0xffff) {
            i++;
          }
        }
        return true;
      },
      writable: true,
      configurable: true,
    });
  }
  if (typeof String.prototype.toWellFormed !== "function") {
    Object.defineProperty(String.prototype, "toWellFormed", {
      value: function () {
        var result = "";
        for (var i = 0; i < this.length; i++) {
          var code = this.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdbff) {
            var next = i + 1 < this.length ? this.charCodeAt(i + 1) : 0;
            if (next >= 0xdc00 && next <= 0xdfff) {
              result += this.charAt(i) + this.charAt(i + 1);
              i++;
            } else {
              result += "\\uFFFD";
            }
          } else if (code >= 0xdc00 && code <= 0xdfff) {
            result += "\\uFFFD";
          } else {
            result += this.charAt(i);
          }
        }
        return result;
      },
      writable: true,
      configurable: true,
    });
  }
  if (typeof Object.groupBy !== "function") {
    Object.defineProperty(Object, "groupBy", {
      value: function (items, keyFn) {
        var result = Object.create(null);
        var list = Array.from(items);
        for (var i = 0; i < list.length; i++) {
          var key = keyFn(list[i], i);
          var bucket = Object.prototype.hasOwnProperty.call(result, key)
            ? result[key]
            : (result[key] = []);
          bucket.push(list[i]);
        }
        return result;
      },
      writable: true,
      configurable: true,
    });
  }
  if (typeof Map.groupBy !== "function") {
    Object.defineProperty(Map, "groupBy", {
      value: function (items, keyFn) {
        var result = new Map();
        var list = Array.from(items);
        for (var i = 0; i < list.length; i++) {
          var key = keyFn(list[i], i);
          var bucket = result.get(key);
          if (bucket) {
            bucket.push(list[i]);
          } else {
            result.set(key, [list[i]]);
          }
        }
        return result;
      },
      writable: true,
      configurable: true,
    });
  }
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any !== "function") {
    Object.defineProperty(AbortSignal, "any", {
      value: function (signals) {
        var controller = new AbortController();
        var list = Array.from(signals);
        for (var i = 0; i < list.length; i++) {
          var signal = list[i];
          if (signal.aborted) {
            controller.abort(signal.reason);
            break;
          }
          signal.addEventListener(
            "abort",
            function () {
              controller.abort(this.reason);
            }.bind(signal),
            { once: true },
          );
        }
        return controller.signal;
      },
      writable: true,
      configurable: true,
    });
  }
})();
`;
