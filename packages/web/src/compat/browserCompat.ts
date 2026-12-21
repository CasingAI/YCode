/**
 * Web 端主线程浏览器兼容层。
 *
 * 构建目标固定为 Safari/iOS 16.0（见 docs/specs/web-browser-compatibility-baseline.md），
 * 但 esbuild/Rolldown 只按 target 转译「语法」，不会 polyfill「方法」；下列 API 在
 * Safari 16.4+ 才存在，缺失会让 eager 图或懒加载 chunk 直接抛 TypeError——这是
 * iOS 16.0–16.3 卡死在启动 loading 壳的根因之一。
 *
 * 全部按特性探测，现代浏览器上均为空操作。必须保持为 main.tsx 的第一个导入。
 * Worker 是独立 JS realm，由 packages/web/vite/workerCompatBanner.ts 注入同一组
 * 补丁；修改任一侧的 API 覆盖范围时必须同步另一侧。
 */

// Array change-array-by-copy 系列（Safari 16.4+）。
if (typeof Array.prototype.toSorted !== "function") {
  Object.defineProperty(Array.prototype, "toSorted", {
    value: function toSorted(this: unknown[], compareFn?: (a: unknown, b: unknown) => number) {
      return Array.from(this).sort(compareFn);
    },
    writable: true,
    configurable: true,
  });
}

if (typeof Array.prototype.toReversed !== "function") {
  Object.defineProperty(Array.prototype, "toReversed", {
    value: function toReversed(this: unknown[]) {
      return Array.from(this).reverse();
    },
    writable: true,
    configurable: true,
  });
}

if (typeof Array.prototype.toSpliced !== "function") {
  Object.defineProperty(Array.prototype, "toSpliced", {
    // 业务调用点均显式传 start 与 deleteCount，未覆盖规范的 undefined 默认值语义。
    value: function toSpliced(
      this: unknown[],
      start: number,
      deleteCount: number,
      ...items: unknown[]
    ) {
      const copy = Array.from(this);
      copy.splice(start, deleteCount, ...items);
      return copy;
    },
    writable: true,
    configurable: true,
  });
}

if (typeof Array.prototype.with !== "function") {
  Object.defineProperty(Array.prototype, "with", {
    value: function with_(this: unknown[], index: number, value: unknown) {
      const copy = Array.from(this);
      const length = copy.length;
      const normalized = index < 0 ? length + index : index;
      if (normalized < 0 || normalized >= length) {
        throw new RangeError(`Invalid index : ${index}`);
      }
      copy[normalized] = value;
      return copy;
    },
    writable: true,
    configurable: true,
  });
}

// Promise.withResolvers（Safari 17.4+），pdfjs modern build 等三方代码依赖。
if (typeof Promise.withResolvers !== "function") {
  Object.defineProperty(Promise, "withResolvers", {
    value: function withResolvers<T>() {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    },
    writable: true,
    configurable: true,
  });
}

// URL.canParse（Safari 17.4+）。
if (typeof URL.canParse !== "function") {
  Object.defineProperty(URL, "canParse", {
    value: function canParse(url: string | URL, base?: string | URL) {
      try {
        new URL(url as string, base);
        return true;
      } catch {
        return false;
      }
    },
    writable: true,
    configurable: true,
  });
}

// String.prototype.isWellFormed / toWellFormed（Safari 17.4+）。
if (typeof String.prototype.isWellFormed !== "function") {
  Object.defineProperty(String.prototype, "isWellFormed", {
    value: function isWellFormed(this: string) {
      for (let index = 0; index < this.length; index++) {
        const codePoint = this.codePointAt(index);
        if (codePoint !== undefined && codePoint >= 0xd800 && codePoint <= 0xdfff) {
          return false;
        }
        // 代理对之外的增补平面码点占两个 code unit，跳过低位部分。
        if (codePoint !== undefined && codePoint > 0xffff) {
          index++;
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
    value: function toWellFormed(this: string) {
      let result = "";
      for (let index = 0; index < this.length; index++) {
        const code = this.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = index + 1 < this.length ? this.charCodeAt(index + 1) : 0;
          if (next >= 0xdc00 && next <= 0xdfff) {
            result += this.charAt(index) + this.charAt(index + 1);
            index++;
          } else {
            result += "\uFFFD";
          }
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          result += "\uFFFD";
        } else {
          result += this.charAt(index);
        }
      }
      return result;
    },
    writable: true,
    configurable: true,
  });
}

// Object.groupBy / Map.groupBy（Safari 17.5+）。
if (typeof Object.groupBy !== "function") {
  Object.defineProperty(Object, "groupBy", {
    value: function groupBy(
      items: Iterable<unknown>,
      keyFn: (item: unknown, index: number) => PropertyKey,
    ): Record<PropertyKey, unknown[]> {
      const result = Object.create(null) as Record<PropertyKey, unknown[]>;
      let index = 0;
      for (const item of items) {
        const key = keyFn(item, index++);
        let bucket = result[key];
        if (!bucket) {
          bucket = [];
          result[key] = bucket;
        }
        bucket.push(item);
      }
      return result;
    },
    writable: true,
    configurable: true,
  });
}

if (typeof Map.groupBy !== "function") {
  Object.defineProperty(Map, "groupBy", {
    value: function groupBy(
      items: Iterable<unknown>,
      keyFn: (item: unknown, index: number) => unknown,
    ): Map<unknown, unknown[]> {
      const result = new Map<unknown, unknown[]>();
      let index = 0;
      for (const item of items) {
        const key = keyFn(item, index++);
        const bucket = result.get(key);
        if (bucket) {
          bucket.push(item);
        } else {
          result.set(key, [item]);
        }
      }
      return result;
    },
    writable: true,
    configurable: true,
  });
}

// AbortSignal.any（Safari 17.4+）。
if (typeof AbortSignal.any !== "function") {
  Object.defineProperty(AbortSignal, "any", {
    value: function any(signals: Iterable<AbortSignal>): AbortSignal {
      const controller = new AbortController();
      for (const signal of signals) {
        if (signal.aborted) {
          controller.abort(signal.reason);
          break;
        }
        signal.addEventListener(
          "abort",
          () => {
            controller.abort(signal.reason);
          },
          { once: true },
        );
      }
      return controller.signal;
    },
    writable: true,
    configurable: true,
  });
}

export {};
