import { describe, it, expect } from "vitest";
import { parseDateHeader, parseStatement, type OcrLine } from "./parse";

const TODAY = "2026-12-15";

/** Linhas no formato compacto: [texto, confiança, x0, y0, x1, y1]. */
type W = [string, number, number, number, number, number];
const lines = (ls: W[][]): OcrLine[] =>
  ls.map((ws) => ({
    words: ws.map(([text, confidence, x0, y0, x1, y1]) => ({ text, confidence, bbox: { x0, y0, x1, y1 } })),
  }));

// Leitura real (Tesseract, por) de um print de extrato no modo escuro, 1320 px
// de largura: ícones lidos como "0"/"o", valor colado no rótulo ou na
// descrição, vírgula perdida em "R$ 26,14" e "R$ 2,00". Nome de pessoa trocado.
const REAL = lines([
  [["28/11/26", 96, 183, 75, 374, 114]],
  [["Saída", 96, 182, 213, 270, 240], ["Pix", 96, 285, 214, 329, 240]],
  [["0", 67, 73, 271, 95, 311], ["Pix", 96, 184, 271, 235, 302], ["Enviado", 96, 252, 271, 404, 302], ["Para", 93, 421, 274, 505, 302], ["Quantso", 92, 519, 273, 683, 305], ["Transporte", 96, 697, 273, 911, 310], ["R$", 97, 1087, 272, 1133, 310], ["741,99", 97, 1149, 276, 1269, 312]],
  [["Logistica", 96, 184, 333, 357, 372], ["Ltda", 97, 373, 334, 456, 364]],
  [["o", 73, 64, 553, 104, 593], ["Débito", 97, 184, 526, 292, 553], ["De", 96, 308, 529, 349, 553], ["Cartão", 96, 363, 527, 472, 553], ["R$", 95, 1107, 554, 1153, 592], ["2614", 93, 1170, 558, 1268, 588]],
  [["The", 97, 181, 585, 252, 615], ["Best", 93, 270, 586, 352, 615], ["Acai", 92, 366, 584, 447, 615], ["Ituiutab", 55, 466, 584, 614, 615], ["Ituiutaba", 91, 632, 584, 805, 615], ["Bra", 73, 866, 586, 928, 615], ["'", 35, 1220, 582, 1226, 594]],
  [["o", 71, 64, 804, 104, 844], ["Débito", 97, 184, 777, 292, 804], ["De", 97, 308, 780, 349, 804], ["Cartão", 96, 363, 778, 472, 804], ["R$", 97, 1071, 805, 1117, 843], ["200,00", 96, 1134, 809, 1270, 839]],
  [["Posto", 96, 184, 837, 290, 866], ["5.5", 96, 307, 838, 361, 866], ["Ituiutaba", 94, 526, 835, 699, 866], ["Bra", 68, 760, 838, 822, 866], ["'", 36, 1211, 833, 1217, 845]],
  [["Saída", 96, 182, 1028, 270, 1055], ["Pix", 96, 285, 1029, 329, 1055]],
  [["0", 63, 73, 1086, 95, 1126], ["Pix", 96, 184, 1086, 235, 1117], ["Enviado", 96, 252, 1086, 404, 1117], ["Para", 97, 421, 1089, 505, 1117], ["Fulano", 96, 521, 1086, 704, 1117], ["Beltrano", 96, 719, 1086, 813, 1118], ["Silva", 96, 830, 1086, 1009, 1117], ["R$", 96, 1106, 1087, 1152, 1125], ["13,00", 97, 1169, 1091, 1269, 1127]],
  [["De", 97, 184, 1151, 232, 1179], ["Souza", 97, 247, 1148, 372, 1187]],
  [["o", 72, 64, 1368, 104, 1408], ["Débito", 97, 184, 1341, 292, 1368], ["De", 97, 308, 1344, 349, 1368], ["Cartão", 96, 363, 1342, 472, 1368], ["R$", 86, 1123, 1369, 1169, 1407], ["200", 86, 1186, 1373, 1270, 1403]],
  [["Tricon", 92, 181, 1399, 301, 1430], ["Uberlandia", 96, 499, 1399, 712, 1430], ["Bra", 96, 762, 1402, 824, 1430], ["'", 40, 1211, 1397, 1217, 1409]],
]);

/** Linha sintética: palavras [texto, x0] na altura y (30 px, confiança 95). */
const row = (y: number, ...ws: [string, number][]): W[] =>
  ws.map(([t, x0]) => [t, 95, x0, y, x0 + t.length * 18, y + 30]);

describe("parseStatement — print real", () => {
  const { entries, lastDate } = parseStatement(REAL, { today: TODAY, width: 1320 });

  it("acha os 5 lançamentos, na ordem do print, com a descrição como está escrita", () => {
    expect(entries.map((e) => e.description)).toEqual([
      "Pix Enviado Para Quantso Transporte Logistica Ltda",
      "The Best Acai Ituiutab Ituiutaba Bra",
      "Posto 5.5 Ituiutaba Bra",
      "Pix Enviado Para Fulano Beltrano Silva De Souza",
      "Tricon Uberlandia Bra",
    ]);
  });

  it("valores certos mesmo quando a vírgula não foi lida, marcados para conferir", () => {
    expect(entries.map((e) => e.amount)).toEqual([741.99, 26.14, 200, 13, 2]);
    expect(entries.map((e) => e.amountSure)).toEqual([true, false, true, true, false]);
  });

  it("data do cabeçalho, rótulo do banco e saída", () => {
    expect(entries.every((e) => e.date === "2026-11-28")).toBe(true);
    expect(entries.map((e) => e.label)).toEqual([
      "Saída Pix",
      "Débito De Cartão",
      "Débito De Cartão",
      "Saída Pix",
      "Débito De Cartão",
    ]);
    expect(entries.every((e) => e.direction === "out")).toBe(true);
    expect(lastDate).toBe("2026-11-28");
  });
});

describe("parseStatement — outros formatos", () => {
  it("lançamento antes do primeiro cabeçalho fica sem data; dois dias no mesmo print", () => {
    const { entries } = parseStatement(
      lines([
        row(100, ["Padaria", 180], ["Central", 330], ["R$", 1000], ["12,50", 1050]),
        row(260, ["27/11/26", 180]),
        row(380, ["Pix", 180], ["recebido", 250]),
        row(420, ["Fulano", 180], ["de", 310], ["Tal", 360], ["+", 980], ["R$", 1000], ["150,00", 1050]),
        row(600, ["26/11/26", 180]),
        row(720, ["Mercado", 180], ["Bom", 330], ["Preço", 410], ["R$", 1000], ["89,90", 1050]),
      ]),
      { today: TODAY, width: 1320 },
    );
    expect(entries.map((e) => [e.date, e.description, e.amount, e.direction])).toEqual([
      [null, "Padaria Central", 12.5, null],
      ["2026-11-27", "Fulano de Tal", 150, "in"],
      ["2026-11-26", "Mercado Bom Preço", 89.9, null],
    ]);
    expect(entries[1].label).toBe("Pix recebido");
  });

  it("saldo e barra de status não viram lançamento; valor com menos à esquerda é saída", () => {
    const { entries } = parseStatement(
      lines([
        row(10, ["08:12", 40], ["5G", 1100]),
        row(120, ["Hoje", 180]),
        row(160, ["Saldo", 180], ["do", 290], ["dia", 340], ["R$", 1000], ["1.234,56", 1050]),
        row(300, ["Tarifa", 180], ["mensal", 300], ["-R$", 1000], ["19,90", 1070]),
      ]),
      { today: TODAY, width: 1320 },
    );
    expect(entries).toEqual([
      {
        date: TODAY,
        description: "Tarifa mensal",
        amount: 19.9,
        amountSure: true,
        direction: "out",
        label: null,
      },
    ]);
  });

  it("valores sem R$ na coluna da direita; lista apertada divide pelo valor mais perto", () => {
    const { entries } = parseStatement(
      lines([
        row(100, ["Uber", 180], ["Trip", 270], ["23,40", 1100]),
        row(140, ["iFood", 180], ["Restaurante", 290], ["1.045,00", 1060]),
      ]),
      { today: TODAY, width: 1320 },
    );
    expect(entries.map((e) => [e.description, e.amount])).toEqual([
      ["Uber Trip", 23.4],
      ["iFood Restaurante", 1045],
    ]);
  });
});

describe("parseDateHeader", () => {
  it("formatos de data de extrato", () => {
    expect(parseDateHeader("28/11/26", TODAY)).toBe("2026-11-28");
    expect(parseDateHeader("28/11/2026", TODAY)).toBe("2026-11-28");
    expect(parseDateHeader("Sexta-feira, 28 de novembro", TODAY)).toBe("2026-11-28");
    expect(parseDateHeader("28 de novembro de 2025", TODAY)).toBe("2025-11-28");
    expect(parseDateHeader("SEX, 28 NOV", TODAY)).toBe("2026-11-28");
    expect(parseDateHeader("Hoje", TODAY)).toBe(TODAY);
    expect(parseDateHeader("Ontem", TODAY)).toBe("2026-12-14");
    expect(parseDateHeader("28 de novembro  Saldo do dia", TODAY)).toBe("2026-11-28");
  });

  it("sem ano: o mais recente que não fica no futuro", () => {
    expect(parseDateHeader("20/12", TODAY)).toBe("2025-12-20");
    expect(parseDateHeader("10 dez", TODAY)).toBe("2026-12-10");
  });

  it("o que não é data", () => {
    expect(parseDateHeader("Posto 5.5 Ituiutaba Bra", TODAY)).toBeNull();
    expect(parseDateHeader("08:25 Terça-feira 15 de dezembro", TODAY)).toBeNull();
    expect(parseDateHeader("31/02/26", TODAY)).toBeNull();
    expect(parseDateHeader("Saída Pix", TODAY)).toBeNull();
  });
});
