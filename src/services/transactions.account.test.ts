// Troca de conta em massa: o que é gravado no banco (lançamentos, taxas,
// baixas dos títulos e auditoria).
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Account, Transaction } from "@/types";

type Ref = { path: string; id: string };
type Op = [string, string, Record<string, unknown>?];
const ops: Op[] = [];
const audits: Record<string, unknown>[] = [];
let commits = 0;
let data: Record<string, Record<string, Record<string, unknown>>> = {};
let seq = 0;

vi.mock("./firebase", () => ({ db: {} }));
vi.mock("./firestore", () => ({
  COLLECTIONS: { transactions: "transactions", bills: "bills", accounts: "accounts" },
  appendAudit: async (e: Record<string, unknown>) => {
    audits.push(e);
    return "audit1";
  },
}));
vi.mock("./drivers", () => ({ setRidesBillState: async () => {} }));
vi.mock("./live-store", () => ({
  liveList: async (name: string) => Object.entries(data[name] ?? {}).map(([id, d]) => ({ id, ...d })),
}));
vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, name: string) => ({ name }),
  query: (col: { name: string }) => col,
  where: () => null,
  doc: (a: { name?: string }, name?: string, id?: string): Ref => {
    if (name) return { path: `${name}/${id}`, id: id! };
    const nid = `new${++seq}`;
    return { path: `${a.name}/${nid}`, id: nid };
  },
  getDocs: async (q: { name: string }) => ({
    docs: Object.entries(data[q.name] ?? {}).map(([id, d]) => ({ id, data: () => d })),
  }),
  getDoc: async (ref: Ref) => {
    const [col, id] = ref.path.split("/");
    const d = data[col]?.[id];
    return { exists: () => !!d, data: () => d };
  },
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
        commits++;
        ops.push(...mine);
      },
    };
  },
}));

import { bulkSetTransactionAccount } from "./transactions";

const tx = (id: string, extra: Partial<Transaction> = {}): Transaction => ({
  id,
  ownerId: "u",
  date: "2026-12-30",
  amount: 100,
  type: "expense",
  description: `Compra ${id}`,
  accountId: "banco-a",
  dedupHash: `h-${id}`,
  createdAt: 0,
  ...extra,
});

const account = (id: string, extra: Partial<Account> = {}): Record<string, unknown> => ({
  ownerId: "u",
  name: id === "carteira" ? "Carteira Digital" : id,
  type: "checking",
  initialBalance: 0,
  currency: "BRL",
  archived: false,
  createdAt: 0,
  ...extra,
});

const ACCOUNTS = {
  "banco-a": account("banco-a"),
  "banco-b": account("banco-b"),
  carteira: account("carteira", {
    fee: { percent: 2, fixed: 0, onIncome: false, onExpense: true, onTransfer: false, categoryId: null, costCenterId: null },
    linkedFees: [
      { id: "r1", accountId: "rede", percent: 0, fixed: 0.5, onIncome: false, onExpense: true, onTransfer: false, categoryId: null, costCenterId: null },
    ],
  }),
  rede: account("rede"),
};

beforeEach(() => {
  ops.length = 0;
  audits.length = 0;
  commits = 0;
  seq = 0;
  data = { accounts: { ...ACCOUNTS }, bills: {} };
});

describe("bulkSetTransactionAccount", () => {
  it("move despesas comuns, desfaz a conciliação e guarda as contas antigas na auditoria", async () => {
    const all = [
      tx("t1"),
      tx("t2", { reconciled: true }),
      tx("tr", { type: "transfer", transferAccountId: "banco-b" }),
      tx("cora", { externalId: "cora:ent_9" }),
    ];
    const r = await bulkSetTransactionAccount("u", ["t1", "t2", "tr", "cora"], "banco-b", all);
    expect(ops).toEqual([
      ["update", "transactions/t1", { accountId: "banco-b" }],
      ["update", "transactions/t2", { accountId: "banco-b", reconciled: false }],
    ]);
    expect(r).toEqual({
      moved: 2,
      kept: { same: 0, transfer: 1, fee: 0, bank: 1 },
      unreconciled: 1,
      feesRemoved: 0,
      feesCreated: 0,
      bills: 0,
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      ownerId: "u",
      action: "manual_update",
      details: {
        bulk: true,
        count: 2,
        patch: { accountId: "banco-b" },
        before: [
          { id: "t1", accountId: "banco-a" },
          { id: "t2", accountId: "banco-a" },
        ],
      },
    });
  });

  it("sai da conta com taxa: apaga a taxa e o vinculado e limpa os campos de taxa, no mesmo lote", async () => {
    const all = [
      tx("main", {
        accountId: "carteira",
        feeTransactionId: "taxa",
        feeAmount: 2,
        feeGross: 100,
        linkedFeeTransactionIds: ["vinc"],
      }),
      tx("taxa", { accountId: "carteira", amount: 2, feeOfId: "main" }),
      tx("vinc", { accountId: "rede", amount: 0.5, feeOfId: "main" }),
    ];
    const r = await bulkSetTransactionAccount("u", ["main"], "banco-a", all);
    expect(commits).toBe(1);
    expect(ops).toEqual([
      ["delete", "transactions/taxa"],
      ["delete", "transactions/vinc"],
      [
        "update",
        "transactions/main",
        { accountId: "banco-a", feeTransactionId: null, feeAmount: null, feeGross: null, linkedFeeTransactionIds: [] },
      ],
    ]);
    expect(r).toMatchObject({ moved: 1, feesRemoved: 2, feesCreated: 0 });
  });

  it("entra na conta com taxa: cria a taxa dela e o gasto vinculado, ligados ao lançamento", async () => {
    const r = await bulkSetTransactionAccount("u", ["t1"], "carteira", [tx("t1", { amount: 250 })]);
    const [fee, linked, main] = ops;
    expect(fee).toEqual([
      "set",
      "transactions/new1",
      expect.objectContaining({ accountId: "carteira", amount: 5, type: "expense", feeOfId: "t1", date: "2026-12-30" }),
    ]);
    expect(linked).toEqual([
      "set",
      "transactions/new2",
      expect.objectContaining({ accountId: "rede", amount: 0.5, type: "expense", feeOfId: "t1" }),
    ]);
    expect(main).toEqual([
      "update",
      "transactions/t1",
      { accountId: "carteira", feeTransactionId: "new1", feeAmount: 5, feeGross: 250, linkedFeeTransactionIds: ["new2"] },
    ]);
    expect(r).toMatchObject({ moved: 1, feesRemoved: 0, feesCreated: 2 });
  });

  it("a baixa do título feita com o lançamento passa a mostrar a nova conta", async () => {
    data.bills = {
      b1: {
        ownerId: "u",
        amount: 100,
        payments: [
          { id: "p1", date: "2026-12-30", amount: 100, accountId: "banco-a", transactionId: "t1" },
        ],
      },
      b2: {
        ownerId: "u",
        amount: 50,
        payments: [{ id: "p2", date: "2026-12-29", amount: 50, accountId: "banco-a", transactionId: "outro" }],
      },
    };
    const r = await bulkSetTransactionAccount("u", ["t1"], "banco-b", [tx("t1", { billId: "b1", billPaymentId: "p1" })]);
    expect(ops).toContainEqual([
      "updateDoc",
      "bills/b1",
      { payments: [{ id: "p1", date: "2026-12-30", amount: 100, accountId: "banco-b", transactionId: "t1" }] },
    ]);
    expect(ops.some(([, path]) => path === "bills/b2")).toBe(false);
    expect(r.bills).toBe(1);
  });

  it("nada a mover: não grava nem audita", async () => {
    const r = await bulkSetTransactionAccount("u", ["t1"], "banco-a", [tx("t1")]);
    expect(ops).toEqual([]);
    expect(commits).toBe(0);
    expect(audits).toEqual([]);
    expect(r).toMatchObject({ moved: 0, kept: { same: 1, transfer: 0, fee: 0, bank: 0 } });
  });

  it("conta de destino que não existe: erro e nada gravado", async () => {
    await expect(bulkSetTransactionAccount("u", ["t1"], "sumiu", [tx("t1")])).rejects.toThrow(
      "Conta de destino não encontrada.",
    );
    expect(ops).toEqual([]);
  });

  it("lotes de até 400 operações, sem separar um lançamento das taxas dele", async () => {
    const simple = Array.from({ length: 399 }, (_, i) => tx(`s${i}`));
    const all = [
      ...simple,
      tx("main", { accountId: "carteira", feeTransactionId: "taxa", feeAmount: 2, feeGross: 100 }),
      tx("taxa", { accountId: "carteira", amount: 2, feeOfId: "main" }),
    ];
    const r = await bulkSetTransactionAccount("u", [...simple.map((t) => t.id!), "main"], "banco-b", all);
    expect(r.moved).toBe(400);
    // 399 simples no 1º lote; o principal (2 operações) iria para 401: vai inteiro para o 2º.
    expect(commits).toBe(2);
    expect(ops.slice(399)).toEqual([
      ["delete", "transactions/taxa"],
      ["update", "transactions/main", { accountId: "banco-b", feeTransactionId: null, feeAmount: null, feeGross: null }],
    ]);
  });
});
