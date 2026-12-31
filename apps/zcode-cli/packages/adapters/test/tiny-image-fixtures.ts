// 测试用图片样本：全部在内存中生成，不读取用户文件或网络。
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Jimp, JimpMime, loadFont } from "jimp";
import { SANS_64_BLACK } from "jimp/fonts";
import { simd } from "wasm-feature-detect";

function toBytes(buffer: Buffer | ArrayBuffer): Uint8Array {
  return buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer)
    : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/** 左半红、右半蓝的确定性图，用来核对裁剪结果没有错位。 */
async function makePatternImage(width = 10, height = 6): Promise<Jimp> {
  const image = new Jimp({ width, height, color: 0xffffffff });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      image.setPixelColor(x < width / 2 ? 0xff0000ff : 0x0000ffff, x, y);
    }
  }
  return image;
}

export async function createPngFixture(width = 10, height = 6): Promise<Uint8Array> {
  const image = await makePatternImage(width, height);
  return toBytes(await image.getBuffer(JimpMime.png));
}

export async function createJpegFixture(width = 10, height = 6): Promise<Uint8Array> {
  const image = await makePatternImage(width, height);
  return toBytes(await image.getBuffer(JimpMime.jpeg, { quality: 95 }));
}

let webpEncode:
  | ((data: ImageData, options?: { quality?: number }) => Promise<ArrayBuffer>)
  | undefined;

async function getWebpEncode(): Promise<
  (data: ImageData, options?: { quality?: number }) => Promise<ArrayBuffer>
> {
  if (webpEncode) return webpEncode;
  const require = createRequire(import.meta.url);
  const webpRoot = dirname(require.resolve("@jsquash/webp/package.json"));
  const useSimd = await simd();
  const wasm = await readFile(
    join(webpRoot, "codec/enc", useSimd ? "webp_enc_simd.wasm" : "webp_enc.wasm"),
  );
  const module = await WebAssembly.compile(wasm);
  const codec = (await import("@jsquash/webp/encode.js")) as unknown as {
    init: (module: WebAssembly.Module) => Promise<unknown>;
    default: (data: ImageData, options?: { quality?: number }) => Promise<ArrayBuffer>;
  };
  await codec.init(module);
  webpEncode = codec.default;
  return webpEncode;
}

export async function createWebpFixture(width = 16, height = 12): Promise<Uint8Array> {
  const image = await makePatternImage(width, height);
  const data = new Uint8ClampedArray(image.bitmap.data);
  const encode = await getWebpEncode();
  const encoded = await encode({ data, width, height } as ImageData, { quality: 95 });
  return toBytes(encoded);
}

export interface TextFixture {
  bytes: Uint8Array;
  width: number;
  height: number;
  /** 文本预期所在的矩形（原图像素坐标），用于校验 OCR 坐标映射。 */
  textBox: { x: number; y: number; width: number; height: number };
}

/** 白底黑字单行英文图片，使用 Jimp 自带点阵字体在内存中渲染。 */
export async function createTextPngFixture(text = "HELLO 123"): Promise<TextFixture> {
  const width = 640;
  const height = 180;
  const image = new Jimp({ width, height, color: 0xffffffff });
  const font = await loadFont(SANS_64_BLACK);
  const x = 60;
  const y = 50;
  image.print({ font, x, y, text });
  const bytes = toBytes(await image.getBuffer(JimpMime.png));
  return {
    bytes,
    width,
    height,
    textBox: { x: 40, y: 30, width: 560, height: 120 },
  };
}

export async function createBlankPngFixture(width = 200, height = 100): Promise<Uint8Array> {
  const image = new Jimp({ width, height, color: 0xffffffff });
  return toBytes(await image.getBuffer(JimpMime.png));
}

export interface IconFixture {
  bytes: Uint8Array;
  width: number;
  height: number;
  /** 四个真实 X 形图标的预期包围盒（允许几个像素的检测误差）。 */
  expected: Array<{ x: number; y: number; width: number; height: number }>;
}

/** 白底图：深色 X、深底卡片上的浅色 X、细线 X、粗线 X 各一，以及 +、方框、单斜线、箭头、对勾干扰项。 */
export async function createIconsPngFixture(): Promise<IconFixture> {
  const width = 800;
  const height = 300;
  const rgba = new Uint8Array(width * height * 4).fill(255);
  const paint = (x: number, y: number, value: number): void => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = (y * width + x) * 4;
    rgba[offset] = value;
    rgba[offset + 1] = value;
    rgba[offset + 2] = value;
    rgba[offset + 3] = 255;
  };
  const rect = (x: number, y: number, w: number, h: number, value: number): void => {
    for (let yy = y; yy < y + h; yy += 1) {
      for (let xx = x; xx < x + w; xx += 1) paint(xx, yy, value);
    }
  };
  const line = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    value: number,
    thickness = 3,
  ): void => {
    const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1)) * 2;
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const x = Math.round(x1 + (x2 - x1) * t);
      const y = Math.round(y1 + (y2 - y1) * t);
      rect(
        x - Math.floor(thickness / 2),
        y - Math.floor(thickness / 2),
        thickness,
        thickness,
        value,
      );
    }
  };
  // 深色 X
  line(50, 50, 80, 80, 40, 3);
  line(80, 50, 50, 80, 40, 3);
  // 深底卡片上的浅色 X
  rect(130, 30, 70, 70, 40);
  line(150, 50, 180, 80, 230, 3);
  line(180, 50, 150, 80, 230, 3);
  // 干扰项：+、方框、单斜线、箭头、对勾
  line(265, 50, 265, 80, 40, 3);
  line(250, 65, 280, 65, 40, 3);
  line(350, 50, 380, 50, 40, 3);
  line(380, 50, 380, 80, 40, 3);
  line(380, 80, 350, 80, 40, 3);
  line(350, 80, 350, 50, 40, 3);
  line(450, 50, 480, 80, 40, 3);
  line(580, 50, 550, 65, 40, 3);
  line(550, 65, 580, 80, 40, 3);
  line(650, 70, 665, 85, 40, 3);
  line(665, 85, 700, 45, 40, 3);
  // 细线 X 与粗线 X
  line(60, 150, 80, 170, 40, 2);
  line(80, 150, 60, 170, 40, 2);
  line(120, 150, 150, 180, 40, 5);
  line(150, 150, 120, 180, 40, 5);
  const image = new Jimp({
    data: Buffer.from(rgba),
    width,
    height,
  }) as unknown as Jimp;
  return {
    bytes: toBytes(await image.getBuffer(JimpMime.png)),
    width,
    height,
    expected: [
      { x: 50, y: 50, width: 31, height: 31 },
      { x: 150, y: 50, width: 31, height: 31 },
      // 粗线 X 的模糊外扩使检测框顶边高 1 像素，按“先上后下、同高先左后右”排在细线 X 之前。
      { x: 120, y: 150, width: 31, height: 31 },
      { x: 60, y: 150, width: 21, height: 21 },
    ],
  };
}

export async function decodeWithJimp(bytes: Uint8Array): Promise<{
  width: number;
  height: number;
  rgba: Uint8Array;
}> {
  const image = await Jimp.read(Buffer.from(bytes));
  return {
    width: image.bitmap.width,
    height: image.bitmap.height,
    rgba: new Uint8Array(image.bitmap.data),
  };
}

let webpDecode:
  | ((buffer: ArrayBuffer) => Promise<{ data: Uint8ClampedArray; width: number; height: number }>)
  | undefined;

/** 用与工作线程相同的 WebP 解码器验证产物可正常还原。 */
export async function decodeWebpFixture(bytes: Uint8Array): Promise<{
  width: number;
  height: number;
  data: Uint8ClampedArray;
}> {
  if (!webpDecode) {
    const require = createRequire(import.meta.url);
    const webpRoot = dirname(require.resolve("@jsquash/webp/package.json"));
    const wasm = await readFile(join(webpRoot, "codec/dec/webp_dec.wasm"));
    const module = await WebAssembly.compile(wasm);
    const codec = (await import("@jsquash/webp/decode.js")) as unknown as {
      init: (module: WebAssembly.Module) => Promise<unknown>;
      default: (buffer: ArrayBuffer) => Promise<{
        data: Uint8ClampedArray;
        width: number;
        height: number;
      }>;
    };
    await codec.init(module);
    webpDecode = codec.default;
  }
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return webpDecode(buffer);
}
