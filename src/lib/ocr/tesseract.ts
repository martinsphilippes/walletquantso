// Reconhecimento de texto em imagens (Tesseract), no próprio aparelho.
//
// O tesseract.js e o idioma português ficam em public/tesseract e só são
// baixados quando uma tela precisa ler uma imagem — nada vai para servidor.

import type { Worker } from "tesseract.js";

export type { Worker as OcrWorker } from "tesseract.js";

/** Cria o leitor em português. Chame `terminate()` ao terminar. */
export async function createOcrWorker(): Promise<Worker> {
  const { createWorker } = await import("tesseract.js");
  return createWorker("por", 1, {
    workerPath: "/tesseract/worker.min.js",
    corePath: "/tesseract",
    langPath: "/tesseract",
    gzip: true,
  });
}
