// Botões de baixa dos relatórios: o toque dá baixa no que o relatório MOSTROU.
// O que mudou depois (título novo, valor/vencimento/centro alterado, título
// quitado) é avisado e vem desmarcado.

import { describe, expect, it } from "vitest";
import { parseCallback } from "./cards";
import { MAX_ITEMS } from "./draft";
import { dayReportPicks, payablesReportPicks, pickButtons, settleFromPick, type ReportPick } from "./report-picks";
import type { Bill, Category, CostCenter } from "@/types";

const TODAY = "2026-12-15";
const YESTERDAY = "2026-12-14";
/** Ids do Firestore têm 20 caracteres. */
const fid = (n: number) => `Zk3${String(n).padStart(4, "0")}qWeRtYuIoPaSd`;
const PADARIA = fid(50);
const OFICINA = fid(51);
const AT = Date.UTC(2026, 11, 15, 12, 6); // 09:06 em Brasília

const bill = (id: string, p: Partial<Bill> = {}): Bill => ({
  ownerId: "o", kind: "payable", description: id, amount: 100, dueDate: TODAY, payments: [], createdAt: 0, ...p, id,
});
const category = (id: string, name: string, extra: Partial<Category> = {}): Category => ({
  ownerId: "o", name, kind: "expense", parentId: null, createdAt: 0, ...extra, id,
});
const costCenters = [
  { id: PADARIA, ownerId: "o", name: "Padaria Central", createdAt: 0 },
  { id: OFICINA, ownerId: "o", name: "Oficina Sul", createdAt: 0 },
] as CostCenter[];
const categories = [category(fid(60), "Motoristas", { costCenterId: OFICINA })];
const groups = { categories, costCenters };
const plain = (t: string) => t.replace(/[\u00a0\u202f]/g, " ");
const texts = (picks: ReportPick[]) => picks.map((p) => plain(p.text));
const paid = (b: Bill): Bill => ({ ...b, payments: [{ id: "p", date: TODAY, amount: b.amount }] });

describe("botões dos relatórios: o que cada um mostra", () => {
  const bills = [
    bill("a", { amount: 100 }),
    bill("b", { amount: 50, dueDate: "2026-12-01" }),
    bill("c", { amount: 70, dueDate: "2026-12-02" }),
    paid(bill("pago")),
    bill("rec", { kind: "receivable" }),
    bill("fut", { dueDate: "2026-12-30" }),
  ];

  it("contas a pagar: hoje e atrasados, com quantidade, total e a lista exata", () => {
    const picks = payablesReportPicks(bills, TODAY);
    expect(texts(picks)).toEqual(["✅ Dar baixa: vencem hoje (1) · R$ 100,00", "🔴 Dar baixa: atrasados (2) · R$ 120,00"]);
    expect(picks[0]).toMatchObject({ billKind: "payable", start: TODAY, end: TODAY, center: null });
    expect(picks[0].items).toEqual([{ id: "a", open: 100, due: TODAY }]);
    // Atrasados: o critério fica em datas fixas (até ontem do relatório).
    expect(picks[1]).toMatchObject({ start: "", end: YESTERDAY, center: null });
    expect(picks[1].items.map((i) => i.id)).toEqual(["b", "c"]);
    expect(payablesReportPicks([bill("fut", { dueDate: "2026-12-30" })], TODAY)).toEqual([]);
  });

  it("/pagar e /receber: botão só quando há título em aberto no período", () => {
    const range = { start: "2026-12-01", end: "2026-12-02" };
    expect(texts(dayReportPicks("payable", bills, range))).toEqual(["✅ Dar baixa nestes 2 título(s)"]);
    expect(dayReportPicks("receivable", bills, range)).toEqual([]);
  });

  it("por centro: um botão por centro (maior primeiro, sem centro por último) e um para todos", () => {
    const list = [
      bill("a", { amount: 100, costCenterId: PADARIA }),
      bill("b", { amount: 300, categoryId: fid(60) }),
      bill("c", { amount: 999 }),
      bill("amanha", { amount: 5, costCenterId: PADARIA, dueDate: "2026-12-16" }),
    ];
    const picks = dayReportPicks("payable", list, { start: TODAY, end: TODAY }, groups);
    expect(texts(picks)).toEqual([
      "✅ Oficina Sul (1) · R$ 300,00",
      "✅ Padaria Central (1) · R$ 100,00",
      "✅ Sem centro de custo (1) · R$ 999,00",
      "✅ Todos (3) · R$ 1.399,00",
    ]);
    expect(picks.map((p) => p.center)).toEqual([OFICINA, PADARIA, "", null]);
    expect(picks.map((p) => p.items.map((i) => i.id))).toEqual([["b"], ["a"], ["c"], ["a", "b", "c"]]);
  });

  it("um centro só: um botão, com o total", () => {
    const picks = dayReportPicks("payable", [bill("a", { costCenterId: PADARIA }), bill("b", { costCenterId: PADARIA })], { start: TODAY, end: TODAY }, groups);
    expect(texts(picks)).toEqual(["✅ Dar baixa nestes 2 título(s) · R$ 200,00"]);
  });

  it("os botões levam só o relatório e o nº — cabem nos 64 bytes", () => {
    const picks = payablesReportPicks(bills, TODAY);
    const rows = pickButtons(fid(9), picks);
    expect(rows.map((r) => r.map((b) => b.text))).toEqual(picks.map((p) => [p.text]));
    expect(rows.flat().map((b) => parseCallback(b.data))).toEqual([
      { kind: "report", reportId: fid(9), index: 0 },
      { kind: "report", reportId: fid(9), index: 1 },
    ]);
    for (const b of rows.flat()) expect(Buffer.byteLength(b.data)).toBeLessThanOrEqual(64);
  });
});

describe("toque no botão: compara o relatório com o banco de agora", () => {
  // O relatório das 09:06: dois motoristas da Padaria Central vencendo hoje.
  const before = [
    bill("ana", { description: "Motorista Ana", amount: 540, costCenterId: PADARIA }),
    bill("bia", { description: "Motorista Bia", amount: 300, costCenterId: PADARIA }),
    bill("piz", { description: "Motorista Caio", amount: 291, costCenterId: OFICINA }),
  ];
  const padaria = () => dayReportPicks("payable", before, { start: TODAY, end: TODAY }, groups).find((p) => p.center === PADARIA)!;
  const open = (now: Bill[], p: ReportPick = padaria()) => settleFromPick(p, { bills: now, categories, costCenters }, TODAY, AT);
  const items = (r: ReturnType<typeof open>) => (r.kind === "settle" ? r.data.items : []);

  it("nada mudou: os títulos do relatório, todos marcados, e o aviso zerado", () => {
    const r = open(before);
    expect(r.kind).toBe("settle");
    if (r.kind !== "settle") return;
    expect(r.data.title).toBe("Padaria Central · vencem terça, 15/12/2026 (hoje)");
    expect(r.data.items).toEqual([{ id: "ana", on: true }, { id: "bia", on: true }]);
    expect(r.data.report).toEqual({ at: AT, count: 2, total: 840, added: 0, addedTotal: 0, changed: 0, gone: 0 });
    expect(r.data.group).toBe(true);
    expect(r.data.payDate).toBe(TODAY);
  });

  it("título gerado depois do relatório, no mesmo centro e dia: entra 🆕 e DESMARCADO", () => {
    const now = [...before, bill("davi", { description: "Motorista Davi — 1 diária(s)", amount: 200, costCenterId: PADARIA })];
    const r = open(now);
    expect(items(r)).toEqual([
      { id: "ana", on: true },
      { id: "bia", on: true },
      { id: "davi", on: false, tag: "new" },
    ]);
    expect(r.kind === "settle" && r.data.report).toMatchObject({ count: 2, total: 840, added: 1, addedTotal: 200 });
  });

  it("título novo de outro centro, de outro dia ou do outro tipo: não aparece", () => {
    const now = [
      ...before,
      bill("outro-centro", { costCenterId: OFICINA }),
      bill("amanha", { costCenterId: PADARIA, dueDate: "2026-12-16" }),
      bill("receber", { kind: "receivable", costCenterId: PADARIA }),
    ];
    expect(items(open(now)).map((i) => i.id)).toEqual(["ana", "bia"]);
  });

  it("quitado ou excluído depois do relatório: fica de fora e é contado", () => {
    const r = open([paid(before[0]), before[2]]);
    expect(r.kind).toBe("empty");
    const r2 = open([paid(before[0]), before[1], before[2]]);
    expect(items(r2)).toEqual([{ id: "bia", on: true }]);
    expect(r2.kind === "settle" && r2.data.report?.gone).toBe(1);
  });

  it("mudou de valor, de vencimento ou de centro: entra ✏️ e DESMARCADO", () => {
    const partial = { ...before[0], payments: [{ id: "p", date: TODAY, amount: 40 }] };
    expect(items(open([partial, before[1]]))).toEqual([
      { id: "bia", on: true },
      { id: "ana", on: false, tag: "changed" },
    ]);
    const postponed = { ...before[1], dueDate: "2026-12-20" };
    expect(items(open([before[0], postponed]))).toEqual([
      { id: "ana", on: true },
      { id: "bia", on: false, tag: "changed" },
    ]);
    const moved = { ...before[1], costCenterId: OFICINA };
    const r = open([before[0], moved]);
    expect(items(r)).toEqual([
      { id: "ana", on: true },
      { id: "bia", on: false, tag: "changed" },
    ]);
    expect(r.kind === "settle" && r.data.report?.changed).toBe(1);
  });

  it("título que mudou PARA o centro do botão conta como novo", () => {
    const moved = { ...before[2], costCenterId: PADARIA };
    expect(items(open([before[0], before[1], moved]))).toContainEqual({ id: "piz", on: false, tag: "new" });
  });

  it("botão 'Todos' (sem centro) e 'Sem centro de custo'", () => {
    const all = dayReportPicks("payable", before, { start: TODAY, end: TODAY }, groups).at(-1)!;
    expect(all.center).toBeNull();
    const r = open([...before, bill("novo", { amount: 10 })], all);
    expect(r.kind === "settle" && r.data.title).toBe("vencem terça, 15/12/2026 (hoje)");
    expect(items(r).filter((i) => i.on).map((i) => i.id)).toEqual(["ana", "bia", "piz"]);
    expect(items(r).at(-1)).toEqual({ id: "novo", on: false, tag: "new" });

    const noCenter: ReportPick = { text: "x", billKind: "payable", start: TODAY, end: TODAY, center: "", items: [] };
    const r2 = open([bill("solto", { amount: 5 }), ...before], noCenter);
    expect(r2.kind === "settle" && r2.data.title).toBe("Sem centro de custo · vencem terça, 15/12/2026 (hoje)");
    expect(items(r2)).toEqual([{ id: "solto", on: false, tag: "new" }]);
  });

  it("atrasados: o critério é o do dia do relatório — o que venceu depois não entra", () => {
    const late = payablesReportPicks([bill("velho", { dueDate: "2026-12-10" })], TODAY).find((p) => p.start === "")!;
    // Dois dias depois: o título de hoje virou atrasado, mas não estava no botão.
    const twoDaysLater = "2026-12-17";
    const r = settleFromPick(late, { bills: [bill("velho", { dueDate: "2026-12-10" }), bill("hoje")], categories, costCenters }, twoDaysLater, AT);
    expect(r.kind === "settle" && r.data.items).toEqual([{ id: "velho", on: true }]);
    expect(r.kind === "settle" && r.data.title).toBe("vencidos até 14/12/2026");
    // Um atrasado lançado depois (vencimento antigo) é novo.
    const r2 = settleFromPick(late, { bills: [bill("velho", { dueDate: "2026-12-10" }), bill("esquecido", { dueDate: "2026-12-01" })], categories, costCenters }, TODAY, AT);
    expect(r2.kind === "settle" && r2.data.title).toBe("atrasados");
    expect(r2.kind === "settle" && r2.data.items).toEqual([
      { id: "velho", on: true },
      { id: "esquecido", on: false, tag: "new" },
    ]);
  });

  it("muitos títulos: os do relatório primeiro; o que não cabe é avisado", () => {
    const many = Array.from({ length: MAX_ITEMS + 2 }, (_, i) => bill(`m${String(i).padStart(2, "0")}`, { costCenterId: PADARIA }));
    const p = dayReportPicks("payable", many, { start: TODAY, end: TODAY });
    const r = open([...many, bill("zz-novo", { costCenterId: PADARIA })], p[0]);
    expect(r.kind).toBe("settle");
    if (r.kind !== "settle") return;
    expect(r.data.items).toHaveLength(MAX_ITEMS);
    expect(r.data.items.every((i) => i.on)).toBe(true);
    expect(r.data.found).toBe(MAX_ITEMS + 3);
  });

  it("nada gravado no rascunho fica undefined (o Firestore recusaria)", () => {
    const r = open([...before, bill("davi", { amount: 200, costCenterId: PADARIA })]);
    const walk = (v: unknown): void => {
      expect(v).not.toBeUndefined();
      if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
    };
    walk(r);
    walk(padaria());
  });
});
