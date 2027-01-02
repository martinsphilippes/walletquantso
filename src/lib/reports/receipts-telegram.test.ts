import { describe, it, expect } from "vitest";
import {
  anyReceipt,
  buildClientReceiptsMessages,
  buildReceiptsRankingMessages,
  clientById,
  clientReceipts,
  defaultPeriod,
  findClients,
  hasName,
  nameWords,
  parsePeriod,
  periodLabel,
  previousPeriod,
  splitQuery,
  unknownClientMessage,
  type ClientOption,
  type ReceiptsData,
} from "./receipts-telegram";
import type { Bill, Category, Client, Contact, Transaction } from "@/types";

const TODAY = "2027-01-02"; // sábado

const contact = (id: string, name: string): Contact => ({ id, ownerId: "u", name, kind: "customer", createdAt: 0 } as Contact);
const income = (id: string, date: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({
  id,
  ownerId: "u",
  date,
  amount,
  type: "income",
  description: id,
  accountId: "banco",
  dedupHash: id,
  createdAt: 0,
  ...extra,
});
const bill = (id: string, extra: Partial<Bill>): Bill =>
  ({ id, ownerId: "u", kind: "receivable", description: id, amount: 100, dueDate: "2026-12-26", payments: [], ...extra }) as Bill;

// Clientes fictícios.
const CONTACTS = [contact("lu", "Lumen Cafés"), contact("lu2", "Lumen Cafés"), contact("ot", "Orla Tintas"), contact("ol", "Orla Lanches")];

function data(transactions: Transaction[], bills: Bill[] = []): ReceiptsData {
  return {
    transactions,
    bills,
    contacts: CONTACTS,
    clients: [],
    accounts: [{ id: "banco", ownerId: "u", name: "Banco Azul" } as ReceiptsData["accounts"][number]],
    categories: [],
  };
}

const other = (id: string, name: string, contactIds = [id]): ClientOption => ({
  id, name, registered: false, contactIds, categoryIds: [],
});

// Tela Clientes: a Padaria Sol cobra na categoria "Dona Lia", que é só dela.
const category = (id: string, name: string, extra: Partial<Category> = {}): Category =>
  ({ id, ownerId: "u", name, kind: "income", parentId: null, createdAt: 0, ...extra });
const client = (id: string, name: string, extra: Partial<Client> = {}): Client => ({ id, ownerId: "u", name, createdAt: 0, ...extra });
const withClients = (transactions: Transaction[], bills: Bill[] = [], extra: Partial<ReceiptsData> = {}): ReceiptsData => ({
  ...data(transactions, bills),
  contacts: [...CONTACTS, contact("ps", "Padaria Sol"), contact("gi", "Giro Pizza"), contact("fu", "Fulano Pagador")],
  clients: [
    client("c1", "Padaria Sol", { contactId: "ps", categoryId: "lia" }),
    client("c2", "Giro Pizza", { contactId: "gi", categoryId: "ent" }),
    client("c3", "Massa Nobre", { categoryId: "ent" }),
  ],
  categories: [
    category("lia", "Dona Lia"),
    category("lia2", "Extras", { parentId: "lia" }),
    category("ent", "Entregas"),
    category("alu", "Aluguel"),
    category("alu2", "Garagem", { parentId: "alu" }),
    category("luz", "Luz", { kind: "expense" }),
  ],
  ...extra,
});
const DEZ = parsePeriod("dezembro", TODAY)!;
const ids = (d: ReceiptsData, q: string) => {
  const found = findClients(q, d);
  expect(found.length).toBeLessThanOrEqual(1);
  return clientReceipts(d, found[0] ?? null, q, DEZ, TODAY).receipts.map((x) => [x.tx.id, x.how]);
};

describe("parsePeriod", () => {
  it("mês pelo nome: sem ano, o último que já começou", () => {
    expect(parsePeriod("dezembro", TODAY)).toEqual({ start: "2026-12-01", end: "2026-12-31", kind: "month" });
    expect(parsePeriod("janeiro", TODAY)).toMatchObject({ start: "2027-01-01", end: "2027-01-31" });
    expect(parsePeriod("dez/2025", TODAY)).toMatchObject({ start: "2025-12-01" });
    expect(parsePeriod("fev 26", TODAY)).toMatchObject({ start: "2026-02-01", end: "2026-02-28" });
    expect(parsePeriod("março", TODAY)).toMatchObject({ start: "2026-03-01" });
    expect(parsePeriod("12/2026", TODAY)).toMatchObject({ start: "2026-12-01", kind: "month" });
  });

  it("mês atual e passado, semana, ano, datas", () => {
    expect(parsePeriod("", TODAY)).toMatchObject({ start: "2027-01-01", kind: "month" });
    expect(parsePeriod("mês passado", TODAY)).toMatchObject({ start: "2026-12-01", end: "2026-12-31" });
    expect(parsePeriod("semana", TODAY)).toEqual({ start: "2026-12-28", end: "2027-01-03", kind: "week" });
    expect(parsePeriod("semana passada", TODAY)).toMatchObject({ start: "2026-12-21", end: "2026-12-27" });
    expect(parsePeriod("2026", TODAY)).toEqual({ start: "2026-01-01", end: "2026-12-31", kind: "year" });
    expect(parsePeriod("ano passado", TODAY)).toMatchObject({ start: "2026-01-01" });
    expect(parsePeriod("01/12 a 15/12", TODAY)).toEqual({ start: "2026-12-01", end: "2026-12-15", kind: "range" });
    expect(parsePeriod("ontem", TODAY)).toEqual({ start: "2027-01-01", end: "2027-01-01", kind: "day" });
    expect(parsePeriod("Lumen", TODAY)).toBeNull();
  });

  it("período anterior e rótulos", () => {
    expect(previousPeriod(parsePeriod("janeiro", TODAY)!)).toMatchObject({ start: "2026-12-01", end: "2026-12-31" });
    expect(previousPeriod(parsePeriod("01/12 a 15/12", TODAY)!)).toMatchObject({ start: "2026-11-16", end: "2026-11-30" });
    expect(periodLabel(parsePeriod("dezembro", TODAY)!)).toBe("dezembro/2026");
    expect(periodLabel(parsePeriod("semana", TODAY)!)).toBe("semana de 28/12/2026 a 03/01/2027");
    expect(periodLabel(parsePeriod("01/12 a 15/12", TODAY)!)).toBe("01/12 a 15/12/2026");
  });
});

describe("splitQuery", () => {
  it("o final que é período; o resto é o nome", () => {
    expect(splitQuery("Lumen Cafés dezembro", TODAY)).toMatchObject({ name: "Lumen Cafés", period: { start: "2026-12-01" } });
    expect(splitQuery("Lumen semana passada", TODAY)).toMatchObject({ name: "Lumen", period: { kind: "week", start: "2026-12-21" } });
    expect(splitQuery("Orla Tintas 01/12 a 15/12", TODAY)).toMatchObject({ name: "Orla Tintas", period: { kind: "range" } });
    expect(splitQuery("dezembro", TODAY)).toMatchObject({ name: "", period: { kind: "month" } });
    // Sem período: o mês atual.
    expect(splitQuery("Lumen Cafés", TODAY)).toMatchObject({ name: "Lumen Cafés", period: { start: "2027-01-01" }, explicit: false });
    expect(splitQuery("Lumen janeiro", TODAY)).toMatchObject({ explicit: true });
  });
});

describe("nomes", () => {
  it("cada palavra pedida começa uma palavra do texto, sem acento e sem palavras bancárias", () => {
    expect(nameWords("PIX recebido de LUMEN CAFÉS LTDA")).toEqual(["lumen", "cafes"]);
    expect(hasName(["lumen", "caf"], "Pix recebido — Lumen Cafés")).toBe(true);
    expect(hasName(["lumen", "tintas"], "Lumen Cafés")).toBe(false);
  });

  it("findClients: nome igual resolve; parcial com vários pede escolha; repetido é um só", () => {
    expect(findClients("lumen cafes", data([]))).toEqual([other("lu", "Lumen Cafés", ["lu", "lu2"])]);
    expect(findClients("Orla", data([])).map((o) => o.name)).toEqual(["Orla Lanches", "Orla Tintas"]);
    expect(findClients("Ninguém", data([]))).toEqual([]);
  });
});

describe("clientReceipts", () => {
  const lumen = other("lu", "Lumen Cafés", ["lu", "lu2"]);

  it("pelo contato, pelo título e pelo nome; nunca o de outro contato; uma vez cada", () => {
    const d = data(
      [
        income("t1", "2026-12-05", 855, { contactId: "lu", description: "Lumen Cafés — Semanal" }),
        income("t2", "2026-12-10", 5200, { billId: "bm" }),
        income("t3", "2026-12-12", 855, { description: "Pix recebido LUMEN CAFES" }),
        income("t4", "2026-12-13", 300, { contactId: "ot", description: "Lumen Cafés indicação" }),
        income("t5", "2026-11-28", 999, { contactId: "lu" }),
        income("t6", "2026-12-14", 50, { contactId: "lu", type: "transfer" }),
        income("t7", "2026-12-15", 40, { contactId: "lu", feeOfId: "t1" }),
      ],
      [bill("bm", { contactId: "lu2", description: "Lumen Cafés — Mensal — dezembro" })],
    );
    const r = clientReceipts(d, lumen, "Lumen", parsePeriod("dezembro", TODAY)!, TODAY);
    expect(r.receipts.map((x) => [x.tx.id, x.group, x.how])).toEqual([
      ["t1", "Semanais", "contact"],
      ["t2", "Mensais", "contact"],
      ["t3", "Outros", "name"],
    ]);
    expect(r.total).toBe(6910);
    expect(r.previousTotal).toBe(999);
  });

  it("período correndo compara com o mesmo trecho do anterior", () => {
    const d = data([
      income("a", "2026-12-01", 100, { contactId: "lu" }),
      income("b", "2026-12-20", 900, { contactId: "lu" }),
      income("c", "2027-01-02", 150, { contactId: "lu" }),
    ]);
    const r = clientReceipts(d, lumen, "Lumen", parsePeriod("janeiro", TODAY)!, TODAY);
    expect(r.previous).toMatchObject({ start: "2026-12-01", end: "2026-12-02" });
    expect(r.previousTotal).toBe(100);
  });

  it("em aberto: títulos a receber do cliente que vencem no período e não foram pagos", () => {
    const d = data(
      [],
      [
        bill("x1", { contactId: "lu", dueDate: "2026-12-26", amount: 855 }),
        bill("x2", { description: "Lumen Cafés — Semanal", dueDate: "2026-12-19", amount: 855, payments: [{ id: "p", date: "2026-12-19", amount: 855 }] }),
        bill("x3", { contactId: "lu", dueDate: "2027-01-05", amount: 855 }),
        bill("x4", { contactId: "lu", kind: "payable", dueDate: "2026-12-10" }),
        bill("x5", { contactId: "ot", description: "Lumen Cafés", dueDate: "2026-12-11" }),
      ],
    );
    const r = clientReceipts(d, lumen, "Lumen", parsePeriod("dezembro", TODAY)!, TODAY);
    expect(r.open.map((b) => b.id)).toEqual(["x1"]);
    expect(r.openTotal).toBe(855);
  });
});

describe("mensagens", () => {
  it("relatório do cliente: total, grupos, marca do nome, comparação e aberto", () => {
    const d = data(
      [
        income("t1", "2026-12-05", 855, { contactId: "lu", description: "Lumen Cafés — Semanal" }),
        income("t3", "2026-12-12", 100, { description: "Pix Lumen Cafés" }),
        income("t5", "2026-11-28", 500, { contactId: "lu" }),
      ],
      [bill("x1", { contactId: "lu", dueDate: "2026-12-26", amount: 855, description: "Lumen Cafés — Semanal" })],
    );
    const [raw] = buildClientReceiptsMessages(d, other("lu", "Lumen Cafés"), "Lumen", parsePeriod("dezembro", TODAY)!, TODAY);
    const msg = raw.replace(/\u00a0/g, " ");
    expect(msg).toContain("💰 <b>Lumen Cafés</b> — dezembro/2026");
    expect(msg).toContain("Total recebido: <b>R$ 955,00</b> · 2 recebimento(s)");
    expect(msg).toContain("<b>Semanais</b> (1) · R$ 855,00");
    expect(msg).toContain("12/12  R$ 100,00  Banco Azul  ≈");
    expect(msg).toContain("📊 Novembro/2026: R$ 500,00 (+91%)");
    expect(msg).toContain("⏳ Ainda em aberto no período: 1 título(s) · <b>R$ 855,00</b>");
    expect(msg).toContain("26/12 (venceu)  R$ 855,00  Lumen Cafés — Semanal");
  });

  it("ano: um total por mês em cada grupo", () => {
    const d = data([
      income("a", "2026-03-05", 100, { contactId: "lu", description: "Semanal" }),
      income("b", "2026-03-12", 100, { contactId: "lu", description: "Semanal" }),
      income("c", "2026-04-02", 100, { contactId: "lu", description: "Semanal" }),
    ]);
    const [raw] = buildClientReceiptsMessages(d, other("lu", "Lumen Cafés"), "Lumen", parsePeriod("2026", TODAY)!, TODAY);
    const msg = raw.replace(/\u00a0/g, " ");
    expect(msg).toContain("mar/2026  R$ 200,00 (2)");
    expect(msg).toContain("abr/2026  R$ 100,00 (1)");
  });

  it("sem recebimentos: avisa e mostra o aberto", () => {
    const [raw] = buildClientReceiptsMessages(data([]), null, "Ninguém", parsePeriod("dezembro", TODAY)!, TODAY);
    const msg = raw.replace(/\u00a0/g, " ");
    expect(msg).toContain("Nenhum recebimento no período.");
    expect(msg).toContain("nada recebido");
    expect(msg).toContain("✅ Nada em aberto deste cliente no período.");
  });

  it("ranking: por cliente (contato, título ou nome na descrição) e os sem cliente", () => {
    const d = data(
      [
        income("a", "2026-12-05", 855, { contactId: "lu" }),
        income("b", "2026-12-06", 855, { contactId: "lu2" }),
        income("c", "2026-12-07", 300, { description: "Pix Orla Tintas" }),
        income("d", "2026-12-08", 50, { description: "Rendimento" }),
        income("e", "2026-12-09", 1000, { billId: "bo" }),
      ],
      [bill("bo", { contactId: "ol" })],
    );
    const [raw] = buildReceiptsRankingMessages(d, parsePeriod("dezembro", TODAY)!, TODAY);
    const msg = raw.replace(/\u00a0/g, " ");
    expect(msg).toContain("Total: <b>R$ 3.060,00</b> · 5 recebimento(s)");
    const order = ["1. Lumen Cafés — R$ 1.710,00 (2)", "2. Orla Lanches — R$ 1.000,00 (1)", "3. Orla Tintas — R$ 300,00 (1)"];
    for (const line of order) expect(msg).toContain(line);
    expect(msg.indexOf(order[0])).toBeLessThan(msg.indexOf(order[2]));
    expect(msg).toContain("Sem cliente identificado — R$ 50,00 (1)");
  });
});

describe("lista da tela Clientes", () => {
  const TXS = [
    income("contato", "2026-12-01", 10, { contactId: "ps" }),
    income("categoria", "2026-12-02", 20, { categoryId: "lia", description: "Semanal 12%" }),
    income("sub", "2026-12-03", 30, { categoryId: "lia2" }),
    income("outro-pagador", "2026-12-04", 40, { categoryId: "lia", contactId: "fu" }),
    income("de-outro-cliente", "2026-12-05", 50, { categoryId: "lia", contactId: "gi", description: "Padaria Sol" }),
    income("nome", "2026-12-06", 60, { description: "Pix PADARIA SOL" }),
    income("titulo", "2026-12-07", 70, { billId: "b" }),
    income("dividida", "2026-12-08", 80, { categoryId: "ent" }),
    income("tudo", "2026-12-09", 90, { contactId: "ps", categoryId: "lia", description: "Padaria Sol" }),
  ];
  const d = withClients(TXS, [bill("b", { categoryId: "lia" })]);
  const SOL = [
    ["contato", "contact"], ["categoria", "category"], ["sub", "category"], ["outro-pagador", "category"],
    ["nome", "name"], ["titulo", "category"], ["tudo", "contact"],
  ];

  it("pelo nome do cliente ou pela categoria que é só dele: os mesmos recebimentos, uma vez cada", () => {
    expect(ids(d, "Padaria Sol")).toEqual(SOL);
    expect(ids(d, "Dona Lia")).toEqual(SOL);
    expect(findClients("Dona Lia", d)).toMatchObject([{ id: "c1", name: "Padaria Sol", registered: true, viaCategory: "Dona Lia" }]);
  });

  it("categoria de dois clientes não diz de quem é: fica com quem tem o contato", () => {
    expect(ids(d, "Giro Pizza")).toEqual([["de-outro-cliente", "contact"]]);
    expect(ids(d, "Massa Nobre")).toEqual([]);
    // Pedida pelo nome, a categoria responde por ela mesma.
    expect(ids(d, "Entregas")).toEqual([["dividida", "category"]]);
  });

  it("categoria de receita fora da tela Clientes, com as de baixo; de despesa não", () => {
    const e = withClients([
      income("a", "2026-12-01", 1, { categoryId: "alu", contactId: "fu" }),
      income("b", "2026-12-02", 1, { categoryId: "alu2" }),
    ]);
    expect(ids(e, "Aluguel")).toEqual([["a", "category"], ["b", "category"]]);
    expect(findClients("Luz", e)).toEqual([]);
  });

  it("contato ligado a dois clientes: categoria ou nome desempata; sem desempate, é dos dois", () => {
    const e = withClients(
      [
        income("cat", "2026-12-01", 1, { contactId: "ps", categoryId: "lia" }),
        income("nome", "2026-12-02", 1, { contactId: "ps", description: "Massa Nobre — Semanal" }),
        income("nada", "2026-12-03", 1, { contactId: "ps" }),
      ],
      [],
      { clients: [client("c1", "Padaria Sol", { contactId: "ps", categoryId: "lia" }), client("c3", "Massa Nobre", { contactId: "ps" })] },
    );
    expect(ids(e, "Padaria Sol").map(([id]) => id)).toEqual(["cat", "nada"]);
    expect(ids(e, "Massa Nobre").map(([id]) => id)).toEqual(["nome", "nada"]);
  });

  it("nome igual vence parcial; em cada um, a tela Clientes vence o contato", () => {
    const e = withClients([], [], { contacts: [contact("x", "Padaria Sol Nascente"), contact("y", "Sol")] });
    expect(findClients("Padaria", e).map((o) => o.name)).toEqual(["Padaria Sol"]);
    expect(findClients("Padaria Sol Nascente", e).map((o) => o.id)).toEqual(["x"]);
    expect(findClients("Sol", e).map((o) => o.id)).toEqual(["y"]);
  });

  it("categoria que aponta para si mesma não trava", () => {
    const e = withClients([income("a", "2026-12-01", 1, { categoryId: "r" })], [], { categories: [category("r", "Roda", { parentId: "r" })] });
    expect(ids(e, "Roda")).toEqual([["a", "category"]]);
    expect(ids(e, "Padaria Sol")).toEqual([]);
  });

  it("em aberto também pela categoria", () => {
    const e = withClients([], [bill("x", { categoryId: "lia" }), bill("y", { categoryId: "lia", contactId: "gi" })]);
    expect(clientReceipts(e, findClients("Dona Lia", e)[0], "", DEZ, TODAY).open.map((b) => b.id)).toEqual(["x"]);
  });

  it("botão: cliente, contato (também os antigos) ou categoria", () => {
    expect(clientById("c1", d)?.name).toBe("Padaria Sol");
    expect(clientById("ps", d)?.id).toBe("c1");
    expect(clientById("lu2", d)).toMatchObject({ id: "lu", registered: false });
    expect(clientById("alu", d)).toMatchObject({ name: "Aluguel", categoryIds: ["alu", "alu2"] });
    expect(clientById("sumiu", d)).toBeNull();
  });

  it("mensagem: diz a categoria e marca o que veio por ela", () => {
    const [raw] = buildClientReceiptsMessages(d, findClients("Dona Lia", d)[0], "Dona Lia", DEZ, TODAY);
    const msg = raw.replace(/\u00a0/g, " ");
    expect(msg).toContain("💰 <b>Padaria Sol</b> — dezembro/2026\n<i>Dona Lia é a categoria deste cliente.</i>");
    expect(msg).toContain("02/12  R$ 20,00  Banco Azul  ≡");
    expect(msg).toContain("≡ achado pela categoria");
    expect(msg).toContain("≈ achado pelo nome");
  });

  it("ranking: o mesmo total do relatório de cada cliente", () => {
    const [raw] = buildReceiptsRankingMessages(d, DEZ, TODAY);
    const msg = raw.replace(/\u00a0/g, " ");
    expect(msg).toContain("1. Padaria Sol — R$ 320,00 (7)");
    expect(msg).toContain("2. Giro Pizza — R$ 50,00 (1)");
    expect(msg).toContain("Sem cliente identificado — R$ 80,00 (1)");
  });
});

describe("período não pedido e nome desconhecido", () => {
  const has = (d: ReceiptsData) => defaultPeriod(TODAY, (p) => anyReceipt(d, p));

  it("mês atual vazio: o passado, com aviso; senão, o atual", () => {
    expect(has(data([income("a", "2026-12-20", 1)]))).toMatchObject({
      period: { start: "2026-12-01", end: "2026-12-31" },
      note: "<i>Janeiro/2027 ainda sem recebimentos: mostrando o mês passado.</i>",
    });
    expect(has(data([income("a", "2026-12-20", 1), income("b", "2027-01-01", 1)]))).toMatchObject({ period: { start: "2027-01-01" }, note: null });
    expect(has(data([]))).toMatchObject({ period: { start: "2027-01-01" }, note: null });
  });

  it("nome que não é de ninguém: lista os clientes cadastrados", () => {
    const msg = unknownClientMessage("Zé <b>", withClients([]));
    expect(msg).toContain('com "<b>Zé &lt;b&gt;</b>"');
    expect(msg).toContain("Seus clientes:\n• Giro Pizza\n• Massa Nobre\n• Padaria Sol");
    expect(unknownClientMessage("Zé", data([]))).not.toContain("Seus clientes");
  });
});
