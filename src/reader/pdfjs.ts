/**
 * pdf.js 初始化与加载入口（全项目统一从这里拿 pdfjs 实例）。
 */

import * as pdfjsLib from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

export type PdfDocument = pdfjsLib.PDFDocumentProxy;
export type PdfPage = pdfjsLib.PDFPageProxy;

/** 加载结果：文档代理 + 销毁句柄（v6 起 destroy 在 loadingTask 上）。 */
export interface LoadedPdf {
  doc: PdfDocument;
  /** 终止请求并销毁 worker，组件卸载时调用。 */
  destroy(): Promise<void>;
}

/** 从 PDF 字节加载文档（buffer 会被 pdf.js 接管，调用方勿复用）。 */
export function loadPdf(data: ArrayBuffer): Promise<LoadedPdf> {
  const task = pdfjsLib.getDocument({ data: new Uint8Array(data) });
  return task.promise.then((doc) => ({
    doc,
    destroy: () => task.destroy(),
  }));
}

export { pdfjsLib };
