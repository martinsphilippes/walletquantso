// Gravação dos lançamentos lidos de print: o que vai para o banco.
import { describe, it, expect, vi, beforeEach } from "vitest";

type Ref = { path: string; id: string };
const writes: { path: string; data: Record<string, unknown> }[][] = [];
let seq = 0;

vi.mock("./firebase", () => ({ db: {} }));
vi.mock("./firestore", () => ({
  COLLECTIONS: { transactions: "transactions", importBatches: "importBatches", auditLog: "auditLog" },
}));
vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, name: string) => ({ name }),
  doc: (col: { name: string }): Ref => {
    const id = `id${++seq}`;
    return { path: `${col.name}/${id}`, id };
  },
  writeBatch: () => {
    const ops: { path: string; data: Record<string, unknown> }[] = [];
    return {
      set: (ref: Ref, data: Record<string, unknown>) => ops.push({ path: ref.path, data }),
      commit: async () => {
        writes.push(ops);
      },
    };
  },
  getDocs: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
}));

import { commitStatementImport } from "./import";

beforeEach(() => {
  writes.length = 0;
  seq = 0;
});

const lines = [
  { date: "2026-11-28", description: "Posto 5.5 Ituiutaba Bra", amount: 200, notes: "Débito De Cartão — lido de print do extrato" },
  { date: "2026-11-28", description: "Tricon Uberlandia Bra", amount: 2 },
];

describe("commitStatementImport", () => {
  it("uma gravação só: os lançamentos, o lote (para desfazer) e a auditoria", async () => {
    const r = await commitStatementImport({
      ownerId: "u1",
      sourceName: "Print do extrato: IMG_8807.png",
      lines,
      classification: { type: "expense", accountId: "a1", categoryId: "c2a", costCenterId: "cc1" },
    });
    expect(writes).toHaveLength(1);
    const [ops] = writes;
    const txs = ops.filter((o) => o.path.startsWith("transactions/")).map((o) => o.data);
    const batch = ops.find((o) => o.path.startsWith("importBatches/"))!;
    const audit = ops.find((o) => o.path.startsWith("auditLog/"))!.data;
    expect(r).toEqual({ batchId: batch.path.split("/")[1], imported: 2 });
    expect(txs).toHaveLength(2);
    expect(txs[0]).toMatchObject({
      ownerId: "u1",
      date: "2026-11-28",
      amount: 200,
      type: "expense",
      description: "Posto 5.5 Ituiutaba Bra",
      notes: "Débito De Cartão — lido de print do extrato",
      accountId: "a1",
      categoryId: "c2a",
      costCenterId: "cc1",
      transferAccountId: null,
      importBatchId: r.batchId,
    });
    expect(txs[0].dedupHash).toMatch(/^[0-9a-f]{8}$/);
    expect("notes" in txs[1]).toBe(false); // sem observação: o campo não vai
    expect(batch.data).toMatchObject({
      ownerId: "u1",
      sourceFileName: "Print do extrato: IMG_8807.png",
      status: "committed",
      counts: { total: 2, imported: 2, ignored: 0, rejected: 0 },
    });
    expect(audit).toMatchObject({
      action: "import_commit",
      importBatchId: r.batchId,
      details: { kind: "statement-image", imported: 2, type: "expense", accountId: "a1" },
    });
  });

  it("transferência: conta de destino, sem categoria", async () => {
    await commitStatementImport({
      ownerId: "u1",
      sourceName: "x",
      lines: lines.slice(0, 1),
      classification: { type: "transfer", accountId: "a1", transferAccountId: "a2", categoryId: "c2a" },
    });
    const tx = writes[0].find((o) => o.path.startsWith("transactions/"))!.data;
    expect(tx).toMatchObject({ type: "transfer", accountId: "a1", transferAccountId: "a2", categoryId: null });
  });
});
