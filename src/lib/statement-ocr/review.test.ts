import { describe, it, expect } from "vitest";
import { buildRows, flagRows, normText } from "./review";
import type { StatementEntry } from "./parse";
import type { Transaction } from "@/types";

const e = (over: Partial<StatementEntry>): StatementEntry => ({
  date: "2026-11-28",
  description: "Posto 5.5 Ituiutaba Bra",
  amount: 200,
  amountSure: true,
  direction: "out",
  label: "Débito De Cartão",
  ...over,
});

const tx = (over: Partial<Transaction>): Transaction => ({
  ownerId: "u",
  date: "2026-11-28",
  amount: 200,
  type: "expense",
  description: "Posto 5.5 Ituiutaba Bra",
  accountId: "a1",
  dedupHash: "x",
  createdAt: 0,
  ...over,
});

describe("buildRows", () => {
  it("junta os prints na ordem; sem data herda a última do print anterior", () => {
    const rows = buildRows([
      { entries: [e({ description: "A" }), e({ description: "B", date: "2026-11-27" })], lastDate: "2026-11-27" },
      { entries: [e({ description: "C", date: null }), e({ description: "D", date: "2026-11-26" })], lastDate: "2026-11-26" },
    ]);
    expect(rows.map((r) => [r.key, r.image, r.description, r.date, r.dateGuessed])).toEqual([
      ["0-0", 0, "A", "2026-11-28", false],
      ["0-1", 0, "B", "2026-11-27", false],
      ["1-0", 1, "C", "2026-11-27", true],
      ["1-1", 1, "D", "2026-11-26", false],
    ]);
  });

  it("primeiro print sem nenhuma data: fica vazia para preencher", () => {
    const rows = buildRows([{ entries: [e({ date: null })], lastDate: null }]);
    expect(rows[0].date).toBe("");
    expect(rows[0].dateGuessed).toBe(false);
  });
});

describe("flagRows", () => {
  it("sobreposição entre prints: o segundo vem como repetido", () => {
    const rows = buildRows([
      { entries: [e({}), e({ description: "Tricon Uberlandia Bra", amount: 2 })], lastDate: "2026-11-28" },
      { entries: [e({ description: "Tricon Uberlandia Bra", amount: 2, date: null, label: null })], lastDate: null },
    ]);
    const flags = flagRows(rows, []);
    expect([...flags]).toEqual([["1-0", { kind: "repeat", image: 0 }]]);
  });

  it("print que cortou a descrição: fica o completo do print seguinte", () => {
    const rows = buildRows([
      { entries: [e({ description: "Débito De Cartão", label: null, amount: 2 })], lastDate: "2026-11-28" },
      { entries: [e({ description: "Tricon Uberlandia Bra", amount: 2, date: null })], lastDate: null },
    ]);
    expect([...flagRows(rows, [])]).toEqual([["0-0", { kind: "repeat", image: 1 }]]);
  });

  it("o já lançado nunca fica de fora do par repetido", () => {
    const rows = buildRows([
      { entries: [e({ description: "Débito De Cartão", label: null, amount: 2 })], lastDate: "2026-11-28" },
      { entries: [e({ description: "Tricon Uberlandia Bra", amount: 2, date: null })], lastDate: null },
    ]);
    expect([...flagRows(rows, [], new Set(["0-0"]))]).toEqual([["1-0", { kind: "repeat", image: 0 }]]);
  });

  it("no mesmo print, dois iguais são dois lançamentos", () => {
    const rows = buildRows([{ entries: [e({}), e({})], lastDate: "2026-11-28" }]);
    expect(flagRows(rows, []).size).toBe(0);
  });

  it("já lançado pela mesma descrição; um lançamento existente vale para uma linha só", () => {
    const rows = buildRows([{ entries: [e({}), e({})], lastDate: "2026-11-28" }]);
    const flags = flagRows(rows, [tx({ description: "POSTO 5.5  Ituiutaba Bra" })]);
    expect([...flags]).toEqual([["0-0", { kind: "posted", description: "POSTO 5.5  Ituiutaba Bra" }]]);
  });

  it("mesma data e valor com outra descrição: parecido; entrada não casa com despesa", () => {
    const rows = buildRows([
      {
        entries: [e({}), e({ description: "Pix recebido Fulano", direction: "in", amount: 13 })],
        lastDate: "2026-11-28",
      },
    ]);
    const flags = flagRows(rows, [
      tx({ description: "COMPRA CARTAO POSTO" }),
      tx({ description: "Pix enviado", amount: 13 }),
    ]);
    expect([...flags]).toEqual([["0-0", { kind: "similar", description: "COMPRA CARTAO POSTO" }]]);
  });

  it("outro dia ou outro valor não é parecido", () => {
    const rows = buildRows([{ entries: [e({})], lastDate: "2026-11-28" }]);
    expect(flagRows(rows, [tx({ date: "2026-11-27" }), tx({ amount: 200.01 })]).size).toBe(0);
  });
});

it("normText", () => {
  expect(normText("  Saída   PIX ")).toBe("saida pix");
});
