import { describe, it, expect } from "vitest";
import { describeKept, keptCount, paymentsWithNewAccounts, planAccountChange } from "./account-change";
import type { Account, AccountFee, BillPayment, LinkedFee, Transaction } from "@/types";

const tx = (id: string, extra: Partial<Transaction> = {}): Transaction => ({
  id,
  ownerId: "u1",
  date: "2026-12-30",
  amount: 100,
  type: "expense",
  description: id,
  accountId: "banco-a",
  dedupHash: `h-${id}`,
  createdAt: 0,
  ...extra,
});

const account = (id: string, extra: Partial<Account> = {}): Account => ({
  id,
  ownerId: "u1",
  name: id,
  type: "checking",
  initialBalance: 0,
  currency: "BRL",
  archived: false,
  createdAt: 0,
  ...extra,
});

const fee = (extra: Partial<AccountFee> = {}): AccountFee => ({
  percent: 2,
  fixed: 0,
  onIncome: false,
  onExpense: true,
  onTransfer: false,
  categoryId: null,
  costCenterId: null,
  ...extra,
});

const rule = (accountId: string, extra: Partial<LinkedFee> = {}): LinkedFee => ({
  id: `r-${accountId}`,
  accountId,
  percent: 0,
  fixed: 0.5,
  onIncome: false,
  onExpense: true,
  onTransfer: false,
  categoryId: null,
  costCenterId: null,
  ...extra,
});

// Contas fictícias: duas sem taxa, uma carteira com taxa própria e regra
// vinculada (gasto na "rede"), e a própria "rede".
const ACCOUNTS = [
  account("banco-a"),
  account("banco-b"),
  account("carteira", { fee: fee(), linkedFees: [rule("rede")] }),
  account("rede"),
];

describe("planAccountChange", () => {
  it("move despesas e receitas comuns e guarda a conta antiga", () => {
    const all = [tx("t1"), tx("t2", { type: "income", accountId: "carteira" }), tx("t3")];
    const p = planAccountChange(all, ["t1", "t2"], "banco-b", ACCOUNTS);
    expect(p.moves.map((m) => [m.id, m.from])).toEqual([
      ["t1", "banco-a"],
      ["t2", "carteira"],
    ]);
    // Conta sem taxa nem regra: nada a criar; nada a apagar.
    for (const m of p.moves) expect(m).toMatchObject({ drop: [], fee: null, linked: [], unreconcile: false });
    expect(keptCount(p.kept)).toBe(0);
  });

  it("transferência, taxa automática, extrato do banco e quem já está na conta ficam", () => {
    const all = [
      tx("ok"),
      tx("transf", { type: "transfer", transferAccountId: "banco-b" }),
      tx("taxa", { feeOfId: "outro" }),
      tx("outro", { accountId: "carteira", feeTransactionId: "taxa", feeAmount: 2, feeGross: 100 }),
      tx("cora", { externalId: "cora:ent_1", reconciled: true }),
      tx("ja", { accountId: "banco-b" }),
    ];
    const p = planAccountChange(all, ["ok", "transf", "taxa", "cora", "ja", "sumiu"], "banco-b", ACCOUNTS);
    expect(p.moves.map((m) => m.id)).toEqual(["ok"]);
    expect(p.kept).toEqual({ same: 1, transfer: 1, fee: 1, bank: 1 });
    expect(keptCount(p.kept)).toBe(4);
  });

  it("sai da conta com taxa: a taxa e o gasto vinculado antigos são apagados, nada é criado", () => {
    const all = [
      tx("main", {
        accountId: "carteira",
        feeTransactionId: "taxa",
        feeAmount: 2,
        feeGross: 100,
        linkedFeeTransactionIds: ["vinc", "apagado-antes"],
      }),
      tx("taxa", { accountId: "carteira", amount: 2, feeOfId: "main" }),
      tx("vinc", { accountId: "rede", amount: 0.5, feeOfId: "main" }),
    ];
    const p = planAccountChange(all, ["main"], "banco-a", ACCOUNTS);
    expect(p.moves).toHaveLength(1);
    // Só apaga o que existe (gravar no que sumiu derrubaria o lote).
    expect(p.moves[0]).toMatchObject({ drop: ["taxa", "vinc"], fee: null, linked: [] });
  });

  it("entra na conta com taxa: a taxa dela e o gasto vinculado são calculados pela configuração", () => {
    const p = planAccountChange([tx("t1", { amount: 250 })], ["t1"], "carteira", ACCOUNTS);
    const m = p.moves[0];
    expect(m.fee).toMatchObject({ amount: 5, gross: 250 });
    expect(m.fee!.account.id).toBe("carteira");
    expect(m.linked.map((c) => [c.targetAccount!.id, c.amount])).toEqual([["rede", 0.5]]);
  });

  it("a taxa só vale no tipo de operação marcado na conta", () => {
    // A carteira cobra só em despesa: a receita entra sem taxa nem vinculado.
    const p = planAccountChange([tx("rec", { type: "income" })], ["rec"], "carteira", ACCOUNTS);
    expect(p.moves[0]).toMatchObject({ fee: null, linked: [] });
  });

  it("regra vinculada que aponta para uma conta que não existe mais é ignorada", () => {
    const accounts = [account("banco-a"), account("orfa", { linkedFees: [rule("apagada")] })];
    const p = planAccountChange([tx("t1")], ["t1"], "orfa", accounts);
    expect(p.moves[0].linked).toEqual([]);
  });

  it("taxa escolhida junto com o seu lançamento vai com ele e não conta como 'ficou'", () => {
    const all = [
      tx("main", { accountId: "carteira", feeTransactionId: "taxa", feeAmount: 2, feeGross: 100 }),
      tx("taxa", { accountId: "carteira", amount: 2, feeOfId: "main" }),
    ];
    const p = planAccountChange(all, ["main", "taxa"], "banco-a", ACCOUNTS);
    expect(p.moves.map((m) => m.id)).toEqual(["main"]);
    expect(p.moves[0].drop).toEqual(["taxa"]);
    expect(p.kept.fee).toBe(0);
  });

  it("conciliado na conta antiga volta a pendente; ids repetidos contam uma vez", () => {
    const p = planAccountChange([tx("c", { reconciled: true })], ["c", "c"], "banco-b", ACCOUNTS);
    expect(p.moves).toHaveLength(1);
    expect(p.moves[0].unreconcile).toBe(true);
  });

  it("baixa de título muda de conta como qualquer lançamento", () => {
    const p = planAccountChange([tx("baixa", { billId: "b1", billPaymentId: "p1" })], ["baixa"], "banco-b", ACCOUNTS);
    expect(p.moves.map((m) => m.id)).toEqual(["baixa"]);
  });
});

describe("describeKept", () => {
  it("só os motivos presentes, no singular e no plural", () => {
    expect(describeKept({ same: 0, transfer: 0, fee: 0, bank: 0 })).toBe("");
    expect(describeKept({ same: 1, transfer: 2, fee: 1, bank: 1 })).toBe(
      "1 já estava nela; 2 transferências (troque no Editar); 1 taxa automática (acompanha o lançamento dela); " +
        "1 do extrato do banco (fica na conta do banco)",
    );
    expect(describeKept({ same: 3, transfer: 1, fee: 2, bank: 2 })).toBe(
      "3 já estavam nela; 1 transferência (troque no Editar); 2 taxas automáticas (acompanham o lançamento delas); " +
        "2 do extrato do banco (ficam na conta do banco)",
    );
  });
});

describe("paymentsWithNewAccounts", () => {
  const pay = (id: string, extra: Partial<BillPayment> = {}): BillPayment => ({
    id,
    date: "2026-12-30",
    amount: 50,
    accountId: "banco-a",
    ...extra,
  });

  it("baixas comuns e vinculadas feitas com os lançamentos movidos levam a nova conta", () => {
    const payments = [
      pay("p1", { transactionId: "t1" }),
      pay("p2", { transactionId: "t2", linked: true }),
      pay("p3", { transactionId: "t3" }),
      pay("p4"),
    ];
    const next = paymentsWithNewAccounts(
      payments,
      new Map([
        ["t1", "banco-b"],
        ["t2", "banco-b"],
      ]),
    );
    expect(next!.map((p) => p.accountId)).toEqual(["banco-b", "banco-b", "banco-a", "banco-a"]);
    // Data e valor ficam.
    expect(next![0]).toMatchObject({ date: "2026-12-30", amount: 50 });
  });

  it("nada muda (lançamento de fora ou já na conta): null", () => {
    const payments = [pay("p1", { transactionId: "t1", accountId: "banco-b" }), pay("p2", { transactionId: "t9" })];
    expect(paymentsWithNewAccounts(payments, new Map([["t1", "banco-b"]]))).toBeNull();
  });
});
