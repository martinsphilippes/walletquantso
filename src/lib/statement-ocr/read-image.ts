// Lê um print de extrato no navegador: reconhecimento de texto (Tesseract)
// e, com as palavras e a posição de cada uma, a lista de lançamentos.

import type { OcrWorker } from "@/lib/ocr/tesseract";
import { parseStatement, type OcrLine, type ParsedStatement } from "./parse";

/** Largura real da imagem (o valor sem "R$" só vale na parte direita dela). */
async function imageWidth(file: Blob): Promise<number | undefined> {
  try {
    const bmp = await createImageBitmap(file);
    const w = bmp.width;
    bmp.close();
    return w;
  } catch {
    return undefined;
  }
}

export async function readStatementImage(
  worker: OcrWorker,
  file: Blob,
  today: string,
): Promise<ParsedStatement> {
  const { data } = await worker.recognize(file);
  const lines: OcrLine[] = (data.lines ?? []).map((l) => ({
    words: (l.words ?? []).map((w) => ({
      text: w.text,
      confidence: w.confidence,
      bbox: { x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 },
    })),
  }));
  const width =
    (await imageWidth(file)) ??
    Math.max(0, ...lines.flatMap((l) => l.words.map((w) => w.bbox.x1)));
  return parseStatement(lines, { today, width: width || undefined });
}
