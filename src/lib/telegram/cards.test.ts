// Botões e textos: o que o Telegram aceita (tamanhos) e o que o dono lê.

import { describe, expect, it } from "vitest";
import { cb, dateLabel, esc, parseCallback, reportCallback, renderDraft, settleDoneCard, type Lookups } from "./cards";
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
const plain = (t: string) => t.replace(/[\u00a0\u202f]/g, " ");
const labels = (kb: Array<Array<{ text: string }>>) => kb.flat().map((b) => plain(b.text));
const sizes = (kb: Array<Array<{ data: string }>>) => kb.flat().map((b) => Buffer.byteLength(b.data));

describe("callback_data", () => {
  it("vai e volta, inclusive argumento com ':'", () => {
    expect(parseCallback(cb(DRAFT, "ok"))).toEqual({ kind: "draft", draftId: DRAFT, op: "ok", arg: "" });
    expect(parseCallback(cb(DRAFT, "v", "cat:abc:2"))).toEqual({ kind: "draft", draftId: DRAFT, op: "v", arg: "cat:abc:2" });
  });

  it("botão de relatório: o relatório guardado e o nº do botão, dentro dos 64 bytes", () => {
    const data = reportCallback(fid(7), 12);
    expect(parseCallback(data)).toEqual({ kind: "report", reportId: fid(7), index: 12 });
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
  });

  it("botão de relatório antigo (só o vencimento) ainda é reconhecido", () => {
    expect(parseCallback("n:p:late")).toEqual({ kind: "open", billKind: "payable", range: "overdue" });
    expect(parseCallback("n:r:2026-12-01:2026-12-05")).toEqual({
      kind: "open", billKind: "receivable", range: { start: "2026-12-01", end: "2026-12-05" },
    });
    expect(parseCallback(`n:p:2026-12-01:2026-12-01:${fid(3)}`)).toEqual({
      kind: "open", billKind: "payable", range: { start: "2026-12-01", end: "2026-12-01" }, costCenterId: fid(3),
    });
    expect(parseCallback("n:p:2026-12-01:2026-12-01:-")).toMatchObject({ costCenterId: "" });
  });

  it("recusa o que não é botão do robô", () => {
    const bad = [
      "", "x", "d:", "d::ok", "n:p", "n:p:hoje:amanha", "n:z:late", "n:p:2026-12-01",
      // Id com "/" leria outro caminho do banco; nº fora do formato.
      "r:", "r:abc", "r:a/b:1", "r:abc:x", "r:abc:123", "r::1", "r:abc:1:2",
    ];
    for (const b of bad) expect(parseCallback(b)).toBeNull();
  });
});

describe("resumo aberto por um botão de relatório", () => {
  const AT = Date.UTC(2026, 11, 15, 12, 6); // 09:06 em Brasília
  const report = (extra: Partial<NonNullable<SettleData["report"]>> = {}) => ({
    at: AT, count: 2, total: 300, added: 0, addedTotal: 0, changed: 0, gone: 0, ...extra,
  });
  const settle = (extra: Partial<SettleData> = {}): SettleData => ({
    kind: "settle", billKind: "payable", title: "Padaria Central · vencem terça, 15/12/2026 (hoje)",
    items: [{ id: "a", on: true }, { id: "b", on: true }],
    payDate: TODAY, accountId: null, amount: null, mode: "auto", group: true, report: report(), ...extra,
  });
  const map = (...list: Bill[]) => new Map(list.map((b) => [b.id!, b]));
  const bills = map(
    bill("a", { description: "Motorista Ana — Loja — 2 diária(s)", amount: 100, accountId: fid(2) }),
    bill("b", { description: "Motorista Bia — Loja — 3 diária(s)", amount: 200, accountId: fid(2) }),
    bill("c", { description: "Motorista Caio — Loja — 1 diária(s)", amount: 200, accountId: fid(2) }),
  );

  it("igual ao relatório: nenhum aviso, o resumo bate com o botão", () => {
    const c = renderDraft(DRAFT, settle(), "main", lookups(), bills);
    expect(c.text).not.toContain("Mudou");
    expect(plain(c.text)).toContain("2 de 2 marcado(s) · <b>R$ 300,00</b>");
  });

  it("título novo: aviso com a hora do relatório, 🆕 na linha e no botão, desmarcado", () => {
    const data = settle({
      items: [{ id: "a", on: true }, { id: "b", on: true }, { id: "c", on: false, tag: "new" }],
      report: report({ added: 1, addedTotal: 200 }),
    });
    const c = renderDraft(DRAFT, data, "main", lookups(), bills);
    const text = plain(c.text);
    expect(text).toContain("⚠️ <b>Mudou desde o relatório das 09:06</b> (2 título(s) · R$ 300,00):");
    expect(text).toContain("🆕 1 entrou depois · R$ 200,00");
    expect(text).toContain("vêm desmarcados");
    expect(text).toContain("⬜ 🆕 Motorista Caio");
    expect(text).toContain("2 de 3 marcado(s) · <b>R$ 300,00</b>");
    expect(labels(c.keyboard)).toContain("✅ Confirmar 2 · R$ 300,00");
    expect(labels(c.keyboard)).toContain("⬜ 🆕 Caio — Loja — 1 diária(s) · R$ 200,00");
  });

  it("alterado e quitado: ✏️ desmarcado; o quitado só é contado; relatório de outro dia mostra a data", () => {
    const data = settle({
      items: [{ id: "a", on: true }, { id: "b", on: false, tag: "changed" }],
      report: report({ at: AT - 86_400_000, count: 3, total: 500, changed: 1, gone: 1 }),
    });
    const text = plain(renderDraft(DRAFT, data, "main", lookups(), bills).text);
    expect(text).toContain("Mudou desde o relatório de 14/12 às 09:06</b> (3 título(s) · R$ 500,00)");
    expect(text).toContain("✏️ 1 mudou de valor, vencimento ou centro");
    expect(text).toContain("✔️ 1 já foi quitado ou excluído: ficou de fora");
    expect(text).toContain("⬜ ✏️ Motorista Bia");
  });

  it("um título só, que mudou: vem desmarcado e com botão para incluir", () => {
    const data = settle({ items: [{ id: "b", on: false, tag: "changed" }], report: report({ count: 1, total: 150, changed: 1 }) });
    const c = renderDraft(DRAFT, data, "main", lookups(), bills);
    expect(plain(c.text)).toContain("0 de 1 marcado(s)");
    expect(labels(c.keyboard).some((l) => l.startsWith("⬜ ✏️"))).toBe(true);
    expect(labels(c.keyboard).some((l) => l.startsWith("✅ Confirmar"))).toBe(false);
    // Marcado: o botão continua lá (dá para desmarcar) e o Confirmar aparece.
    const on = renderDraft(DRAFT, { ...data, items: [{ id: "b", on: true, tag: "changed" }] }, "main", lookups(), bills);
    expect(labels(on.keyboard)).toContain("✅ Confirmar baixa · R$ 200,00");
    expect(labels(on.keyboard).some((l) => l.startsWith("✅ ✏️"))).toBe(true);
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
