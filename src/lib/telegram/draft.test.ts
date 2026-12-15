// O que cada botão muda no rascunho e o que a confirmação vai gravar.

import { describe, expect, it } from "vitest";
import { accountScope, applyAnswer, applyOp, planSelected, settlePlan, type EntryData, type SettleData } from "./draft";
import type { Bill, Category } from "@/types";

const TODAY = "2026-12-15";

const bill = (id: string, p: Partial<Bill> = {}): Bill => ({
  ownerId: "o", kind: "payable", description: id, amount: 100, dueDate: TODAY, payments: [], createdAt: 0, ...p, id,
});
const map = (...bills: Bill[]) => new Map(bills.map((b) => [b.id!, b]));
const settle = (ids: string[], extra: Partial<SettleData> = {}): SettleData => ({
  kind: "settle", billKind: "payable", title: "t", items: ids.map((id) => ({ id, on: true })),
  payDate: TODAY, accountId: null, amount: null, mode: "auto", ...extra,
});
const entry = (extra: Partial<EntryData> = {}): EntryData => ({
  kind: "entry", type: "expense", amount: 35, description: "almoço", date: TODAY, accountId: "nu",
  categoryId: null, costCenterId: null, similarBillId: null, learned: false, ...extra,
});
const ctx = { today: TODAY, categories: [] as Category[] };

describe("settlePlan", () => {
  it("baixa o que está em aberto, na conta do título, quitando", () => {
    const b = bill("a", { amount: 300, accountId: "cora", payments: [{ id: "p", date: TODAY, amount: 100 }] });
    const [l] = settlePlan(settle(["a"]), map(b), TODAY);
    expect(l).toMatchObject({ open: 200, pay: 200, settle: true, accountId: "cora", date: TODAY, state: "ok" });
  });

  it("valor digitado menor que o aberto é parcial; 'quitar' fecha pelo valor pago", () => {
    const b = map(bill("a", { amount: 500, accountId: "cora" }));
    expect(settlePlan(settle(["a"], { amount: 200 }), b, TODAY)[0]).toMatchObject({ pay: 200, settle: false });
    expect(settlePlan(settle(["a"], { amount: 200, mode: "settle" }), b, TODAY)[0]).toMatchObject({ pay: 200, settle: true });
    // Valor igual ou maior que o aberto quita; "manter o resto" não quita.
    expect(settlePlan(settle(["a"], { amount: 500 }), b, TODAY)[0].settle).toBe(true);
    expect(settlePlan(settle(["a"], { amount: 520, mode: "partial" }), b, TODAY)[0]).toMatchObject({ pay: 520, settle: false });
  });

  it("valor digitado não se aplica quando há mais de um título marcado", () => {
    const b = map(bill("a", { amount: 500, accountId: "c" }), bill("b", { amount: 80, accountId: "c" }));
    const plan = settlePlan(settle(["a", "b"], { amount: 200 }), b, TODAY);
    expect(plan.map((l) => l.pay)).toEqual([500, 80]);
    expect(plan.every((l) => l.settle)).toBe(true);
  });

  it("conta escolhida: só preenche quem não tem — ou vale para todos, se pedido", () => {
    const b = map(bill("a", { accountId: "cora" }), bill("b"));
    expect(settlePlan(settle(["a", "b"]), b, TODAY).map((l) => l.state)).toEqual(["ok", "noaccount"]);
    expect(settlePlan(settle(["a", "b"], { accountId: "nu" }), b, TODAY).map((l) => l.accountId)).toEqual(["cora", "nu"]);
    expect(settlePlan(settle(["a", "b"], { accountId: "nu", accountScope: "all" }), b, TODAY).map((l) => l.accountId)).toEqual(["nu", "nu"]);
  });

  it("todos com conta: escolher outra é trocar — vale para todos", () => {
    const b = map(bill("a", { accountId: "cora" }), bill("b", { accountId: "cora" }));
    const data = settle(["a", "b"], { accountId: "nu" });
    expect(accountScope(data, b)).toBe("all");
    expect(settlePlan(data, b, TODAY).map((l) => l.accountId)).toEqual(["nu", "nu"]);
    // Título sem conta mas desmarcado não muda a regra.
    const c = map(bill("a", { accountId: "cora" }), bill("b"));
    const off = { ...data, items: [{ id: "a", on: true }, { id: "b", on: false }] };
    expect(accountScope(off, c)).toBe("all");
  });

  it("'cada um no seu vencimento': atrasado usa o vencimento; futuro usa hoje", () => {
    const b = map(bill("late", { dueDate: "2026-12-01", accountId: "c" }), bill("fut", { dueDate: "2026-12-30", accountId: "c" }));
    const plan = settlePlan(settle(["late", "fut"], { payDate: "due" }), b, TODAY);
    expect(plan.map((l) => l.date)).toEqual(["2026-12-01", TODAY]);
  });

  it("título quitado ou excluído no meio do caminho não entra na gravação", () => {
    const paid = bill("paid", { accountId: "c", payments: [{ id: "p", date: TODAY, amount: 100 }] });
    const plan = settlePlan(settle(["paid", "gone", "ok"]), map(paid, bill("ok", { accountId: "c" })), TODAY);
    expect(plan.map((l) => l.state)).toEqual(["paid", "gone", "ok"]);
    expect(planSelected(plan).map((l) => l.id)).toEqual(["ok"]);
  });

  it("desmarcado não entra", () => {
    const data = settle(["a", "b"]);
    data.items[1].on = false;
    const plan = settlePlan(data, map(bill("a", { accountId: "c" }), bill("b", { accountId: "c" })), TODAY);
    expect(planSelected(plan).map((l) => l.id)).toEqual(["a"]);
  });
});

describe("applyOp — baixa", () => {
  it("marca/desmarca um, todos e nenhum; índice inválido não muda nada", () => {
    const d = settle(["a", "b"]);
    const one = applyOp(d, "main", "g", "1", ctx).data as SettleData;
    expect(one.items.map((i) => i.on)).toEqual([true, false]);
    expect((applyOp(one, "main", "ga", "", ctx).data as SettleData).items.every((i) => i.on)).toBe(true);
    expect((applyOp(d, "main", "gn", "", ctx).data as SettleData).items.some((i) => i.on)).toBe(false);
    expect(applyOp(d, "main", "g", "9", ctx).data).toBe(d);
    expect(applyOp(d, "main", "g", "x", ctx).data).toBe(d);
    // O rascunho original não é alterado.
    expect(d.items.map((i) => i.on)).toEqual([true, true]);
  });

  it("datas rápidas, vencimento de cada um e data digitada", () => {
    const d = settle(["a"]);
    expect((applyOp(d, "date", "dt", "y", ctx).data as SettleData).payDate).toBe("2026-12-14");
    expect((applyOp(d, "date", "dt", "a", ctx).data as SettleData).payDate).toBe("2026-12-13");
    expect((applyOp(d, "date", "dt", "due", ctx).data as SettleData).payDate).toBe("due");
    expect(applyOp(d, "date", "dt", "ask", ctx).ask).toBe("date");
    expect(applyOp(d, "date", "dt", "y", ctx).view).toBe("main");
  });

  it("conta: escolher, voltar à de cada título e mudar o alcance", () => {
    const d = settle(["a"], { accountId: "nu", accountScope: "all" });
    const back = applyOp(d, "acc", "a", "-", ctx).data as SettleData;
    expect(back.accountId).toBeNull();
    expect(back.accountScope).toBeUndefined();
    expect((applyOp(settle(["a"]), "acc", "a", "cora", ctx).data as SettleData).accountId).toBe("cora");
    expect((applyOp(d, "main", "sc", "m", ctx).data as SettleData).accountScope).toBe("missing");
  });

  it("valor: pergunta, volta ao aberto e alterna parcial/quitar", () => {
    const d = settle(["a"], { amount: 200 });
    expect(applyOp(d, "main", "am", "", ctx).ask).toBe("amount");
    expect(applyOp(d, "main", "am0", "", ctx).data).toMatchObject({ amount: null, mode: "auto" });
    expect(applyOp(d, "main", "st", "s", ctx).data).toMatchObject({ mode: "settle" });
    expect(applyOp(d, "main", "st", "p", ctx).data).toMatchObject({ mode: "partial" });
  });

  it("confirmar, cancelar e desfazer só sinalizam — quem grava é o servidor", () => {
    const d = settle(["a"]);
    expect(applyOp(d, "main", "ok", "", ctx)).toMatchObject({ action: "commit", data: d });
    expect(applyOp(d, "main", "x", "", ctx).action).toBe("cancel");
    expect(applyOp(d, "main", "un", "", ctx).action).toBe("undo");
    expect(applyOp(d, "main", "zz", "", ctx)).toEqual({ data: d, view: "main" });
  });
});

describe("applyOp — lançamento", () => {
  const cat = (id: string, extra: Partial<Category> = {}): Category => ({
    ownerId: "o", name: id, kind: "expense", parentId: null, createdAt: 0, ...extra, id,
  });
  const categories = [cat("alim", { costCenterId: "casa" }), cat("rest", { parentId: "alim" }), cat("transp", { costCenterId: "casa" })];

  it("categoria com subcategorias abre a lista; a subcategoria herda o centro de custo", () => {
    const top = applyOp(entry(), "cat", "c", "alim", { today: TODAY, categories });
    expect(top.view).toBe("sub:alim");
    expect(top.data).toMatchObject({ categoryId: "alim", costCenterId: "casa" });
    const sub = applyOp(top.data, top.view, "c", "rest", { today: TODAY, categories });
    expect(sub.view).toBe("main");
    expect(sub.data).toMatchObject({ categoryId: "rest", costCenterId: "casa" });
  });

  it("categoria sem subcategorias volta direto ao resumo; inexistente avisa", () => {
    expect(applyOp(entry(), "cat", "c", "transp", { today: TODAY, categories }).view).toBe("main");
    const missing = applyOp(entry(), "cat", "c", "sumiu", { today: TODAY, categories });
    expect(missing.alert).toContain("não encontrada");
    expect(missing.data).toMatchObject({ categoryId: null });
  });

  it("trocar despesa↔receita limpa a categoria (ela é por tipo)", () => {
    const d = entry({ categoryId: "alim", costCenterId: "casa", similarBillId: "b", learned: true });
    expect(applyOp(d, "main", "ty", "", ctx).data).toMatchObject({
      type: "income", categoryId: null, costCenterId: null, similarBillId: null, learned: false,
    });
  });

  it("conta, data e perguntas", () => {
    expect(applyOp(entry({ accountId: null }), "acc", "a", "cora", ctx)).toMatchObject({ view: "main", data: { accountId: "cora" } });
    expect(applyOp(entry(), "date", "dt", "y", ctx).data).toMatchObject({ date: "2026-12-14" });
    // "Cada um no seu vencimento" não existe no lançamento.
    expect(applyOp(entry(), "date", "dt", "due", ctx).data).toMatchObject({ date: TODAY });
    expect(applyOp(entry(), "main", "ds", "", ctx).ask).toBe("description");
    expect(applyOp(entry(), "main", "am", "", ctx).ask).toBe("amount");
  });
});

describe("applyAnswer", () => {
  it("data digitada", () => {
    expect(applyAnswer(settle(["a"]), "date", "ontem", TODAY).data).toMatchObject({ payDate: "2026-12-14" });
    expect(applyAnswer(entry(), "date", "10/12", TODAY).data).toMatchObject({ date: "2026-12-10" });
    expect(applyAnswer(entry(), "date", "qualquer coisa", TODAY).error).toContain("Não entendi a data");
  });

  it("valor digitado: formato brasileiro; zero e texto são recusados", () => {
    expect(applyAnswer(entry(), "amount", "1.234,56", TODAY).data).toMatchObject({ amount: 1234.56 });
    expect(applyAnswer(settle(["a"], { mode: "settle" }), "amount", "200", TODAY).data).toMatchObject({ amount: 200, mode: "auto" });
    expect(applyAnswer(entry(), "amount", "0", TODAY).error).toContain("Não entendi o valor");
    expect(applyAnswer(entry(), "amount", "abc", TODAY).error).toBeTruthy();
  });

  it("descrição digitada (só no lançamento), limitada a 200 caracteres", () => {
    const r = applyAnswer(entry({ learned: true }), "description", `  ${"x".repeat(300)}  `, TODAY).data as EntryData;
    expect(r.description).toHaveLength(200);
    expect(r.learned).toBe(false);
    const s = settle(["a"]);
    expect(applyAnswer(s, "description", "novo", TODAY).data).toBe(s);
  });
});
