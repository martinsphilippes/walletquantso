// Desfazer importação: o que é gravado no banco, e em que ordem.
import { describe, it, expect, vi, beforeEach } from "vitest";

type Ref = { path: string };
type Op = [string, string, Record<string, unknown>?];
const ops: Op[] = [];
let data: Record<string, Record<string, Record<string, unknown>>> = {};
let seq = 0;

vi.mock("./firebase", () => ({ db: {} }));
vi.mock("./firestore", () => ({
  COLLECTIONS: {
    transactions: "transactions",
    bills: "bills",
    rides: "rides",
    importBatches: "importBatches",
    auditLog: "auditLog",
  },
}));
vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, name: string) => ({ name }),
  query: (col: { name: string }) => col,
  where: () => null,
  doc: (a: { name?: string }, name?: string, id?: string): Ref =>
    name ? { path: `${name}/${id}` } : { path: `${a.name}/new${++seq}` },
  getDocs: async (q: { name: string }) => ({
    docs: Object.entries(data[q.name] ?? {}).map(([id, d]) => ({
      id,
      data: () => d,
      ref: { path: `${q.name}/${id}` },
    })),
  }),
  updateDoc: async (ref: Ref, d: Record<string, unknown>) => {
    ops.push(["updateDoc", ref.path, d]);
  },
  writeBatch: () => {
    const mine: Op[] = [];
    return {
      update: (ref: Ref, d: Record<string, unknown>) => mine.push(["update", ref.path, d]),
      delete: (ref: Ref) => mine.push(["delete", ref.path]),
      set: (ref: Ref, d: Record<string, unknown>) => mine.push(["set", ref.path, d]),
      commit: async () => {
        ops.push(...mine);
      },
    };
  },
}));

import { revertImport } from "./import";

beforeEach(() => {
  ops.length = 0;
  seq = 0;
});

describe("revertImport", () => {
  it("importação de títulos: desliga os pagamentos, apaga os títulos, solta as corridas", async () => {
    data = {
      transactions: {
        baixa: { ownerId: "u", billId: "x", billPaymentId: "p1", amount: 50 },
        outro: { ownerId: "u", amount: 10 },
      },
      bills: {
        x: {
          ownerId: "u",
          amount: 100,
          importBatchId: "B1",
          payments: [{ id: "p1", date: "2026-12-01", amount: 50, transactionId: "baixa" }],
        },
        w: { ownerId: "u", amount: 30, importBatchId: "B1", payments: [] },
        z: { ownerId: "u", amount: 30, payments: [] },
      },
      rides: { r1: { ownerId: "u", billId: "x", paidAt: 5 }, r2: { ownerId: "u", billId: "z" } },
    };
    const r = await revertImport("u", "B1");
    expect(r).toEqual({ transactions: 0, bills: 2, reopenedBills: 0, keptPayments: 1 });
    expect(ops.slice(0, 3)).toEqual([
      ["update", "transactions/baixa", { billId: null, billPaymentId: null }],
      ["delete", "bills/x"],
      ["delete", "bills/w"],
    ]);
    expect(ops[3]).toEqual(["updateDoc", "rides/r1", { billId: null, paidAt: null }]);
    expect(ops[4][0]).toBe("update");
    expect(ops[4][1]).toBe("importBatches/B1");
    expect(ops[4][2]).toMatchObject({ status: "reverted" });
    expect(ops[5][1]).toMatch(/^auditLog\//);
    expect(ops[5][2]).toMatchObject({
      action: "import_revert",
      importBatchId: "B1",
      details: { deleted: 2, deletedBills: ["x", "w"], unlinkedTransactions: ["baixa"] },
    });
    expect(ops).toHaveLength(6);
  });

  it("importação de lançamentos: título que usava um deles reabre e a corrida volta a pendente", async () => {
    data = {
      transactions: {
        t1: { ownerId: "u", importBatchId: "B2", amount: 100, billId: "y", billPaymentId: "p1" },
        t2: { ownerId: "u", importBatchId: "B2", amount: 7 },
      },
      bills: {
        y: {
          ownerId: "u",
          amount: 100,
          payments: [{ id: "p1", date: "2026-12-01", amount: 100, transactionId: "t1", linked: true }],
        },
      },
      rides: { r1: { ownerId: "u", billId: "y", paidAt: 9 } },
    };
    const r = await revertImport("u", "B2");
    expect(r).toEqual({ transactions: 2, bills: 0, reopenedBills: 1, keptPayments: 0 });
    expect(ops.slice(0, 4)).toEqual([
      ["update", "bills/y", { payments: [] }],
      ["delete", "transactions/t1"],
      ["delete", "transactions/t2"],
      ["updateDoc", "rides/r1", { paidAt: null }],
    ]);
  });
});
