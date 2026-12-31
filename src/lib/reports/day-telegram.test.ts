import { describe, it, expect } from "vitest";
import { buildDayBillsMessages, buildWorkedDayMessages, parseDateArg, parseOneDate, describeRange } from "./day-telegram";
import type { Account, Bill, Category, Contact, CostCenter, RideEntry } from "@/types";
import { settleLink } from "@/lib/telegram/billcode";

// 21/09/2026 é segunda-feira.
const TODAY = "2026-09-21";

describe("parseOneDate / parseDateArg", () => {
  it("palavras: hoje, amanhã, ontem", () => {
    expect(parseOneDate("", TODAY)).toBe("2026-09-21");
    expect(parseOneDate("hoje", TODAY)).toBe("2026-09-21");
    expect(parseOneDate("Amanhã", TODAY)).toBe("2026-09-22");
    expect(parseOneDate("amanha", TODAY)).toBe("2026-09-22");
    expect(parseOneDate("ontem", TODAY)).toBe("2026-09-20");
  });
  it("dia, dd/mm, dd/mm/aa e dd/mm/aaaa", () => {
    expect(parseOneDate("25", TODAY)).toBe("2026-09-25");
    expect(parseOneDate("5/10", TODAY)).toBe("2026-10-05");
    expect(parseOneDate("05/10/26", TODAY)).toBe("2026-10-05");
    expect(parseOneDate("05.10.2027", TODAY)).toBe("2027-10-05");
    expect(parseOneDate("31/09", TODAY)).toBeNull();
    expect(parseOneDate("xyz", TODAY)).toBeNull();
  });
  it("dia da semana: a próxima ocorrência (hoje conta)", () => {
    expect(parseOneDate("segunda", TODAY)).toBe("2026-09-21");
    expect(parseOneDate("sexta", TODAY)).toBe("2026-09-25");
    expect(parseOneDate("Sexta-feira", TODAY)).toBe("2026-09-25");
    expect(parseOneDate("terça", TODAY)).toBe("2026-09-22");
    expect(parseOneDate("sab", TODAY)).toBe("2026-09-26");
  });
  it("intervalos", () => {
    expect(parseDateArg("21/09 a 25/09", TODAY)).toEqual({ start: "2026-09-21", end: "2026-09-25" });
    expect(parseDateArg("hoje até sexta", TODAY)).toEqual({ start: "2026-09-21", end: "2026-09-25" });
    expect(parseDateArg("25/09 - 21/09", TODAY)).toEqual({ start: "2026-09-21", end: "2026-09-25" });
    expect(parseDateArg("30", TODAY)).toEqual({ start: "2026-09-30", end: "2026-09-30" });
    expect(parseDateArg("bla", TODAY)).toBeNull();
  });
  it("virada do ano: em dezembro, janeiro é o do ano que vem", () => {
    expect(parseOneDate("04/01", "2026-12-31")).toBe("2027-01-04");
    expect(parseOneDate("5/1", "2026-12-10")).toBe("2027-01-05");
    expect(parseOneDate("31/12", "2026-12-31")).toBe("2026-12-31");
    expect(parseOneDate("amanhã", "2026-12-31")).toBe("2027-01-01");
  });
  it("virada do ano: em janeiro, dezembro é o que acabou de passar", () => {
    expect(parseOneDate("31/12", "2027-01-01")).toBe("2026-12-31");
    expect(parseOneDate("20/12", "2027-01-15")).toBe("2026-12-20");
    expect(parseOneDate("05/01", "2027-01-01")).toBe("2027-01-05");
    expect(parseOneDate("01/02", "2027-01-01")).toBe("2027-02-01");
  });
  it("longe da virada, e com o ano escrito, nada muda", () => {
    expect(parseOneDate("20/10", "2027-03-15")).toBe("2027-10-20");
    expect(parseOneDate("10/01", "2027-09-21")).toBe("2027-01-10");
    expect(parseOneDate("04/01/2026", "2026-12-31")).toBe("2026-01-04");
    expect(parseOneDate("31/12/27", "2027-01-01")).toBe("2027-12-31");
    // 90 dias da virada é o limite: 31/03 ainda é o próximo, 01/04 não.
    expect(parseOneDate("31/03", "2026-12-31")).toBe("2027-03-31");
    expect(parseOneDate("01/04", "2026-12-31")).toBe("2026-04-01");
  });
  it("29/02 só vale no ano que tem", () => {
    expect(parseOneDate("29/02", "2027-12-20")).toBe("2028-02-29");
    expect(parseOneDate("29/02", "2026-12-20")).toBeNull();
  });
  it("intervalo atravessando a virada", () => {
    const r = { start: "2026-12-31", end: "2027-01-05" };
    expect(parseDateArg("31/12 a 05/01", "2026-12-31")).toEqual(r);
    expect(parseDateArg("31/12 a 05/01", "2027-01-02")).toEqual(r);
    expect(parseDateArg("31/12/2026 a 05/01/2027", "2027-01-02")).toEqual(r);
  });
  it("intervalo dentro de um ano não se parte em dois anos", () => {
    // O ano inteiro é o de hoje, dos dois lados da virada.
    expect(parseDateArg("01/01 a 31/12", "2026-12-31")).toEqual({ start: "2026-01-01", end: "2026-12-31" });
    expect(parseDateArg("01/01 a 31/12", "2027-01-01")).toEqual({ start: "2027-01-01", end: "2027-12-31" });
    // Só uma ponta cai perto da virada: a outra acompanha o ano dela.
    expect(parseDateArg("01/02 a 30/04", "2026-12-31")).toEqual({ start: "2027-02-01", end: "2027-04-30" });
    expect(parseDateArg("01/10 a 31/12", "2027-01-01")).toEqual({ start: "2026-10-01", end: "2026-12-31" });
  });
  it("descreve com dia da semana e marca hoje/amanhã", () => {
    expect(describeRange({ start: TODAY, end: TODAY }, TODAY)).toBe("segunda, 21/09/2026 (hoje)");
    expect(describeRange({ start: "2026-09-22", end: "2026-09-22" }, TODAY)).toBe("terça, 22/09/2026 (amanhã)");
    expect(describeRange({ start: "2026-09-21", end: "2026-09-25" }, TODAY)).toBe("21/09/2026 a 25/09/2026");
  });
});

const acc = (id: string, name: string): Account => ({
  id, ownerId: "u", name, type: "checking", initialBalance: 0, currency: "BRL", archived: false, createdAt: 0,
});
const contact = (id: string, name: string): Contact => ({ id, ownerId: "u", name, kind: "customer", createdAt: 0 });
const cc = (id: string, name: string): CostCenter => ({ id, ownerId: "u", name, createdAt: 0 });
const cat = (id: string, name: string, p: Partial<Category> = {}): Category => ({
  id, ownerId: "u", name, kind: "expense", parentId: null, createdAt: 0, ...p,
});
const bill = (p: Partial<Bill>): Bill => ({
  ownerId: "u", kind: "payable", description: "x", amount: 100, dueDate: TODAY, payments: [], createdAt: 0, ...p,
});
const accounts = [acc("c", "Cora"), acc("b", "Bradesco")];
const contacts = [contact("g", "Gialla"), contact("q", "Qpaozinho")];
const centers = [cc("rita", "Rita Chaves"), cc("gia", "Gialla")];
const categories = [cat("mot", "Motoristas", { costCenterId: "gia" }), cat("mot-d", "Diárias", { parentId: "mot" })];

describe("buildDayBillsMessages", () => {
  const bills = [
    bill({ id: "1", accountId: "c", amount: 50, description: "Luz", contactId: "q", costCenterId: "rita" }),
    bill({ id: "2", accountId: "b", amount: 30, description: "Água", costCenterId: "rita" }),
    bill({ id: "3", accountId: "c", amount: 20, description: "Atrasada", dueDate: "2026-09-15" }),
    bill({ id: "4", accountId: "c", amount: 999, description: "Futura", dueDate: "2026-09-25" }),
    bill({ id: "5", accountId: "c", amount: 100, description: "Paga", payments: [{ id: "p", date: TODAY, amount: 100 }] }),
    bill({ id: "6", amount: 70, description: "Motorista Gilvan", categoryId: "mot-d" }), // centro pela categoria-mãe
    bill({ id: "7", amount: 10, description: "Avulso" }), // sem centro
    bill({ id: "8", kind: "receivable", contactId: "g", amount: 400, description: "Entregas semana", accountId: "c", costCenterId: "gia" }),
  ];

  it("a pagar de um dia, por centro de custo, com subtotal, percentual e atrasados antes da data", () => {
    const msgs = buildDayBillsMessages("payable", bills, accounts, contacts, categories, centers, { start: TODAY, end: TODAY }, TODAY);
    expect(msgs).toHaveLength(1);
    const m = msgs[0].replace(/\u00a0/g, " ");
    expect(m).toContain("<b>📤 Contas a pagar — segunda, 21/09/2026 (hoje)</b>");
    expect(m).toContain("Total: <b>R$ 160,00</b> · 4 título(s) · 3 centro(s)");
    expect(m).toContain("🔴 Atrasados antes desta data: R$ 20,00");
    expect(m).toContain("<b>🏢 Rita Chaves — R$ 80,00</b> (50%)\n• Água — <b>R$ 30,00</b> <i>(Bradesco)</i>\n• Luz — <b>R$ 50,00</b> <i>(Qpaozinho · Cora)</i>");
    expect(m).toContain("<b>🏢 Gialla — R$ 70,00</b> (44%)\n• Motorista Gilvan — <b>R$ 70,00</b>");
    expect(m.indexOf("Sem centro de custo")).toBeGreaterThan(m.indexOf("Gialla"));
    expect(m).not.toContain("Futura");
    expect(m).not.toContain("Paga");
  });

  it("a receber de um intervalo, com a data em cada linha", () => {
    const msgs = buildDayBillsMessages(
      "receivable", bills, accounts, contacts, categories, centers, { start: "2026-09-21", end: "2026-09-25" }, TODAY,
    );
    const m = msgs[0].replace(/\u00a0/g, " ");
    expect(m).toContain("<b>📥 Contas a receber — 21/09/2026 a 25/09/2026</b>");
    expect(m).toContain("Total: <b>R$ 400,00</b> · 1 título(s) · 1 centro(s)");
    expect(m).toContain("<b>🏢 Gialla — R$ 400,00</b> (100%)\n• 21/09 · Entregas semana — <b>R$ 400,00</b> <i>(Gialla · Cora)</i>");
  });

  it("dia vazio", () => {
    const msgs = buildDayBillsMessages("payable", bills, accounts, contacts, categories, centers, { start: "2026-09-23", end: "2026-09-23" }, TODAY);
    expect(msgs[0]).toContain("Nenhum título a pagar neste dia");
  });
});

describe("buildDayBillsMessages com o link de baixa de cada linha", () => {
  const bills = [
    bill({ id: "x1", description: "Diária", categoryId: "mot-d", accountId: "c" }),
    bill({ id: "x2", description: "Aluguel", costCenterId: "rita" }),
  ];
  const day = { start: TODAY, end: TODAY };

  it("cada linha termina com o /baixa_… do seu título", () => {
    const m = buildDayBillsMessages("payable", bills, accounts, contacts, categories, centers, day, TODAY, { links: true }).join("\n");
    expect(m).toContain(`• Diária — <b>R$\u00a0100,00</b> <i>(Cora)</i> · ${settleLink("x1")}`);
    expect(m).toContain(`• Aluguel — <b>R$\u00a0100,00</b> · ${settleLink("x2")}`);
  });

  it("sem pedir (grupo), as linhas ficam como antes", () => {
    const m = buildDayBillsMessages("payable", bills, accounts, contacts, categories, centers, day, TODAY).join("\n");
    expect(m).not.toContain("/baixa_");
  });
});

describe("buildWorkedDayMessages: os títulos dos motoristas pelo dia trabalhado", () => {
  const DAY = { start: "2026-12-31", end: "2026-12-31" };
  const ride = (id: string, billId: string | null, date = "2026-12-31"): RideEntry => ({
    id, ownerId: "o", driverId: "d", clientId: "q", date, diarias: 0, corridas: 0, notes: null, createdAt: 0, createdBy: "me", billId,
  });
  const due = (id: string, p: Partial<Bill> = {}) =>
    bill({ id, description: `Motorista ${id}`, amount: 310, dueDate: "2027-01-05", accountId: "c", ...p });
  const text = (bills: Bill[], rides: RideEntry[], range = DAY, links = false) =>
    buildWorkedDayMessages(bills, rides, accounts, range, { links }).join("\n").replace(/\u00a0/g, " ");

  it("mostra o que foi trabalhado no dia e vence em outra data, com o vencimento e a soma à parte", () => {
    const m = text([due("Bia"), due("Ana", { amount: 260 })], [ride("r1", "Bia"), ride("r2", "Ana")]);
    expect(m).toContain("🚚 Trabalhado em 31/12/2026, com outro vencimento");
    expect(m).toContain("<b>R$ 570,00</b> · 2 título(s)");
    expect(m).toContain("fora do total do dia");
    expect(m).toContain("• Motorista Ana — <b>R$ 260,00</b> · vence 05/01/2027 <i>(Cora)</i>\n• Motorista Bia");
  });
  it("dois lançamentos no mesmo título contam uma vez só", () => {
    expect(text([due("Ana")], [ride("r1", "Ana"), ride("r2", "Ana")])).toContain("<b>R$ 310,00</b> · 1 título(s)");
  });
  it("título que junta outros dias avisa que o valor é do título inteiro", () => {
    const m = text([due("Ana")], [ride("r1", "Ana"), ride("r2", "Ana", "2026-12-30")]);
    expect(m).toContain("inclui outros dias");
    expect(text([due("Ana")], [ride("r1", "Ana")])).not.toContain("inclui outros dias");
  });
  it("pago em parte: vale só o que falta", () => {
    const parcial = due("Ana", { payments: [{ id: "p", date: "2026-12-31", amount: 110 }] });
    expect(text([parcial], [ride("r1", "Ana")])).toContain("<b>R$ 200,00</b> · 1 título(s)");
  });
  it("não repete o que vence no próprio dia, nem traz pago, sem título, de outro dia ou excluído", () => {
    const quitado = due("Pago", { payments: [{ id: "p", date: "2026-12-31", amount: 310 }] });
    const bills = [due("NoDia", { dueDate: "2026-12-31" }), quitado, due("Outro")];
    const rides = [ride("1", "NoDia"), ride("2", "Pago"), ride("3", null), ride("4", "Outro", "2026-12-30"), ride("5", "sumiu")];
    expect(buildWorkedDayMessages(bills, rides, accounts, DAY)).toEqual([]);
  });
  it("intervalo, e o /baixa_ de cada linha só quando pedido", () => {
    const range = { start: "2026-12-30", end: "2026-12-31" };
    const m = text([due("Ana")], [ride("r1", "Ana", "2026-12-30")], range, true);
    expect(m).toContain("Trabalhado de 30/12/2026 a 31/12/2026");
    expect(m).toContain(settleLink("Ana"));
    expect(text([due("Ana")], [ride("r1", "Ana")])).not.toContain("/baixa_");
  });
  it("lista longa se divide em mensagens que o Telegram aceita, sem perder ninguém", () => {
    const many = Array.from({ length: 120 }, (_, i) => due(`M${i}`));
    const msgs = buildWorkedDayMessages(many, many.map((b, i) => ride(`r${i}`, b.id!)), accounts, DAY, { links: true });
    expect(msgs.length).toBeGreaterThan(1);
    for (const m of msgs) expect(m.length).toBeLessThanOrEqual(4096);
    expect(msgs.join("\n").match(/• /g)).toHaveLength(120);
  });
});
