import { pdfjsLib } from "./pdfjs";

(globalThis as { pdfjsLib?: typeof pdfjsLib }).pdfjsLib = pdfjsLib;
