// Achar o título, a conta e a classificação a partir do que foi digitado.

import { describe, expect, it } from "vitest";
import { parseLine } from "./parse";
import { buildMemory, matchAccount, memoryKey, rememberEntry, resolveLine, searchBills, type OwnerData } from "./resolve";
import type { EntryData } from "./draft";
import type { Account, Bill, Category, Contact } from "@/types";

const TODAY = "2026-12-15";

const bill = (id: string, p: Partial<Bill>): Bill => ({
  ownerId: "o", kind: "payable", description: id, amount: 100, dueDate: TODAY, payments: [], createdAt: 0, ...p, id,
});
const account = (id: string, name: string, extra: Partial<Account> = {}): Account => ({
  ownerId: "o", name, type: "checking", initialBalance: 0, currency: "BRL", archived: false, createdAt: 0, ...extra, id,
});
const category = (id: string, name: string, extra: Partial<Category> = {}): Category => ({
  ownerId: "o", name, kind: "expense", parentId: null, createdAt: 0, ...extra, id,
});
const contacts: Contact[] = [{ id: "ct1", ownerId: "o", name: "Rita Chaves", kind: "supplier", createdAt: 0 } as Contact];

const ids = (list: Bill[]) => list.map((b) => b.id);

describe("searchBills", () => {
  const bills = [
    bill("rita", { description: "Diarista", contactId: "ct1", dueDate: "2026-12-20" }),
    bill("pizza", { description: "Piaccere Pizzaria", dueDate: "2026-12-10" }),
    bill("pizza2", { description: "Piaccere Pizzaria", dueDate: "2026-11-10" }),
    bill("paga", { description: "Piaccere Pizzaria", dueDate: "2026-10-10", payments: [{ id: "p", date: TODAY, amount: 100 }] }),
    bill("nf", { description: "Material de escritório", documentNumber: "NF-4471" }),
    bill("rec", { kind: "receivable", description: "Piaccere Pizzaria" }),
  ];

  it("acha pelo nome sem acento, sem maiúscula e só pelo começo da palavra", () => {
    expect(ids(searchBills(bills, contacts, "payable", "PIAC").matches)).toEqual(["pizza2", "pizza"]);
    expect(ids(searchBills(bills, contacts, "payable", "escritorio").matches)).toEqual(["nf"]);
  });

  it("vencimento mais antigo primeiro; quitado e outro tipo ficam de fora", () => {
    const r = searchBills(bills, contacts, "payable", "piaccere pizzaria");
    expect(ids(r.matches)).toEqual(["pizza2", "pizza"]);
    expect(r.fuzzy).toBe(false);
    expect(ids(searchBills(bills, contacts, "receivable", "piaccere").matches)).toEqual(["rec"]);
  });

  it("acha pelo contato e pelo número do documento", () => {
    expect(ids(searchBills(bills, contacts, "payable", "rita chaves").matches)).toEqual(["rita"]);
    expect(ids(searchBills(bills, contacts, "payable", "4471").matches)).toEqual(["nf"]);
  });

  it("todas as palavras precisam casar; palavras vazias ('conta da') não contam", () => {
    expect(searchBills(bills, contacts, "payable", "rita pizzaria").matches).toHaveLength(0);
    expect(ids(searchBills(bills, contacts, "payable", "conta da rita").matches)).toEqual(["rita"]);
  });

  it("erro de digitação só entra quando não há resultado exato — e fica marcado", () => {
    const r = searchBills(bills, contacts, "payable", "piacere pizaria");
    expect(ids(r.matches)).toEqual(["pizza2", "pizza"]);
    expect(r.fuzzy).toBe(true);
    // Palavra curta não aceita aproximação (evita casar qualquer coisa).
    expect(searchBills(bills, contacts, "payable", "rta").matches).toHaveLength(0);
  });

  it("texto vazio não acha nada", () => {
    expect(searchBills(bills, contacts, "payable", "  ").matches).toHaveLength(0);
  });
});

describe("matchAccount", () => {
  const accounts = [
    account("nu", "Nubank"),
    account("nupj", "Nubank PJ"),
    account("cx", "Caixa"),
    account("cora", "Cora"),
    account("old", "Santander", { archived: true }),
  ];

  it("nome no fim da frase", () => {
    expect(matchAccount("almoço nubank", accounts)).toEqual({ accountId: "nu", rest: "almoço" });
  });

  it("nome mais longo ganha: 'nubank pj' não vira Nubank", () => {
    expect(matchAccount("almoço nubank pj", accounts)).toEqual({ accountId: "nupj", rest: "almoço" });
  });

  it("depois de preposição, em qualquer lugar — e a preposição sai da descrição", () => {
    expect(matchAccount("almoço no nubank com cliente", accounts)).toEqual({ accountId: "nu", rest: "almoço com cliente" });
    expect(matchAccount("almoço na conta cora", accounts).accountId).toBe("cora");
  });

  it("'caixa de leite' não é a conta Caixa", () => {
    expect(matchAccount("caixa de leite", accounts)).toEqual({ accountId: null, rest: "caixa de leite" });
  });

  it("conta arquivada não é usada", () => {
    expect(matchAccount("almoço santander", accounts).accountId).toBeNull();
  });
});

describe("resolveLine", () => {
  const data = (extra: Partial<OwnerData> = {}): OwnerData => ({
    accounts: [account("nu", "Nubank")],
    categories: [category("alim", "Alimentação"), category("merc", "Mercado")],
    contacts,
    bills: [],
    memory: {},
    ...extra,
  });
  const run = (text: string, d: OwnerData) => resolveLine(parseLine(text, TODAY), d, TODAY);

  it("várias parcelas: marca a que vence primeiro; com valor, a desse valor", () => {
    const bills = [
      bill("p2", { description: "Curso parcela", amount: 250, dueDate: "2027-01-10" }),
      bill("p1", { description: "Curso parcela", amount: 200, dueDate: "2026-12-10" }),
    ];
    const a = run("curso pago", data({ bills }));
    expect(a.kind === "settle" && a.data.items).toEqual([{ id: "p1", on: true }, { id: "p2", on: false }]);
    const b = run("curso pago 250", data({ bills }));
    expect(b.kind === "settle" && b.data.items).toEqual([{ id: "p1", on: false }, { id: "p2", on: true }]);
  });

  it("'parcela 3 pago': o 3 é parte do nome, não o valor", () => {
    const bills = [bill("x3", { description: "Notebook parcela 3", amount: 400 }), bill("x4", { description: "Notebook parcela 4", amount: 400 })];
    const r = run("notebook parcela 3 pago", data({ bills }));
    expect(r.kind === "settle" && r.data.items).toEqual([{ id: "x3", on: true }]);
    expect(r.kind === "settle" && r.data.amount).toBeNull();
  });

  it("vários nomes numa frase: um título de cada", () => {
    const bills = [bill("r", { description: "Rita Chaves" }), bill("z", { description: "Piaccere Pizzaria" }), bill("o", { description: "Outro" })];
    const r = run("rita chaves e piaccere pagos", data({ bills }));
    expect(r.kind === "settle" && r.data.items.map((i) => i.id).sort()).toEqual(["r", "z"]);
    expect(r.kind === "settle" && r.data.items.every((i) => i.on)).toBe(true);
  });

  it("aproximação com mais de um candidato: mostra, mas não marca sozinho", () => {
    const bills = [bill("a", { description: "Piaccere Centro" }), bill("b", { description: "Piaccere Norte" })];
    const r = run("piacere pago", data({ bills }));
    expect(r.kind === "settle" && r.data.fuzzy).toBe(true);
    expect(r.kind === "settle" && r.data.items.some((i) => i.on)).toBe(false);
  });

  it("lote: 'pagas' marca tudo do período; atrasados ficam de fora de 'hoje'", () => {
    const bills = [bill("h", {}), bill("late", { dueDate: "2026-12-01" }), bill("fut", { dueDate: "2026-12-30" })];
    const today = run("contas a pagar hoje pagas", data({ bills }));
    expect(today.kind === "settle" && today.data.items).toEqual([{ id: "h", on: true }]);
    const late = run("contas atrasadas pagas", data({ bills }));
    expect(late.kind === "settle" && late.data.items).toEqual([{ id: "late", on: true }]);
    expect(run("contas a pagar hoje", data({ bills })).kind).toBe("list");
    expect(run("contas a pagar amanhã pagas", data({ bills })).kind).toBe("empty");
  });

  it("lote grande: mostra os primeiros e guarda quantos achou", () => {
    const bills = Array.from({ length: 42 }, (_, i) => bill(`b${String(i).padStart(2, "0")}`, {}));
    const r = run("contas a pagar hoje pagas", data({ bills }));
    expect(r.kind === "settle" && r.data.items).toHaveLength(30);
    expect(r.kind === "settle" && r.data.found).toBe(42);
  });

  it("sem título com o nome: com valor vira gasto, sem valor avisa", () => {
    expect(run("paguei 35 almoço", data()).kind).toBe("entry");
    expect(run("almoço pago", data())).toEqual({ kind: "notfound", billKind: "payable", query: "almoço" });
  });

  it("lançamento: conta citada sai da descrição; categoria pelo nome exato", () => {
    const r = run("89,90 mercado nubank", data());
    expect(r.kind === "entry" && r.data).toMatchObject({
      type: "expense", amount: 89.9, description: "mercado", accountId: "nu", categoryId: "merc", date: TODAY, learned: false,
    });
  });

  it("lançamento: memória preenche conta e categoria; o tipo dito na frase manda", () => {
    const memory = { almoco: { t: "expense" as const, c: "alim", k: "cc1", a: "nu", at: 1 } };
    const r = run("35 almoço", data({ memory }));
    expect(r.kind === "entry" && r.data).toMatchObject({ accountId: "nu", categoryId: "alim", costCenterId: "cc1", learned: true });
    const income = run("recebi 35 almoço", data({ memory }));
    expect(income.kind === "entry" && income.data).toMatchObject({ type: "income", categoryId: null, accountId: null });
  });

  it("lançamento: memória de categoria ou conta que não existe mais é ignorada", () => {
    const memory = { almoco: { t: "expense" as const, c: "apagada", k: null, a: "apagada", at: 1 } };
    const r = run("35 almoço", data({ memory }));
    expect(r.kind === "entry" && r.data).toMatchObject({ accountId: null, categoryId: null, learned: false });
  });

  it("gasto com nome de título em aberto: aponta o título parecido", () => {
    const bills = [bill("luz", { description: "Energia elétrica", amount: 320 })];
    const r = run("320 energia", data({ bills }));
    expect(r.kind === "entry" && r.data.similarBillId).toBe("luz");
  });
});

describe("memória de classificações", () => {
  const tx = (p: Partial<Parameters<typeof buildMemory>[0][number]>) => ({
    type: "expense", description: "Almoço", accountId: "nu", date: "2026-12-01", createdAt: 1, ...p,
  });

  it("vale o lançamento mais recente de cada descrição", () => {
    const m = buildMemory([
      tx({ categoryId: "velha", date: "2026-10-01" }),
      tx({ categoryId: "nova", accountId: "cora", date: "2026-12-10" }),
    ]);
    expect(m[memoryKey("almoço")]).toMatchObject({ c: "nova", a: "cora", t: "expense" });
  });

  it("o mais recente sem categoria aproveita a de um mais antigo", () => {
    const m = buildMemory([tx({ categoryId: "alim", costCenterId: "cc1", date: "2026-10-01" }), tx({ date: "2026-12-10" })]);
    expect(m.almoco).toMatchObject({ c: "alim", k: "cc1" });
  });

  it("taxas, baixas de título e transferências não ensinam nada", () => {
    const m = buildMemory([
      tx({ description: "Taxa Depix", feeOfId: "x" }),
      tx({ description: "Aluguel", billId: "b" }),
      tx({ description: "Entre contas", type: "transfer" }),
    ]);
    expect(m).toEqual({});
  });

  it("respeita o limite de descrições e descarta as mais antigas ao aprender", () => {
    const many = Array.from({ length: 10 }, (_, i) => tx({ description: `Item ${i}`, createdAt: i }));
    expect(Object.keys(buildMemory(many, 4))).toHaveLength(4);

    const entry: EntryData = {
      kind: "entry", type: "expense", amount: 1, description: "Novo", date: TODAY,
      accountId: "nu", categoryId: "alim", costCenterId: null, similarBillId: null, learned: false,
    };
    const base = { a: { t: "expense" as const, c: null, k: null, a: null, at: 1 }, b: { t: "expense" as const, c: null, k: null, a: null, at: 2 } };
    const next = rememberEntry(base, entry, 3, 2);
    expect(Object.keys(next).sort()).toEqual(["b", "novo"]);
    expect(next.novo).toEqual({ t: "expense", c: "alim", k: null, a: "nu", at: 3 });
    // Não muda o objeto recebido.
    expect(Object.keys(base)).toEqual(["a", "b"]);
  });
});
