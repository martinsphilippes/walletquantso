// Botões e textos: o que o Telegram aceita (tamanhos) e o que o dono lê.

import { describe, expect, it } from "vitest";
import {
  cb, dateLabel, dayReportButtons, esc, openCallback, parseCallback, payablesReportButtons, renderDraft, settleDoneCard,
  type Lookups,
} from "./cards";
import type { EntryData, SettleData } from "./draft";
import type { Account, Bill, Category, CostCenter } from "@/types";

const TODAY = "2026-12-15";
/** Ids do Firestore têm 20 caracteres. */
const fid = (n: number) => `Zk3${String(n).padStart(4, "0")}qWeRtYuIoPaSd`;
const DRAFT = "aB3_-xYz";

const bill = (id: string, p: Partial<Bill> = {}): Bill => ({
  ownerId: "o", kind: "payable", description: id, amount: 100, dueDate: TODAY, payments: [], createdAt: 0, ...p, id,
});
const account = (id: string, name: string, extra: Partial<Account> = {}): Account => ({
  ownerId: "o", name, type: "checking", initialBalance: 0, currency: "BRL", archived: false, createdAt: 0, ...extra, id,
});
const category = (id: string, name: string, extra: Partial<Category> = {}): Category => ({
  ownerId: "o", name, kind: "expense", parentId: null, createdAt: 0, ...extra, id,
});
const lookups = (extra: Partial<Lookups> = {}): Lookups => ({
  today: TODAY, accounts: [account(fid(1), "Nubank"), account(fid(2), "Cora")], categories: [], costCenters: [], contacts: [], ...extra,
});
const entry = (extra: Partial<EntryData> = {}): EntryData => ({
  kind: "entry", type: "expense", amount: 35.9, description: "almoço", date: TODAY, accountId: fid(1),
  categoryId: null, costCenterId: null, similarBillId: null, learned: false, ...extra,
});
const plain = (t: string) => t.replace(/[  ]/g, " ");
const labels = (kb: Array<Array<{ text: string }>>) => kb.flat().map((b) => plain(b.text));
const sizes = (kb: Array<Array<{ data: string }>>) => kb.flat().map((b) => Buffer.byteLength(b.data));

describe("callback_data", () => {
  it("vai e volta, inclusive argumento com ':'", () => {
    expect(parseCallback(cb(DRAFT, "ok"))).toEqual({ kind: "draft", draftId: DRAFT, op: "ok", arg: "" });
    expect(parseCallback(cb(DRAFT, "v", "cat:abc:2"))).toEqual({ kind: "draft", draftId: DRAFT, op: "v", arg: "cat:abc:2" });
    expect(parseCallback(openCallback("payable", "overdue"))).toEqual({ kind: "open", billKind: "payable", range: "overdue" });
    expect(parseCallback(openCallback("receivable", { start: "2026-12-01", end: "2026-12-05" }))).toEqual({
      kind: "open", billKind: "receivable", range: { start: "2026-12-01", end: "2026-12-05" },
    });
  });

  it("recusa o que não é botão do robô", () => {
    for (const bad of ["", "x", "d:", "d::ok", "n:p", "n:p:hoje:amanha", "n:z:late", "n:p:2026-12-01"]) {
      expect(parseCallback(bad)).toBeNull();
    }
  });
});

describe("botões dos relatórios", () => {
  const bills = [
    bill("a", { amount: 100 }),
    bill("b", { amount: 50, dueDate: "2026-12-01" }),
    bill("c", { amount: 70, dueDate: "2026-12-02" }),
    bill("pago", { payments: [{ id: "p", date: TODAY, amount: 100 }] }),
    bill("rec", { kind: "receivable" }),
    bill("fut", { dueDate: "2026-12-30" }),
  ];

  it("contas a pagar: um botão para hoje e outro para os atrasados, com quantidade e total", () => {
    const rows = payablesReportButtons(bills, TODAY);
    expect(labels(rows)).toEqual(["✅ Dar baixa: vencem hoje (1) · R$ 100,00", "🔴 Dar baixa: atrasados (2) · R$ 120,00"]);
    expect(payablesReportButtons([bill("fut", { dueDate: "2026-12-30" })], TODAY)).toEqual([]);
  });

  it("/pagar e /receber: botão só quando há título em aberto no período", () => {
    expect(labels(dayReportButtons("payable", bills, { start: "2026-12-01", end: "2026-12-02" }))).toEqual(["✅ Dar baixa nestes 2 título(s)"]);
    expect(dayReportButtons("receivable", bills, { start: "2026-12-01", end: "2026-12-02" })).toEqual([]);
  });
});

describe("botões do /pagar por centro de custo", () => {
  const groups = {
    costCenters: [
      { id: fid(50), ownerId: "o", name: "Rita Chaves", createdAt: 0 },
      { id: fid(51), ownerId: "o", name: "Piaccere Pizzaria", createdAt: 0 },
    ] as CostCenter[],
    categories: [category(fid(60), "Motoristas", { costCenterId: fid(51) })],
  };
  const range = { start: TODAY, end: TODAY };

  it("um botão por centro (maior primeiro, sem centro por último) e um para todos", () => {
    const bills = [
      bill("a", { amount: 100, costCenterId: fid(50) }),
      bill("b", { amount: 300, categoryId: fid(60) }),
      bill("c", { amount: 999 }),
      bill("amanha", { amount: 5, costCenterId: fid(50), dueDate: "2026-12-16" }),
    ];
    const rows = dayReportButtons("payable", bills, range, groups);
    expect(labels(rows)).toEqual([
      "✅ Piaccere Pizzaria (1) · R$ 300,00",
      "✅ Rita Chaves (1) · R$ 100,00",
      "✅ Sem centro de custo (1) · R$ 999,00",
      "✅ Todos (3) · R$ 1.399,00",
    ]);
    expect(rows.flat().map((b) => parseCallback(b.data))).toEqual([
      { kind: "open", billKind: "payable", range, costCenterId: fid(51) },
      { kind: "open", billKind: "payable", range, costCenterId: fid(50) },
      { kind: "open", billKind: "payable", range, costCenterId: "" },
      { kind: "open", billKind: "payable", range },
    ]);
    expect(Math.max(...sizes(rows))).toBeLessThanOrEqual(64);
  });

  it("um centro só: um botão, com o total", () => {
    const rows = dayReportButtons("payable", [bill("a", { costCenterId: fid(50) }), bill("b", { costCenterId: fid(50) })], range, groups);
    expect(labels(rows)).toEqual(["✅ Dar baixa nestes 2 título(s) · R$ 200,00"]);
  });
});

describe("resumo do lançamento", () => {
  it("sem conta: a primeira tela é a escolha da conta (arquivada não aparece)", () => {
    const lk = lookups({ accounts: [account(fid(1), "Nubank"), account(fid(2), "Antiga", { archived: true })] });
    const c = renderDraft(DRAFT, entry({ accountId: null }), "main", lk, new Map());
    expect(labels(c.keyboard)).toEqual(["Nubank", "❌ Cancelar"]);
  });

  it("com conta: mostra valor, conta e os botões de ajuste", () => {
    const c = renderDraft(DRAFT, entry(), "main", lookups(), new Map());
    expect(plain(c.text)).toContain("R$ 35,90");
    expect(c.text).toContain("Nubank");
    expect(labels(c.keyboard)).toContain("✅ Confirmar");
    expect(labels(c.keyboard)).toContain("↔️ É receita");
  });

  it("texto do usuário não vira formatação do Telegram", () => {
    const c = renderDraft(DRAFT, entry({ description: "<b>x</b> & cia" }), "main", lookups(), new Map());
    expect(c.text).toContain("&lt;b&gt;x&lt;/b&gt; &amp; cia");
    expect(esc(`a<b>"c"&`)).toBe(`a&lt;b&gt;"c"&amp;`);
  });

  it("título parecido em aberto oferece a baixa; quitado, não", () => {
    const open = bill(fid(9), { description: "Energia", amount: 320 });
    const withOpen = renderDraft(DRAFT, entry({ similarBillId: fid(9) }), "main", lookups(), new Map([[fid(9), open]]));
    expect(labels(withOpen.keyboard)).toContain("🧾 É a baixa do título");
    const paid = { ...open, payments: [{ id: "p", date: TODAY, amount: 320 }] };
    const withPaid = renderDraft(DRAFT, entry({ similarBillId: fid(9) }), "main", lookups(), new Map([[fid(9), paid]]));
    expect(labels(withPaid.keyboard)).not.toContain("🧾 É a baixa do título");
  });

  it("categorias: um centro só vai direto à lista; vários, escolhe o centro antes", () => {
    const one = lookups({ categories: [category(fid(10), "Alimentação", { costCenterId: fid(50) }), category(fid(11), "Vendas", { kind: "income" })] });
    expect(labels(renderDraft(DRAFT, entry(), "cat", one, new Map()).keyboard)).toEqual(["Alimentação", "🚫 Sem categoria", "⬅️ Voltar"]);

    const centers: CostCenter[] = [{ id: fid(50), ownerId: "o", name: "Casa", createdAt: 0 } as CostCenter];
    const two = lookups({
      costCenters: centers,
      categories: [category(fid(10), "Alimentação", { costCenterId: fid(50) }), category(fid(12), "Avulsos")],
    });
    expect(labels(renderDraft(DRAFT, entry(), "cat", two, new Map()).keyboard)).toEqual([
      "🏢 Casa", "🏢 Sem centro de custo", "🚫 Sem categoria", "⬅️ Voltar",
    ]);
  });

  it("muitas categorias: pagina, e nenhum botão passa de 64 bytes", () => {
    const categories = Array.from({ length: 60 }, (_, i) => category(fid(100 + i), `Categoria ${String(i).padStart(2, "0")}`, { costCenterId: fid(50) }));
    const lk = lookups({ categories });
    const first = renderDraft(DRAFT, entry(), "cat", lk, new Map());
    expect(labels(first.keyboard).filter((t) => t.startsWith("Categoria"))).toHaveLength(24);
    expect(labels(first.keyboard)).toContain("Mais ▶️");
    expect(labels(first.keyboard)).not.toContain("◀️ Anteriores");
    const last = renderDraft(DRAFT, entry(), `cat:${fid(50)}:2`, lk, new Map());
    expect(labels(last.keyboard).filter((t) => t.startsWith("Categoria"))).toHaveLength(12);
    expect(labels(last.keyboard)).toContain("◀️ Anteriores");
    expect(labels(last.keyboard)).not.toContain("Mais ▶️");
    for (const kb of [first.keyboard, last.keyboard, renderDraft(DRAFT, entry(), "acc", lk, new Map()).keyboard]) {
      expect(Math.max(...sizes(kb))).toBeLessThanOrEqual(64);
    }
  });
});

describe("resumo da baixa", () => {
  const settle = (ids: string[], extra: Partial<SettleData> = {}): SettleData => ({
    kind: "settle", billKind: "payable", title: "vencem hoje", items: ids.map((id) => ({ id, on: true })),
    payDate: TODAY, accountId: null, amount: null, mode: "auto", ...extra,
  });

  it("título sem conta: o resumo avisa e o aviso some ao escolher a conta", () => {
    const bills = new Map([[fid(1), bill(fid(1), { description: "Aluguel" })]]);
    const c = renderDraft(DRAFT, settle([fid(1)]), "main", lookups(), bills);
    expect(c.text).toContain("toque em <b>Conta</b>");
    const ok = renderDraft(DRAFT, settle([fid(1)], { accountId: fid(1) }), "main", lookups(), bills);
    expect(ok.text).not.toContain("toque em <b>Conta</b>");
    expect(ok.text).toContain("Nubank");
    expect(labels(ok.keyboard)[0]).toBe("✅ Confirmar baixa · R$ 100,00");
  });

  it("tela de conta: lista as contas e deixa voltar à conta de cada título", () => {
    const bills = new Map([[fid(1), bill(fid(1), { accountId: fid(2) })], [fid(3), bill(fid(3))]]);
    const c = renderDraft(DRAFT, settle([fid(1), fid(3)]), "acc", lookups(), bills);
    expect(labels(c.keyboard)).toEqual(["↩️ A conta de cada título", "Cora", "Nubank", "⬅️ Voltar"]);
  });

  it("30 títulos com nomes longos cabem numa mensagem, com botões válidos", () => {
    const list = Array.from({ length: 30 }, (_, i) =>
      bill(fid(i), { description: `Fornecedor <especial> & associados de materiais de construção nº ${i}`, amount: 1234.56 + i, accountId: fid(1) }),
    );
    const c = renderDraft(DRAFT, settle(list.map((b) => b.id!), { found: 45 }), "main", lookups(), new Map(list.map((b) => [b.id!, b])));
    expect(c.text.length).toBeLessThanOrEqual(4096);
    expect(c.text).toContain("30 de 45");
    expect(c.keyboard.flat().length).toBeLessThanOrEqual(100);
    expect(Math.max(...sizes(c.keyboard))).toBeLessThanOrEqual(64);
    expect(c.text).not.toContain("<especial>");
  });

  it("comprovante: mostra o que foi baixado e o que foi pulado; Desfazer só se gravou algo", () => {
    const done = settleDoneCard(DRAFT, {
      billKind: "payable",
      done: [{ description: "Aluguel", amount: 100, date: TODAY, accountName: "Cora", left: 0, fee: 0 }],
      skipped: [{ description: "Internet", reason: "já estava quitado" }],
    }, TODAY);
    expect(done.text).toContain("Aluguel");
    expect(done.text).toContain("já estava quitado");
    expect(labels(done.keyboard)).toEqual(["↩️ Desfazer"]);
    const none = settleDoneCard(DRAFT, { billKind: "payable", done: [], skipped: [{ description: "Internet", reason: "já estava quitado" }] }, TODAY);
    expect(none.keyboard).toEqual([]);
  });
});

describe("dateLabel", () => {
  it("hoje, ontem e amanhã por extenso; o resto com a data", () => {
    expect(dateLabel(TODAY, TODAY)).toContain("hoje");
    expect(dateLabel("2026-12-14", TODAY)).toContain("ontem");
    expect(dateLabel("2026-12-16", TODAY)).toContain("amanhã");
    expect(dateLabel("2026-11-02", TODAY)).toBe("02/11/2026");
  });
});
