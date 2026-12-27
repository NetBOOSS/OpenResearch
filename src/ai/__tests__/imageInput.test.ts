// 三期 R5-A/A3：发出去之前的缩图（src/ai/imageInput.ts）。jsdom 没有真正的 2D 画布，
// 解码 / 画布 / 导出全换成假的：假的只记下「开了多大、铺了什么底、按什么格式和质量导出」，
// 导出多大由每个用例自己定。
import { describe, expect, it } from "vitest";
import {
  blobOf,
  dataUrlOf,
  IMAGE_MAX_BYTES,
  IMAGE_MAX_FILE_BYTES,
  IMAGE_MAX_SIDE,
  imageFilesOf,
  imageMimeOf,
  imagePathsOf,
  type ImageEnv,
  isImageFile,
  prepareImage,
} from "../imageInput";

interface Fake {
  env: ImageEnv;
  /** 每次开画布：尺寸与铺的底色。 */
  draws: Array<{ width: number; height: number; background?: string }>;
  /** 每次导出：格式、质量、当时的画布尺寸。 */
  encodes: Array<{ mimeType: string; quality?: number; width: number; height: number }>;
}

/**
 * 假的画布环境。`sizeOf` 说这次导出的文件有多大；`source` 是解码出来的尺寸。
 */
function fakeEnv(
  sizeOf: (mimeType: string, width: number, height: number) => number,
  source: { width: number; height: number } = { width: 3000, height: 1500 },
  decodeFails = false,
): Fake {
  const draws: Fake["draws"] = [];
  const encodes: Fake["encodes"] = [];
  let current = { width: 0, height: 0 };
  const env: ImageEnv = {
    decode: async () => {
      if (decodeFails) {
        throw new Error("boom");
      }
      return source;
    },
    surface: (width, height) => {
      current = { width, height };
      return {
        draw: (_source, background) => {
          draws.push({ width, height, background });
        },
        encode: async (mimeType, quality) => {
          encodes.push({ mimeType, quality, ...current });
          return new Blob([new Uint8Array(sizeOf(mimeType, width, height))], { type: mimeType });
        },
      };
    },
    toBase64: async (blob) => `b64:${blob.size}:${blob.type}`,
  };
  return { env, draws, encodes };
}

const file = (bytes: number, type: string, name = "x") =>
  new File([new Uint8Array(bytes)], name, { type });

describe("imageInput：认格式", () => {
  it("先看 MIME，没有就按扩展名；四种之外认不出", () => {
    expect(imageMimeOf({ type: "image/png", name: "" })).toBe("image/png");
    expect(imageMimeOf({ type: "IMAGE/JPEG; charset=binary", name: "" })).toBe("image/jpeg");
    expect(imageMimeOf({ type: "", name: "截图.PNG" })).toBe("image/png");
    expect(imageMimeOf({ type: "", name: "a.jpeg" })).toBe("image/jpeg");
    expect(imageMimeOf({ type: "", name: "a.webp" })).toBe("image/webp");
    expect(imageMimeOf({ type: "", name: "a.gif" })).toBe("image/gif");
    // MIME 说不是图片：扩展名像也不算（内容对不上，交给后端 / 浏览器也解不开）。
    expect(imageMimeOf({ type: "application/pdf", name: "a.png" })).toBe("");
    expect(imageMimeOf({ type: "image/heic", name: "a.heic" })).toBe("");
    expect(imageMimeOf({ type: "", name: "没有扩展名" })).toBe("");
    expect(isImageFile({ type: "image/png", name: "" })).toBe(true);
    expect(isImageFile({ type: "application/pdf", name: "a.pdf" })).toBe(false);
  });

  it("data URL 与 Blob 互转；路径按扩展名挑图片", async () => {
    const image = { mimeType: "image/png", data: "QUJDRA==" };
    expect(dataUrlOf(image)).toBe("data:image/png;base64,QUJDRA==");
    const blob = blobOf(image);
    expect(blob.type).toBe("image/png");
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([65, 66, 67, 68]);
    expect(
      imagePathsOf(["/a/x.png", "/a/x.PDF", "/a/x.jpeg", "/a/x.webp", "/a/x.gif", "/a/x"]),
    ).toEqual(["/a/x.png", "/a/x.jpeg", "/a/x.webp", "/a/x.gif"]);
  });

  it("剪贴板 / 拖放里只挑图片文件；拿不到文件的条目跳过", () => {
    const png = file(3, "image/png", "a.png");
    const pdf = file(3, "application/pdf", "a.pdf");
    const transfer = {
      items: [
        { kind: "string", type: "text/plain" },
        { kind: "file", type: "image/png", getAsFile: () => png },
        { kind: "file", type: "application/pdf", getAsFile: () => pdf },
        { kind: "file", type: "image/png", getAsFile: () => null },
      ],
    } as unknown as DataTransfer;
    expect(imageFilesOf(transfer)).toEqual([png]);
    expect(imageFilesOf(null)).toEqual([]);
    expect(imageFilesOf({ items: [] } as unknown as DataTransfer)).toEqual([]);
  });
});

describe("imageInput：缩图", () => {
  it("本来就够小（最长边不超上限、体积不超）：原样发，不重新编码", async () => {
    const { env, draws, encodes } = fakeEnv(() => 0);
    const cases: Array<[string, number]> = [
      ["image/png", IMAGE_MAX_BYTES],
      ["image/jpeg", 200_000],
      ["image/webp", 200_000],
      ["image/gif", 200_000],
    ];
    for (const [type, size] of cases) {
      const image = await prepareImage(
        file(size, type, "截图"),
        // 解码尺寸正好等于上限：不缩。
        { ...env, decode: async () => ({ width: IMAGE_MAX_SIDE, height: 200 }) },
      );
      expect(image).toEqual({ mimeType: type, data: `b64:${size}:${type}` });
    }
    expect(draws).toEqual([]);
    expect(encodes).toEqual([]);
  });

  it("大截图（3000×1500 的 PNG）：最长边缩到 1568、保持比例，还是 PNG（无损、留透明）", async () => {
    const { env, draws, encodes } = fakeEnv(() => 400_000);
    const image = await prepareImage(file(6_000_000, "image/png", "全屏截图"), env);
    expect(image).toEqual({ mimeType: "image/png", data: "b64:400000:image/png" });
    expect(draws).toEqual([{ width: 1568, height: 784 }]);
    expect(encodes).toEqual([
      { mimeType: "image/png", quality: undefined, width: 1568, height: 784 },
    ]);
  });

  it("缩完的 PNG 还是太大：改白底 JPEG，先降质量（0.86 → 0.71 → 0.56），再每轮缩到 75%", async () => {
    // PNG 一律超；JPEG 在宽 1176 时才装得下。
    const { env, draws, encodes } = fakeEnv((mimeType, width) =>
      mimeType === "image/png" || width > 1176 ? IMAGE_MAX_BYTES + 1 : 100,
    );
    const image = await prepareImage(file(6_000_000, "image/png"), env);
    expect(image).toEqual({ mimeType: "image/jpeg", data: "b64:100:image/jpeg" });
    expect(
      encodes.map((entry) => `${entry.mimeType}@${entry.quality ?? "-"} ${entry.width}`),
    ).toEqual([
      "image/png@- 1568",
      "image/jpeg@0.86 1568",
      "image/jpeg@0.71 1568",
      "image/jpeg@0.56 1568",
      "image/jpeg@0.56 1176",
    ]);
    // PNG 不铺底；JPEG 铺白底（透明处不变成黑块）。
    expect(draws.map((entry) => entry.background)).toEqual([
      undefined,
      "#ffffff",
      "#ffffff",
      "#ffffff",
      "#ffffff",
    ]);
  });

  it("JPEG 的原图要缩：缩完还是 JPEG，不先试 PNG", async () => {
    const { env, encodes } = fakeEnv(() => 300_000);
    const image = await prepareImage(file(8_000_000, "image/jpeg", "照片.jpg"), env);
    expect(image).toEqual({ mimeType: "image/jpeg", data: "b64:300000:image/jpeg" });
    expect(encodes).toEqual([{ mimeType: "image/jpeg", quality: 0.86, width: 1568, height: 784 }]);
  });

  it("竖图 / 方图按长边缩，短边跟着等比", async () => {
    const { env, draws } = fakeEnv(() => 10, { width: 1000, height: 4000 });
    await prepareImage(file(5_000_000, "image/png"), env);
    expect(draws[0]).toEqual({ width: 392, height: 1568 });
    const square = fakeEnv(() => 10, { width: 2000, height: 2000 });
    await prepareImage(file(5_000_000, "image/png"), square.env);
    expect(square.draws[0]).toEqual({ width: 1568, height: 1568 });
  });

  it("文件没有 MIME、扩展名是 .png：认成 PNG（拖进浏览器里的文件常这样）", async () => {
    const { env } = fakeEnv(() => 10);
    const image = await prepareImage(file(5_000_000, "", "拖进来的.png"), env);
    expect(image.mimeType).toBe("image/png");
  });

  it("压了 14 轮还压不到能发的大小：报错，不无限循环", async () => {
    const { env, encodes } = fakeEnv(() => IMAGE_MAX_BYTES * 2);
    await expect(prepareImage(file(9_000_000, "image/jpeg"), env)).rejects.toThrow(
      "这张图片压不到能发的大小，换一张小一点的试试。",
    );
    expect(encodes.length).toBeLessThanOrEqual(14);
  });
});

describe("imageInput：发不出去的图，错误文案给读者看", () => {
  it.each([
    ["空文件", file(0, "image/png"), "这张图片是空的。"],
    [
      "超过 25 MB",
      file(IMAGE_MAX_FILE_BYTES + 1, "image/png"),
      "图片文件太大（25 MB），最多 25 MB。",
    ],
    [
      "不支持的格式",
      file(10, "image/heic"),
      "暂不支持这种图片格式（支持 PNG / JPEG / WebP / GIF）。",
    ],
    [
      "既没有 MIME 也没有图片扩展名",
      file(10, ""),
      "暂不支持这种图片格式（支持 PNG / JPEG / WebP / GIF）。",
    ],
  ])("%s", async (_what, blob, message) => {
    const { env } = fakeEnv(() => 10);
    await expect(prepareImage(blob, env)).rejects.toThrow(message);
  });

  it("解码失败、或解出来没有尺寸：都说「打不开」", async () => {
    const broken = fakeEnv(() => 10, undefined, true);
    await expect(prepareImage(file(10, "image/png"), broken.env)).rejects.toThrow(
      "这张图片打不开（文件可能已经损坏，或者是这种浏览器认不了的编码）。",
    );
    const empty = fakeEnv(() => 10, { width: 0, height: 0 });
    await expect(prepareImage(file(10, "image/png"), empty.env)).rejects.toThrow("这张图片打不开");
  });
});
