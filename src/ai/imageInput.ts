/**
 * 对话输入框的图片（三期 R5-A/A3）：粘贴的截图、拖进来的图、「+」选的图，发出去之前先在这里
 * 缩图、压成 JPEG / PNG，再转成 base64。模型那头要的是 OpenAI 兼容的 `image_url`（data URL），
 * 原图动辄几 MB、几千像素，直接发又慢又贵。
 *
 * 缩图的几步（解码 → 判断透明 → 画到 canvas → 编码 → base64）都经 [`ImageEnv`]：浏览器里是真的
 * canvas，单测里换成一整套假的（jsdom 没有真正的 2D 上下文）。
 */
import type { ChatImage } from "../api/agent";

/** 一条消息最多带几张图（与 Rust 端 MAX_IMAGES_PER_MESSAGE 一致）。 */
export const MAX_IMAGES = 4;
/** 认这几种格式（与 Rust 端 IMAGE_MIME_TYPES 一致）。 */
export const ACCEPTED_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
/** 缩图后最长边最多这么多像素：各家视觉模型的高清档大多在这个数附近，再大只会更贵。 */
export const IMAGE_MAX_SIDE = 1568;
/** 编码之后一张最多这么大（字节）；超了就先降质量、再缩小。 */
export const IMAGE_MAX_BYTES = 1_500_000;
/** 读进来之前先看一眼大小（与 Rust 端 MAX_IMAGE_FILE_BYTES 一致）。 */
export const IMAGE_MAX_FILE_BYTES = 25 * 1024 * 1024;

const UNSUPPORTED = "暂不支持这种图片格式（支持 PNG / JPEG / WebP / GIF）。";

/** 缩略图 / 消息里显示用的 data URL。 */
export function dataUrlOf(image: ChatImage): string {
  return `data:${image.mimeType};base64,${image.data}`;
}

/** 后端读回来的图片（base64）换回 Blob，交给缩图流程。 */
export function blobOf(image: ChatImage): Blob {
  const binary = atob(image.data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: image.mimeType });
}

/** 文件的图片格式：先看 MIME，没有（拖进来的文件常没有）按扩展名认。认不出返回空串。 */
export function imageMimeOf(file: Pick<File, "type" | "name">): string {
  const type = file.type.split(";")[0]?.toLowerCase() ?? "";
  if (type !== "") {
    return ACCEPTED_MIME_TYPES.includes(type) ? type : "";
  }
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "webp") return "image/webp";
  if (extension === "gif") return "image/gif";
  return "";
}

export function isImageFile(file: Pick<File, "type" | "name">): boolean {
  return imageMimeOf(file) !== "";
}

/** 粘贴 / 拖放里拿来的是不是图片文件（剪贴板里复制网页时文字和图都有：有图就收图）。 */
export function imageFilesOf(transfer: DataTransfer | null): File[] {
  const items = Array.from(transfer?.items ?? []);
  const files = items
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  return files.filter(isImageFile);
}

const IMAGE_PATH = /\.(png|jpe?g|webp|gif)$/i;

/** 一批拖进来的路径里的图片（按扩展名挑；内容对不对由后端读文件时按文件头再认一遍）。 */
export function imagePathsOf(paths: string[]): string[] {
  return paths.filter((path) => IMAGE_PATH.test(path));
}

/** 画到 canvas 上的源图。 */
interface ImageSource {
  width: number;
  height: number;
}

/** 一块可以画图、可以导出的画布。 */
export interface Surface {
  /** 把源图画满整块画布；`background` 给了就先铺这一层底色（透明图压成 JPEG 时用）。 */
  draw(source: ImageSource, background?: string): void;
  /** 导出成图片文件；`quality` 只对有损格式（JPEG）有意义。 */
  encode(mimeType: string, quality?: number): Promise<Blob>;
}

/** 缩图要用的几种能力：浏览器里是真的 canvas，单测里换成假的。 */
export interface ImageEnv {
  /** 解码；解不开就抛错。 */
  decode(blob: Blob): Promise<ImageSource>;
  /** 开一块这么大的画布。 */
  surface(width: number, height: number): Surface;
  /** 文件内容转成不带前缀的 base64。 */
  toBase64(blob: Blob): Promise<string>;
}

type Drawable = {
  width: number;
  height: number;
  drawable: CanvasImageSource;
};

function canvasOf(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function contextOf(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext("2d");
  if (context === null) {
    throw new Error("这台机器上的浏览器画不了图（没有 2D 画布），图片发不出去。");
  }
  return context;
}

/** 浏览器里的那一套（WebKit / Chrome：createImageBitmap，退路是 <img>）。 */
export const browserEnv: ImageEnv = {
  async decode(blob) {
    if (typeof createImageBitmap === "function") {
      const bitmap = await createImageBitmap(blob);
      return { width: bitmap.width, height: bitmap.height, drawable: bitmap };
    }
    const url = URL.createObjectURL(blob);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      return { width: image.naturalWidth, height: image.naturalHeight, drawable: image };
    } finally {
      URL.revokeObjectURL(url);
    }
  },
  surface(width, height) {
    const canvas = canvasOf(width, height);
    const context = contextOf(canvas);
    return {
      draw(source, background) {
        context.clearRect(0, 0, width, height);
        if (background !== undefined) {
          context.fillStyle = background;
          context.fillRect(0, 0, width, height);
        }
        // 质量好一点的缩放：截图里的小字缩完还看得清。
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";
        context.drawImage((source as Drawable).drawable, 0, 0, width, height);
      },
      encode(mimeType, quality) {
        return new Promise((resolve, reject) => {
          canvas.toBlob(
            (blob) => (blob === null ? reject(new Error("图片导出失败。")) : resolve(blob)),
            mimeType,
            quality,
          );
        });
      },
    };
  },
  toBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("图片读取失败。"));
      reader.onload = () => {
        const url = String(reader.result ?? "");
        const comma = url.indexOf(",");
        resolve(comma === -1 ? "" : url.slice(comma + 1));
      };
      reader.readAsDataURL(blob);
    });
  },
};

/**
 * 一张图缩好、压好、转成 base64。几条规矩：
 * - 本来就够小（最长边不超过上限、体积也不超）：原样发，不重新编码（截图的小字、动图都不损失）；
 * - 要缩的：PNG / WebP / GIF 先压成 PNG（无损、留透明），太大再改白底 JPEG；JPEG 缩完还是 JPEG；
 * - JPEG 太大先降质量（0.86 → 0.71 → 0.56），还不够每轮缩到 75%。
 * 抛出的错误文案直接给读者看。
 */
export async function prepareImage(blob: Blob, env: ImageEnv = browserEnv): Promise<ChatImage> {
  if (blob.size === 0) {
    throw new Error("这张图片是空的。");
  }
  if (blob.size > IMAGE_MAX_FILE_BYTES) {
    throw new Error(
      `图片文件太大（${Math.round(blob.size / (1024 * 1024))} MB），最多 ${IMAGE_MAX_FILE_BYTES / (1024 * 1024)} MB。`,
    );
  }
  // Blob 没有 name；File 有（MIME 缺失时按扩展名认格式）。
  const fileName = (blob as Partial<File>).name;
  const sourceMime = imageMimeOf({
    type: blob.type,
    name: typeof fileName === "string" ? fileName : "",
  });
  if (sourceMime === "") {
    throw new Error(UNSUPPORTED);
  }
  let source: ImageSource;
  try {
    source = await env.decode(blob);
  } catch {
    throw new Error("这张图片打不开（文件可能已经损坏，或者是这种浏览器认不了的编码）。");
  }
  if (!(source.width > 0 && source.height > 0)) {
    throw new Error("这张图片打不开（文件可能已经损坏，或者是这种浏览器认不了的编码）。");
  }
  const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(source.width, source.height));
  if (scale === 1 && blob.size <= IMAGE_MAX_BYTES) {
    return { mimeType: sourceMime, data: await env.toBase64(blob) };
  }
  let width = Math.max(1, Math.round(source.width * scale));
  let height = Math.max(1, Math.round(source.height * scale));
  let mimeType = sourceMime === "image/jpeg" ? "image/jpeg" : "image/png";
  let quality = 0.86;
  for (let attempt = 0; attempt < 14; attempt += 1) {
    const surface = env.surface(width, height);
    surface.draw(source, mimeType === "image/jpeg" ? "#ffffff" : undefined);
    const encoded = await surface.encode(mimeType, mimeType === "image/jpeg" ? quality : undefined);
    if (encoded.size <= IMAGE_MAX_BYTES) {
      return { mimeType, data: await env.toBase64(encoded) };
    }
    if (mimeType === "image/png") {
      mimeType = "image/jpeg";
    } else if (quality > 0.6) {
      quality = Math.round((quality - 0.15) * 100) / 100;
    } else {
      width = Math.max(1, Math.round(width * 0.75));
      height = Math.max(1, Math.round(height * 0.75));
    }
  }
  throw new Error("这张图片压不到能发的大小，换一张小一点的试试。");
}
