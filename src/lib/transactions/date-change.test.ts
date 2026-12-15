import { describe, it, expect } from "vitest";
import { paymentsWithNewDates, planDateChange } from "./date-change";
import type { BillPayment, Transaction } from "@/types";

const tx = (id: string, date: string, extra: Partial<Transaction> = {}): Transaction => ({
  id,
  ownerId: "u1",
  date,
  amount: 100,
  type: "expense",
  description: id,
  accountId: "a1",
  dedupHash: `h-${id}`,
  createdAt: 0,
  ...extra,
});

describe("planDateChange", () => {
  it("leva os escolhidos para a nova data e guarda a data antiga", () => {
    const all = [tx("t1", "2026-12-08"), tx("t2", "2026-12-05"), tx("t3", "2026-12-01")];
    const p = planDateChange(all, ["t1", "t2"], "2026-12-10");
    expect([...p.writes]).toEqual([
      ["t1", "2026-12-10"],
      ["t2", "2026-12-10"],
    ]);
    expect(p.before).toEqual([
      { id: "t1", date: "2026-12-08" },
      { id: "t2", date: "2026-12-05" },
    ]);
    expect(p.unchanged).toBe(0);
  });

  it("a taxa da conta e os gastos vinculados vão junto", () => {
    const all = [
      tx("main", "2026-12-08", { feeTransactionId: "fee", linkedFeeTransactionIds: ["lk1", "lk2"] }),
      tx("fee", "2026-12-08", { feeOfId: "main" }),
      tx("lk1", "2026-12-08", { feeOfId: "main" }),
      tx("lk2", "2026-12-08", { feeOfId: "main" }),
    ];
    const p = planDateChange(all, ["main"], "2026-12-10");
    expect(new Set(p.writes.keys())).toEqual(new Set(["main", "fee", "lk1", "lk2"]));
    // Só o escolhido conta na auditoria; os que vão junto seguem ele.
    expect(p.before).toEqual([{ id: "main", date: "2026-12-08" }]);
  });

  it("taxa ou vinculado que não existe mais fica de fora", () => {
    const all = [tx("main", "2026-12-08", { feeTransactionId: "gone", linkedFeeTransactionIds: ["gone2"] })];
    const p = planDateChange(all, ["main"], "2026-12-10");
    expect([...p.writes.keys()]).toEqual(["main"]);
  });

  it("quem já está na data não é gravado; id desconhecido é ignorado", () => {
    const all = [tx("t1", "2026-12-10"), tx("t2", "2026-12-08")];
    const p = planDateChange(all, ["t1", "t2", "sumiu"], "2026-12-10");
    expect([...p.writes.keys()]).toEqual(["t2"]);
    expect(p.unchanged).toBe(1);
    expect(p.before).toHaveLength(1);
  });

  it("taxa escolhida junto com o principal é gravada uma vez só", () => {
    const all = [
      tx("main", "2026-12-08", { feeTransactionId: "fee" }),
      tx("fee", "2026-12-08", { feeOfId: "main" }),
    ];
    const p = planDateChange(all, ["main", "fee", "main"], "2026-12-10");
    expect(p.writes.size).toBe(2);
    expect(p.before).toHaveLength(2);
  });
});

describe("paymentsWithNewDates", () => {
  const pay = (id: string, date: string, extra: Partial<BillPayment> = {}): BillPayment => ({
    id,
    date,
    amount: 730,
    accountId: "a1",
    ...extra,
  });

  it("baixa comum e baixa vinculada levam a nova data; valor e conta ficam", () => {
    const payments = [
      pay("p1", "2026-12-08", { transactionId: "t1" }),
      pay("p2", "2026-12-08", { transactionId: "t2", linked: true }),
      pay("p3", "2026-12-01", { transactionId: "outro" }),
      pay("p4", "2026-11-01"),
    ];
    const next = paymentsWithNewDates(payments, new Map([["t1", "2026-12-10"], ["t2", "2026-12-10"]]));
    expect(next).not.toBeNull();
    expect(next!.map((p) => p.date)).toEqual(["2026-12-10", "2026-12-10", "2026-12-01", "2026-11-01"]);
    expect(next![0]).toEqual({ ...payments[0], date: "2026-12-10" });
    expect(next![1].linked).toBe(true);
    expect(next![1].amount).toBe(730);
  });

  it("nada muda: devolve null", () => {
    const payments = [pay("p1", "2026-12-10", { transactionId: "t1" }), pay("p2", "2026-12-01")];
    expect(paymentsWithNewDates(payments, new Map([["t1", "2026-12-10"]]))).toBeNull();
    expect(paymentsWithNewDates(payments, new Map())).toBeNull();
  });
});
