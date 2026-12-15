import { describe, it, expect } from "vitest";
import { planLeftovers, planRevert } from "./revert-plan";
import type { Bill, Transaction } from "@/types";

const tx = (id: string, over: Partial<Transaction> = {}): Transaction => ({
  id,
  ownerId: "u",
  date: "2026-12-01",
  amount: 100,
  type: "expense",
  description: id,
  accountId: "a1",
  dedupHash: id,
  createdAt: 0,
  ...over,
});
const bill = (id: string, over: Partial<Bill> = {}): Bill => ({
  id,
  ownerId: "u",
  kind: "payable",
  description: id,
  amount: 100,
  dueDate: "2026-12-10",
  payments: [],
  createdAt: 0,
  ...over,
});

describe("planRevert", () => {
  it("lote de lançamentos: apaga os do lote e as taxas deles, mais nada", () => {
    const plan = planRevert(
      "B1",
      [
        tx("t1", { importBatchId: "B1", feeTransactionId: "fee1", linkedFeeTransactionIds: ["lk1", "sumiu"] }),
        tx("t2", { importBatchId: "B1" }),
        tx("fee1", { feeOfId: "t1" }),
        tx("lk1", { feeOfId: "t1" }),
        tx("t3", { importBatchId: "B2" }),
        tx("t4"),
      ],
      [],
    );
    expect(plan.deleteTransactions.sort()).toEqual(["fee1", "lk1", "t1", "t2"]);
    expect(plan.deleteBills).toEqual([]);
    expect(plan.updateBills).toEqual([]);
    expect(plan.unlinkTransactions).toEqual([]);
  });

  it("lançamento do lote abatido num título: o título perde o pagamento e reabre", () => {
    const plan = planRevert(
      "B1",
      [tx("t1", { importBatchId: "B1", billId: "x", billPaymentId: "p1" }), tx("t9")],
      [
        bill("x", {
          payments: [
            { id: "p1", date: "2026-12-01", amount: 60, transactionId: "t1", linked: true },
            { id: "p2", date: "2026-12-02", amount: 40, transactionId: "t9" },
          ],
        }),
        bill("y", { payments: [{ id: "p3", date: "2026-12-02", amount: 100, transactionId: "t9" }] }),
      ],
    );
    expect(plan.updateBills).toEqual([
      {
        id: "x",
        payments: [{ id: "p2", date: "2026-12-02", amount: 40, transactionId: "t9" }],
        wasPaid: true,
        isPaid: false,
      },
    ]);
  });

  it("lote de títulos: apaga os títulos; o pagamento já feito continua, desligado", () => {
    const plan = planRevert(
      "B1",
      [
        tx("baixa", { billId: "x", billPaymentId: "p1" }),
        tx("abatido", { billId: "x", billPaymentId: "p2" }),
        tx("outro", { billId: "z", billPaymentId: "p9" }),
      ],
      [
        bill("x", {
          importBatchId: "B1",
          payments: [
            { id: "p1", date: "2026-12-01", amount: 50, transactionId: "baixa" },
            { id: "p2", date: "2026-12-01", amount: 50, transactionId: "abatido", linked: true },
          ],
        }),
        bill("w", { importBatchId: "B1" }),
        bill("z"),
      ],
    );
    expect(plan.deleteBills.sort()).toEqual(["w", "x"]);
    expect(plan.deleteTransactions).toEqual([]);
    expect(plan.unlinkTransactions.sort()).toEqual(["abatido", "baixa"]);
    expect(plan.updateBills).toEqual([]);
  });

  it("lote que já não tem nada: plano vazio", () => {
    expect(planRevert("B9", [tx("t1")], [bill("x")])).toEqual({
      deleteTransactions: [],
      deleteBills: [],
      updateBills: [],
      unlinkTransactions: [],
    });
  });
});

describe("planLeftovers", () => {
  it("acha só os lotes desfeitos que ainda têm registros", () => {
    const bills = [
      bill("t1", { importBatchId: "VELHO" }), // títulos que o desfazer antigo deixou
      bill("t2", { importBatchId: "VELHO" }),
      bill("t3"),
    ];
    const txs = [tx("baixa", { billId: "t1", billPaymentId: "p1" }), tx("x", { importBatchId: "OUTRO" })];
    const out = planLeftovers(["VELHO", "LIMPO"], txs, bills);
    expect(Object.keys(out)).toEqual(["VELHO"]);
    expect(out.VELHO.deleteBills.sort()).toEqual(["t1", "t2"]);
    expect(out.VELHO.unlinkTransactions).toEqual(["baixa"]);
    expect(planLeftovers([], txs, bills)).toEqual({});
  });
});
