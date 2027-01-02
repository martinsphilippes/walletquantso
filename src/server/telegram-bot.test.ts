// Conversas inteiras com o robô, de ponta a ponta: a mensagem entra pelo
// webhook (como o Telegram mandaria), o robô responde com o resumo e os
// botões, e os toques gravam no banco — aqui, um Firestore em memória.
// As respostas do robô são capturadas no lugar da API do Telegram.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeFirestore } from "./testing/fake-firestore";
import { todayBr } from "@/lib/br/date";
import { settleLink } from "@/lib/telegram/billcode";
import type { Account, Bill, Category, Transaction } from "@/types";

let db = new FakeFirestore();
vi.mock("@/server/firebase-admin", () => ({
  getAdminDb: () => db,
  verifyIdToken: async () => ({ uid: "owner1", sub: "owner1" }),
}));

const { POST } = await import("../../app/api/telegram/webhook/route");
const { resetBotCache, cleanupDrafts } = await import("./telegram-bot");
const { resetTelegramState, cleanupReports } = await import("./telegram");

const SECRET = "segredo";
const OWNER = "owner1";
const CHAT = { id: 111, type: "private", first_name: "Dono" };
const TODAY = todayBr();

function shift(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}
const YESTERDAY = shift(TODAY, -1);

// ── Telegram de mentira ────────────────────────────────────────────────────

interface Sent {
  method: string;
  body: {
    chat_id?: string;
    message_id?: number;
    text?: string;
    reply_markup?: {
      inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
      // Botões fixos (embaixo do campo de texto).
      keyboard?: Array<Array<{ text: string }>>;
      is_persistent?: boolean;
      resize_keyboard?: boolean;
      input_field_placeholder?: string;
      remove_keyboard?: boolean;
    };
    callback_query_id?: string;
    show_alert?: boolean;
    allowed_updates?: string[];
    url?: string;
  };
  messageId?: number;
}
let sent: Sent[] = [];
let nextMessageId = 1000;
let webhookUpdates = ["message"];

function installTelegram() {
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const method = String(url).split("/").pop()!;
    const body = JSON.parse(init.body);
    const entry: Sent = { method, body };
    let result: unknown = true;
    if (method === "sendMessage") {
      entry.messageId = ++nextMessageId;
      result = { message_id: entry.messageId };
    }
    if (method === "getWebhookInfo") result = { url: "https://app.test/api/telegram/webhook", allowed_updates: webhookUpdates };
    if (method === "setWebhook") webhookUpdates = body.allowed_updates;
    sent.push(entry);
    return { ok: true, statusText: "OK", json: async () => ({ ok: true, result }) };
  });
}

async function post(update: unknown): Promise<void> {
  const res = await POST(
    new Request("https://app.test/api/telegram/webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": SECRET, "content-type": "application/json" },
      body: JSON.stringify(update),
    }),
  );
  expect(res.status).toBe(200);
}

const say = (text: string, chat: typeof CHAT | { id: number; type: string; title?: string } = CHAT, from = 111) =>
  post({ message: { text, chat, from: { id: from } } });

/** "R$ 35,90" sai com espaço inseparável; aqui vira espaço comum para comparar. */
const plain = (t: string) => t.replace(/[\u00a0\u202f]/g, " ");

/** Estado atual de cada mensagem do robô (última versão depois das edições). */
function messages(): Array<{ id: number; text: string; buttons: Array<{ text: string; data: string }> }> {
  const byId = new Map<number, { id: number; text: string; buttons: Array<{ text: string; data: string }> }>();
  for (const s of sent) {
    const id = s.method === "sendMessage" ? s.messageId : s.method === "editMessageText" ? s.body.message_id : undefined;
    if (id == null) continue;
    byId.set(id, {
      id,
      text: plain(s.body.text ?? ""),
      buttons: (s.body.reply_markup?.inline_keyboard ?? [])
        .flat()
        .map((b) => ({ text: plain(b.text), data: b.callback_data })),
    });
  }
  return [...byId.values()];
}
const lastMessage = () => messages().at(-1)!;
/** O resumo mais recente (mensagem com botões). */
const card = () => messages().filter((m) => m.buttons.length > 0).at(-1)!;

async function tap(label: string | RegExp, from = 111, chat = CHAT): Promise<void> {
  const c = card();
  const b = c.buttons.find((x) => (typeof label === "string" ? x.text.includes(label) : label.test(x.text)));
  if (!b) throw new Error(`Botão "${label}" não está no resumo. Botões: ${c.buttons.map((x) => x.text).join(" | ")}`);
  await post({ callback_query: { id: "cb1", data: b.data, from: { id: from }, message: { message_id: c.id, chat } } });
}
const alerts = () => sent.filter((s) => s.method === "answerCallbackQuery" && s.body.text).map((s) => s.body.text!);

// ── Cadastros ──────────────────────────────────────────────────────────────

const account = (id: string, name: string, extra: Partial<Account> = {}): Account => ({
  ownerId: OWNER, name, type: "checking", initialBalance: 0, currency: "BRL", archived: false, createdAt: 0, ...extra, id,
});
const bill = (id: string, p: Partial<Bill>): Bill => ({
  ownerId: OWNER, kind: "payable", description: id, amount: 100, dueDate: TODAY, payments: [], createdAt: 0, ...p, id,
});
const category = (id: string, name: string, extra: Partial<Category> = {}): Category => ({
  ownerId: OWNER, name, kind: "expense", parentId: null, createdAt: 0, ...extra, id,
});

function seed<T extends { id?: string }>(coll: string, rows: T[]) {
  for (const r of rows) {
    const { id, ...data } = r;
    db.seed(coll, id!, data as Record<string, unknown>);
  }
}

const bills = () => db.all<Bill>("bills");
const txs = () => db.all<Transaction>("transactions");
const getBill = (id: string) => db.get<Bill>("bills", id)!;

beforeEach(() => {
  db = new FakeFirestore();
  sent = [];
  nextMessageId = 1000;
  webhookUpdates = ["message"];
  resetBotCache();
  resetTelegramState();
  process.env.TELEGRAM_BOT_TOKEN = "token";
  process.env.TELEGRAM_WEBHOOK_SECRET = SECRET;
  installTelegram();
  db.seed("telegramSettings", OWNER, { ownerId: OWNER, chatId: "111", enabled: true, linkCode: null, updatedAt: 0 });
  seed("accounts", [account("cora", "Cora"), account("nubank", "Nubank"), account("bradesco", "Bradesco")]);
  seed("contacts", [{ id: "ct1", ownerId: OWNER, name: "Marta Lima", kind: "supplier", createdAt: 0 }]);
  seed("costCenters", [{ id: "cc1", ownerId: OWNER, name: "Casa", createdAt: 0 }]);
  seed("categories", [
    category("alim", "Alimentação", { costCenterId: "cc1" }),
    category("rest", "Restaurante", { parentId: "alim" }),
    category("transp", "Transporte", { costCenterId: "cc1" }),
    category("vendas", "Vendas", { kind: "income", costCenterId: "cc1" }),
  ]);
});

describe("segurança do webhook", () => {
  it("recusa sem o segredo do Telegram", async () => {
    const res = await POST(new Request("https://app.test/x", { method: "POST", body: "{}" }));
    expect(res.status).toBe(401);
  });

  it("grupo vinculado não lança nem dá baixa", async () => {
    db.seed("telegramSettings", OWNER, { ownerId: OWNER, chatId: "-500", enabled: true, updatedAt: 0 });
    seed("bills", [bill("b1", { description: "Marta Lima", accountId: "cora" })]);
    await say("Marta Lima pago", { id: -500, type: "group", title: "Financeiro" }, 222);
    expect(lastMessage().text).toContain("chat privado");
    expect(db.all("telegramDrafts")).toHaveLength(0);
    expect(getBill("b1").payments).toHaveLength(0);
  });

  it("outra pessoa não consegue tocar nos botões do resumo", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", accountId: "cora" })]);
    await say("Marta Lima pago");
    await tap("Confirmar", 999);
    expect(getBill("b1").payments).toHaveLength(0);
    expect(alerts().at(-1)).toContain("chat privado");
  });

  it("chat não vinculado: não grava e explica que falta vincular", async () => {
    await say("Marta Lima pago", { id: 777, type: "private", first_name: "Estranho" }, 777);
    expect(db.all("telegramDrafts")).toHaveLength(0);
    expect(lastMessage().buttons).toHaveLength(0);
    expect(lastMessage().text).toContain("não está vinculado");
  });

  it("grupo: o robô não se mete na conversa e os relatórios vão sem botão de baixa", async () => {
    const GROUP = { id: -500, type: "supergroup", title: "Financeiro" };
    db.seed("telegramSettings", OWNER, { ownerId: OWNER, chatId: "-500", enabled: true, updatedAt: 0 });
    seed("bills", [bill("b1", { description: "Marta Lima", accountId: "cora" })]);

    await say("bom dia, pessoal", GROUP, 222);
    expect(messages()).toHaveLength(0);

    await say("/contas", GROUP, 222);
    expect(lastMessage().text).toContain("Marta Lima");
    expect(messages().every((m) => m.buttons.length === 0)).toBe(true);

    await say("/pagar hoje", GROUP, 222);
    expect(messages().every((m) => m.buttons.length === 0)).toBe(true);
    // Sem botão, nada guardado para eles.
    expect(db.all("telegramReports")).toHaveLength(0);

    await say("/ajuda", GROUP, 222);
    expect(lastMessage().text).toContain("/contas");
    expect(lastMessage().text).not.toContain("Dar baixa em contas a pagar");

    await say("/gasto 35 almoço", GROUP, 222);
    expect(lastMessage().text).toContain("chat privado");
    expect(db.all("telegramDrafts")).toHaveLength(0);
  });

  it("botão de baixa encaminhado para um grupo não grava", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", accountId: "cora" })]);
    await say("Marta lima pago");
    const c = card();
    const ok = c.buttons.find((b) => b.text.includes("Confirmar"))!;
    // O mesmo dono, mas tocando de dentro de um grupo vinculado a outro dono.
    db.seed("telegramSettings", "owner2", { ownerId: "owner2", chatId: "-900", enabled: true, updatedAt: 0 });
    await post({
      callback_query: { id: "cb", data: ok.data, from: { id: 111 }, message: { message_id: c.id, chat: { id: -900, type: "group" } } },
    });
    expect(getBill("b1").payments).toHaveLength(0);
    expect(alerts().at(-1)).toContain("chat privado");
  });

  it("resumo de um dono não é aceito no chat de outro", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", accountId: "cora" })]);
    await say("Marta lima pago");
    const c = card();
    const ok = c.buttons.find((b) => b.text.includes("Confirmar"))!;
    db.seed("telegramSettings", "owner2", { ownerId: "owner2", chatId: "222", enabled: true, updatedAt: 0 });
    await post({
      callback_query: { id: "cb", data: ok.data, from: { id: 222 }, message: { message_id: 1, chat: { id: 222, type: "private" } } },
    });
    expect(getBill("b1").payments).toHaveLength(0);
    expect(txs()).toHaveLength(0);
    expect(alerts().at(-1)).toContain("outro chat");
  });
});

describe("baixa de um título pelo nome", () => {
  it("'Marta lima pago' → resumo → Confirmar grava a baixa e o lançamento", async () => {
    seed("bills", [
      bill("b1", { description: "Marta Lima — diarista", amount: 350, accountId: "cora", categoryId: "alim", contactId: "ct1" }),
      bill("b2", { description: "Padaria Central", amount: 400, accountId: "cora" }),
    ]);
    await say("Marta lima pago");

    // Nada gravado até confirmar.
    expect(card().text).toContain("Marta Lima — diarista");
    expect(card().text).toContain("R$ 350,00");
    expect(getBill("b1").payments).toHaveLength(0);
    expect(txs()).toHaveLength(0);

    await tap("Confirmar");

    const b = getBill("b1");
    expect(b.payments).toHaveLength(1);
    expect(b.payments[0]).toMatchObject({ amount: 350, date: TODAY, accountId: "cora" });
    const t = txs();
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({
      type: "expense", amount: 350, date: TODAY, accountId: "cora", description: "Marta Lima — diarista",
      billId: "b1", billPaymentId: b.payments[0].id, categoryId: "alim", contactId: "ct1", ownerId: OWNER,
    });
    expect(b.payments[0].transactionId).toBe(t[0].id);
    // O outro título não foi tocado.
    expect(getBill("b2").payments).toHaveLength(0);
    // Auditoria registra a origem.
    expect(db.all("auditLog").at(-1)).toMatchObject({ action: "bill_payment", ownerId: OWNER, details: { via: "telegram", count: 1, total: 350 } });
    // O resumo virou comprovante com Desfazer.
    expect(card().text).toContain("Baixa feita");
    expect(card().buttons.map((x) => x.text)).toEqual(["↩️ Desfazer"]);
  });

  it("Desfazer devolve o título e apaga o lançamento", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", amount: 350, accountId: "cora" })]);
    await say("Marta lima pago");
    await tap("Confirmar");
    await tap("Desfazer");
    expect(getBill("b1").payments).toHaveLength(0);
    expect(getBill("b1").amount).toBe(350);
    expect(txs()).toHaveLength(0);
    expect(lastMessage().text).toContain("Baixa desfeita");
    expect(lastMessage().buttons).toHaveLength(0);
    expect(db.all("auditLog").at(-1)).toMatchObject({ action: "bill_payment_undo" });
  });

  it("toque duplo em Confirmar não paga duas vezes", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", amount: 350, accountId: "cora" })]);
    await say("Marta lima pago");
    const first = card();
    const ok = first.buttons.find((b) => b.text.includes("Confirmar"))!;
    const again = () =>
      post({ callback_query: { id: "cb", data: ok.data, from: { id: 111 }, message: { message_id: first.id, chat: CHAT } } });
    await again();
    await again();
    await again();
    expect(getBill("b1").payments).toHaveLength(1);
    expect(txs()).toHaveLength(1);
  });

  it("título pago pelo app entre o resumo e o Confirmar é pulado", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", amount: 350, accountId: "cora" })]);
    await say("Marta lima pago");
    db.seed("bills", "b1", { ...getBill("b1"), payments: [{ id: "app", date: TODAY, amount: 350, accountId: "cora" }] });
    await tap("Confirmar");
    expect(getBill("b1").payments).toHaveLength(1);
    expect(txs()).toHaveLength(0);
    expect(alerts().at(-1)).toContain("Marque ao menos um título em aberto");
  });

  it("data do pagamento na frase e baixa parcial", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", amount: 350, accountId: "cora" })]);
    await say("Marta lima pago 200 ontem");
    expect(card().text).toContain("Baixa parcial");
    expect(card().text).toContain("R$ 150,00 em aberto");
    await tap("Confirmar");
    const b = getBill("b1");
    expect(b.amount).toBe(350);
    expect(b.payments[0]).toMatchObject({ amount: 200, date: YESTERDAY });
    expect(txs()[0]).toMatchObject({ amount: 200, date: YESTERDAY });
    expect(card().text).toContain("ficam R$ 150,00 em aberto");
  });

  it("parcial pode virar quitação pelo valor pago, e o Desfazer devolve o valor original", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", amount: 350, accountId: "cora" })]);
    await say("Marta lima pago 300");
    await tap("Quitar por");
    expect(card().text).toContain("quita");
    await tap("Confirmar");
    expect(getBill("b1")).toMatchObject({ amount: 300 });
    expect(getBill("b1").payments[0].amount).toBe(300);
    await tap("Desfazer");
    expect(getBill("b1")).toMatchObject({ amount: 350, payments: [] });
  });

  it("título sem conta: pede a conta antes de gravar", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", amount: 350 })]);
    await say("Marta lima pago");
    expect(card().text).toContain("sem conta");
    await tap("Confirmar");
    expect(getBill("b1").payments).toHaveLength(0);
    expect(alerts().at(-1)).toContain("escolha a conta");
    await tap("Nubank");
    await tap("Confirmar");
    expect(getBill("b1").payments[0]).toMatchObject({ accountId: "nubank" });
    expect(txs()[0]).toMatchObject({ accountId: "nubank" });
  });

  it("várias parcelas com o mesmo nome: marca só a que vence primeiro", async () => {
    seed("bills", [
      bill("p2", { description: "Marta Lima 2/3", dueDate: shift(TODAY, 30), accountId: "cora" }),
      bill("p1", { description: "Marta Lima 1/3", dueDate: TODAY, accountId: "cora" }),
      bill("p3", { description: "Marta Lima 3/3", dueDate: shift(TODAY, 60), accountId: "cora" }),
    ]);
    await say("Marta lima pago");
    expect(card().text).toContain("1 de 3 marcado(s)");
    await tap("Confirmar");
    expect(getBill("p1").payments).toHaveLength(1);
    expect(getBill("p2").payments).toHaveLength(0);
    expect(getBill("p3").payments).toHaveLength(0);
  });

  it("acha o título pelo contato e com erro de digitação", async () => {
    seed("bills", [
      bill("b1", { description: "Faxina dezembro", contactId: "ct1", accountId: "cora" }),
      bill("b2", { description: "Padaria Central", accountId: "cora" }),
    ]);
    await say("marta pago");
    expect(card().text).toContain("Faxina dezembro");
    await say("padria central pago");
    expect(card().text).toContain("Padaria Central");
    expect(card().text).toContain("mais parecidos");
  });

  it("duas baixas numa mensagem só: 'Marta lima pago / Padaria Central pago'", async () => {
    seed("bills", [
      bill("b1", { description: "Marta Lima", accountId: "cora" }),
      bill("b2", { description: "Padaria Central", accountId: "cora" }),
    ]);
    await say("Marta lima pago / Padaria Central pago");
    const cards = messages().filter((m) => m.buttons.length > 0);
    expect(cards).toHaveLength(2);
    expect(cards[0].text).toContain("Marta Lima");
    expect(cards[1].text).toContain("Padaria Central");
  });

  it("nome que não existe: avisa e não cria nada", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", accountId: "cora" })]);
    await say("Zezinho pago");
    expect(lastMessage().text).toContain("Não encontrei conta a pagar em aberto");
    expect(db.all("telegramDrafts")).toHaveLength(0);
  });

  it("'recebido' dá baixa em conta a receber, como receita", async () => {
    seed("bills", [bill("r1", { kind: "receivable", description: "Qpaozinho — semanal", amount: 900, accountId: "cora" })]);
    await say("Qpaozinho recebido");
    expect(card().text).toContain("conta a receber");
    await tap("Confirmar");
    expect(txs()[0]).toMatchObject({ type: "income", amount: 900, billId: "r1" });
  });

  it("Cancelar não grava nada", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", accountId: "cora" })]);
    await say("Marta lima pago");
    await tap("Cancelar");
    expect(getBill("b1").payments).toHaveLength(0);
    expect(lastMessage().text).toContain("Cancelado");
    expect(lastMessage().buttons).toHaveLength(0);
  });
});

describe("baixa pelo centro de custo (os grupos do /pagar)", () => {
  // Como na tela do dono: o /pagar agrupa por centro de custo, e as contas
  // são de motoristas, com a loja no nome. O centro vem do título ou da
  // categoria (mãe ou filha), igual ao relatório.
  beforeEach(() => {
    seed("costCenters", [
      { id: "rita", ownerId: OWNER, name: "Rita Chaves", createdAt: 0 },
      { id: "piac", ownerId: OWNER, name: "Piaccere Pizzaria", createdAt: 0 },
    ]);
    seed("categories", [
      category("mot", "Motoristas", { costCenterId: "rita" }),
      category("mot-d", "Diárias", { parentId: "mot" }),
    ]);
    seed("bills", [
      bill("d1", { description: "Motorista Ana Souza — Qpaozinho — 2 diária(s) + 23 corrida(s)", amount: 234, costCenterId: "rita", accountId: "cora" }),
      bill("d2", { description: "Motorista Bruno Lima — Qpaozinho — 6 diária(s) + 75 corrida(s)", amount: 762, categoryId: "mot-d", accountId: "cora" }),
      bill("d3", { description: "Motorista Ana Souza — Pizzaria Piaccere — 3 diária(s) + 17 corrida(s)", amount: 273, costCenterId: "piac", accountId: "cora" }),
      bill("d4", { description: "Motorista Caio Reis — Pizzaria Piaccere — 1 diária(s) + 5 corrida(s)", amount: 85, costCenterId: "piac", accountId: "cora" }),
      bill("old", { description: "Motorista Bruno Lima — Qpaozinho — 5 diária(s)", amount: 500, costCenterId: "rita", accountId: "cora", dueDate: shift(TODAY, -10) }),
      bill("fut", { description: "Motorista Ana Souza — Qpaozinho — 1 diária(s)", amount: 300, costCenterId: "rita", accountId: "cora", dueDate: shift(TODAY, 7) }),
    ]);
  });
  const paid = () => bills().filter((b) => b.payments.length > 0).map((b) => b.id).sort();
  /** O resumo como o dono lê (sem as marcas de negrito/itálico). */
  const view = () => card().text.replace(/<[^>]+>/g, "");

  it("'Rita Chaves pago hoje' (a frase da tela): só as do centro que vencem hoje", async () => {
    await say("Rita Chaves pago hoje");
    const c = view();
    expect(c).toContain("Rita Chaves · vencem");
    expect(c).toContain("2 de 2 marcado(s) · R$ 996,00");
    expect(c).not.toContain("Pizzaria Piaccere");
    expect(c).not.toContain("5 diária(s)"); // o atrasado do centro não entra
    expect(c).not.toContain("1 diária(s)"); // nem o de semana que vem
    await tap("Confirmar");
    expect(paid()).toEqual(["d1", "d2"]);
    expect(txs().map((t) => t.date)).toEqual([TODAY, TODAY]);
  });

  it("'Piaccere Pizzaria pago': acha o centro (as contas dizem 'Pizzaria Piaccere')", async () => {
    await say("Piaccere Pizzaria pago");
    expect(view()).toContain("2 de 2 marcado(s) · R$ 358,00");
    await tap("Confirmar");
    expect(paid()).toEqual(["d3", "d4"]);
  });

  it("o exemplo pedido — 'Rita chaves pago / Piaccere Pizzaria pago': um resumo por centro", async () => {
    await say("Rita chaves pago / Piaccere Pizzaria pago");
    const cards = messages().filter((m) => m.buttons.length > 0);
    expect(cards).toHaveLength(2);
    expect(cards[0].text).toContain("R$ 996,00");
    expect(cards[1].text).toContain("R$ 358,00");
  });

  it("'Rita Chaves e Piaccere pagos': os dois centros num resumo só", async () => {
    await say("Rita Chaves e Piaccere pagos");
    expect(view()).toContain("4 de 4 marcado(s) · R$ 1.354,00");
    await tap("Confirmar");
    expect(paid()).toEqual(["d1", "d2", "d3", "d4"]);
  });

  it("botões do resumo sem o 'Motorista' repetido: aparece quem é cada um", async () => {
    await say("Rita Chaves pago");
    const names = card().buttons.map((b) => b.text).filter((t) => t.startsWith("✅ ") && !t.includes("Confirmar"));
    expect(names).toEqual(["✅ Ana Souza — Qpaozinho — 2 diá… · R$ 234,00", "✅ Bruno Lima — Qpaozinho — 6 di… · R$ 762,00"]);
  });

  it("nada do centro vence hoje: mostra o atrasado mais recente, avisando, com pagamento hoje", async () => {
    db.store("bills").clear();
    seed("bills", [
      bill("a10", { description: "Motorista Ana Souza — Qpaozinho", amount: 100, costCenterId: "rita", accountId: "cora", dueDate: shift(TODAY, -10) }),
      bill("a3", { description: "Motorista Bruno Lima — Qpaozinho", amount: 200, costCenterId: "rita", accountId: "cora", dueDate: shift(TODAY, -3) }),
    ]);
    await say("Rita Chaves pago");
    expect(view()).toContain("Rita Chaves · vencem");
    expect(view()).toContain("nada vence hoje");
    expect(view()).toContain("Bruno Lima — Qpaozinho — R$ 200,00 · 🔴 vence");
    expect(view()).not.toContain("R$ 100,00");
    await tap("Confirmar");
    expect(paid()).toEqual(["a3"]);
    expect(txs()[0].date).toBe(TODAY);
  });

  it("'Rita Chaves pago ontem': as de ontem, com pagamento ontem", async () => {
    seed("bills", [bill("y", { description: "Motorista Caio Reis — Qpaozinho", amount: 90, costCenterId: "rita", accountId: "cora", dueDate: YESTERDAY })]);
    await say("Rita Chaves pago ontem");
    expect(view()).toContain("Rita Chaves · vencem");
    expect(view()).toContain("Pagamento: ontem");
    await tap("Confirmar");
    expect(paid()).toEqual(["y"]);
    expect(txs()[0].date).toBe(YESTERDAY);
  });

  it("'Rita Chaves atrasadas pagas': só as vencidas do centro", async () => {
    await say("Rita Chaves atrasadas pagas");
    expect(view()).toContain("Rita Chaves · atrasados");
    expect(view()).toContain("5 diária(s) — R$ 500,00");
    expect(view()).not.toContain("R$ 234,00");
    await tap("Confirmar");
    expect(paid()).toEqual(["old"]);
  });

  it("valor na frase: o total do centro marca o grupo; o de um título marca só ele; outro valor avisa", async () => {
    await say("Rita Chaves pago 996");
    expect(view()).toContain("2 de 2 marcado(s)");
    await say("Rita Chaves pago 234");
    expect(view()).toContain("1 de 2 marcado(s) · R$ 234,00");
    await say("Rita Chaves pago 100");
    expect(view()).toContain("não bate com nenhum título");
    expect(view()).toContain("2 de 2 marcado(s) · R$ 996,00");
  });

  it("motorista pelo nome: marca a conta de hoje, não a atrasada antiga", async () => {
    await say("Bruno Lima pago");
    expect(view()).toContain("1 de 2 marcado(s) · R$ 762,00");
    await tap("Confirmar");
    expect(paid()).toEqual(["d2"]);
  });

  it("o mesmo motorista em duas lojas hoje: marca as duas", async () => {
    await say("Ana Souza pago");
    expect(view()).toContain("2 de 3 marcado(s) · R$ 507,00");
    await tap("Confirmar");
    expect(paid()).toEqual(["d1", "d3"]);
  });

  it("/pagar hoje: um botão por centro, e o toque abre só aquele grupo", async () => {
    await say("/pagar hoje");
    expect(lastMessage().buttons.map((b) => b.text)).toEqual([
      "✅ Rita Chaves (2) · R$ 996,00",
      "✅ Piaccere Pizzaria (2) · R$ 358,00",
      "✅ Todos (4) · R$ 1.354,00",
    ]);
    for (const b of lastMessage().buttons) expect(Buffer.byteLength(b.data)).toBeLessThanOrEqual(64);
    await tap("Piaccere Pizzaria");
    expect(view()).toContain("Piaccere Pizzaria · vencem");
    expect(view()).toContain("2 de 2 marcado(s) · R$ 358,00");
    await tap("Confirmar");
    expect(paid()).toEqual(["d3", "d4"]);
  });

  // O caso real: o relatório saiu de manhã com o botão de um centro; à
  // noite, depois de um título novo do centro ter sido gerado (tela
  // Motoristas), o botão foi tocado. Ele dá baixa no que o relatório MOSTROU.
  const novoTitulo = () =>
    seed("bills", [
      bill("d5", { description: "Motorista Davi Rocha — Qpaozinho — 1 diária(s)", amount: 200, costCenterId: "rita", accountId: "cora" }),
    ]);
  const pay = (id: string, amount: number) =>
    db.collection("bills").doc(id).update({ payments: [{ id: "x", date: TODAY, amount }] });
  const tapData = (data: string) =>
    post({ callback_query: { id: "cb1", data, from: { id: 111 }, message: { message_id: 1, chat: CHAT } } });

  it("o relatório guarda o que cada botão mostrou; o botão leva só o relatório e o nº", async () => {
    await say("/pagar hoje");
    const [rep] = db.all<{ ownerId: string; chatId: string; picks: Array<{ items: Array<{ id: string }> }> }>("telegramReports");
    expect(rep).toMatchObject({ ownerId: OWNER, chatId: "111" });
    expect(rep.picks.map((p) => p.items.map((i) => i.id))).toEqual([["d1", "d2"], ["d3", "d4"], ["d3", "d1", "d2", "d4"]]);
    expect(lastMessage().buttons.map((b) => b.data)).toEqual([0, 1, 2].map((i) => `r:${rep.id}:${i}`));
  });

  it("título gerado depois do relatório: não entra na baixa sem um toque", async () => {
    await say("/pagar hoje");
    novoTitulo();
    await tap("Rita Chaves (2)");
    const c = view();
    expect(c).toContain("Mudou desde o relatório das");
    expect(c).toContain("🆕 1 entrou depois · R$ 200,00");
    expect(c).toContain("2 de 3 marcado(s) · R$ 996,00");
    expect(card().buttons.map((b) => b.text)).toContain("✅ Confirmar 2 · R$ 996,00");
    await tap("Confirmar");
    expect(paid()).toEqual(["d1", "d2"]);
  });

  it("o título novo entra com um toque consciente", async () => {
    await say("/pagar hoje");
    novoTitulo();
    await tap("Rita Chaves (2)");
    await tap(/🆕/);
    expect(view()).toContain("3 de 3 marcado(s) · R$ 1.196,00");
    await tap("Confirmar");
    expect(paid()).toEqual(["d1", "d2", "d5"]);
  });

  it("pago no app depois do relatório: avisa e fica de fora", async () => {
    await say("/pagar hoje");
    await pay("d1", 234);
    await tap("Rita Chaves (2)");
    expect(view()).toContain("✔️ 1 já foi quitado ou excluído: ficou de fora");
    expect(view()).toContain("Bruno Lima");
    expect(view()).not.toContain("Ana Souza");
    await tap("Confirmar");
    expect(getBill("d2").payments).toHaveLength(1);
  });

  it("todos os do botão já pagos: avisa, sem resumo", async () => {
    await say("/pagar hoje");
    await pay("d3", 273);
    await pay("d4", 85);
    await tap("Piaccere Pizzaria (2)");
    expect(alerts().at(-1)).toContain("já foram quitados ou excluídos");
    expect(db.all("telegramDrafts")).toHaveLength(0);
  });

  it("botão de um relatório de antes desta versão: manda o atualizado, sem dar baixa", async () => {
    await tapData(`n:p:${TODAY}:${TODAY}:rita`);
    expect(alerts().at(-1)).toContain("antes de uma atualização");
    expect(db.all("telegramDrafts")).toHaveLength(0);
    expect(paid()).toEqual([]);
    expect(lastMessage().buttons.map((b) => b.text)).toContain("✅ Rita Chaves (2) · R$ 996,00");
    expect(lastMessage().buttons.every((b) => b.data.startsWith("r:"))).toBe(true);

    await tapData("n:p:late");
    expect(lastMessage().buttons.map((b) => b.text)).toContain("🔴 Dar baixa: atrasados (1) · R$ 500,00");
    expect(db.all("telegramDrafts")).toHaveLength(0);
  });

  it("relatório de outro dono ou de outro chat não abre", async () => {
    const picks = [{ text: "x", billKind: "payable", start: TODAY, end: TODAY, center: null, items: [{ id: "d1", open: 234, due: TODAY }] }];
    db.seed("telegramReports", "deOutroDono", { ownerId: "intruso", chatId: "111", createdAt: Date.now(), picks });
    db.seed("telegramReports", "deOutroChat", { ownerId: OWNER, chatId: "222", createdAt: Date.now(), picks });
    await tapData("r:deOutroDono:0");
    expect(alerts().at(-1)).toContain("outro chat");
    await tapData("r:deOutroChat:0");
    expect(alerts().at(-1)).toContain("outro chat");
    expect(db.all("telegramDrafts")).toHaveLength(0);
  });

  it("a limpeza diária apaga os relatórios antigos; o botão deles pede o atualizado", async () => {
    await say("/pagar hoje");
    await say("/contas");
    expect(db.all("telegramReports")).toHaveLength(2);
    const [old] = db.all<{ createdAt: number }>("telegramReports");
    const { id, ...data } = old;
    db.seed("telegramReports", id, { ...data, createdAt: Date.now() - 8 * 24 * 60 * 60_000 });
    expect(await cleanupReports()).toBe(1);
    expect(await cleanupReports()).toBe(0);
    expect(db.all("telegramReports")).toHaveLength(1);
    await tapData(`r:${id}:0`);
    expect(alerts().at(-1)).toContain("antigo");
    expect(db.all("telegramDrafts")).toHaveLength(0);
  });

  it("centro sem nada em aberto: avisa e não cria resumo", async () => {
    db.store("bills").clear();
    await say("Piaccere Pizzaria pago");
    expect(lastMessage().text).toContain("Nenhuma conta a pagar em aberto");
    expect(lastMessage().text).toContain("Piaccere Pizzaria");
    expect(db.all("telegramDrafts")).toHaveLength(0);
  });
});

describe("baixa em lote por vencimento", () => {
  beforeEach(() => {
    seed("bills", [
      bill("h1", { description: "Marta Lima", amount: 350, accountId: "cora" }),
      bill("h2", { description: "Padaria Central", amount: 400, accountId: "bradesco" }),
      bill("h3", { description: "Aluguel", amount: 2000 }), // sem conta
      bill("am", { description: "Internet", amount: 120, dueDate: shift(TODAY, 1), accountId: "cora" }),
      bill("at", { description: "Energia", amount: 320, dueDate: shift(TODAY, -3), accountId: "cora" }),
      bill("pg", { description: "Água", amount: 80, accountId: "cora", payments: [{ id: "x", date: TODAY, amount: 80 }] }),
      bill("rc", { kind: "receivable", description: "Cliente", amount: 999, accountId: "cora" }),
    ]);
  });

  it("'contas a pagar hoje feito' marca só os que vencem hoje e estão em aberto", async () => {
    await say("Contas a pagar hoje feito");
    const c = card();
    expect(c.text).toContain("3 de 3 marcado(s)");
    expect(c.text).toContain("R$ 2.750,00");
    expect(c.text).not.toContain("Internet");
    expect(c.text).not.toContain("Energia");
    expect(c.text).not.toContain("Água");
    expect(c.text).not.toContain("Cliente");
  });

  it("desmarca um, escolhe conta só para o que faltava e confirma", async () => {
    await say("Contas a pagar hoje feito");
    await tap(/Padaria/); // desmarca
    expect(card().text).toContain("2 de 3 marcado(s)");
    await tap("Confirmar");
    expect(alerts().at(-1)).toContain("escolha a conta");
    await tap("Nubank");
    // A conta escolhida só preenche o título que não tinha conta.
    expect(card().text).toContain("só para os títulos sem conta");
    await tap("Confirmar");

    expect(getBill("h1").payments[0]).toMatchObject({ amount: 350, accountId: "cora" });
    expect(getBill("h3").payments[0]).toMatchObject({ amount: 2000, accountId: "nubank" });
    expect(getBill("h2").payments).toHaveLength(0);
    expect(txs()).toHaveLength(2);
    expect(card().text).toContain("2 conta(s) paga(s)");
    expect(card().text).toContain("R$ 2.350,00");
  });

  it("dá para usar a conta escolhida em todos", async () => {
    await say("Contas a pagar hoje feito");
    await tap("🏦 Conta");
    await tap("Nubank");
    await tap(/Usar Nubank em todos/);
    await tap("Confirmar");
    for (const id of ["h1", "h2", "h3"]) expect(getBill(id).payments[0].accountId).toBe("nubank");
  });

  it("Desfazer o lote reabre todos", async () => {
    await say("Contas a pagar hoje feito");
    await tap("🏦 Conta");
    await tap("Nubank");
    await tap("Confirmar");
    expect(txs()).toHaveLength(3);
    await tap("Desfazer");
    expect(txs()).toHaveLength(0);
    for (const id of ["h1", "h2", "h3"]) expect(getBill(id).payments).toHaveLength(0);
  });

  it("outra data e 'no vencimento' (um título só: o botão mostra a data dele)", async () => {
    await say("contas atrasadas pagas");
    expect(card().text).toContain("Energia");
    await tap("📅 Data");
    const due = shift(TODAY, -3);
    await tap(`📆 No vencimento (${due.slice(8, 10)}/${due.slice(5, 7)})`);
    expect(card().text).toContain("(no vencimento)");
    await tap("Confirmar");
    expect(getBill("at").payments[0].date).toBe(due);
  });

  it("digitar outra data: a resposta atualiza o resumo", async () => {
    await say("contas a pagar amanhã pago");
    expect(card().text).toContain("Internet");
    const old = card().id;
    await tap("📅 Data");
    await tap("Digitar outra data");
    expect(lastMessage().text).toContain("Digite a data");
    await say("ontem");
    expect(card().id).not.toBe(old);
    expect(card().text).toContain("ontem");
    await tap("Confirmar");
    expect(getBill("am").payments[0].date).toBe(YESTERDAY);
  });

  it("sem verbo é consulta: lista o dia com o botão de baixa", async () => {
    await say("contas a pagar hoje");
    const c = card();
    expect(c.text).toContain("Contas a pagar");
    expect(c.buttons.map((b) => b.text)).toEqual(["✅ Dar baixa nestes 3 título(s) · R$ 2.750,00"]);
    expect(db.all("telegramDrafts")).toHaveLength(0);
    await tap("Dar baixa nestes");
    expect(card().text).toContain("3 de 3 marcado(s)");
  });

  it("nenhum título no vencimento: avisa", async () => {
    await say(`contas a pagar ${shift(TODAY, 20).slice(8, 10)}/${shift(TODAY, 20).slice(5, 7)}/${shift(TODAY, 20).slice(0, 4)} pago`);
    expect(lastMessage().text).toContain("Nenhuma conta a pagar em aberto");
  });

  it("relatório /contas traz os botões de baixa (hoje e atrasados)", async () => {
    await say("/contas");
    const c = card();
    expect(c.buttons.map((b) => b.text)).toEqual([
      "✅ Dar baixa: vencem hoje (3) · R$ 2.750,00",
      "🔴 Dar baixa: atrasados (1) · R$ 320,00",
    ]);
    await tap("atrasados");
    expect(card().text).toContain("Energia");
    expect(card().text).toContain("R$ 320,00");
  });

  it("vínculo antigo: antes de mandar botões, passa a receber os toques", async () => {
    await say("Contas a pagar hoje feito");
    const set = sent.find((s) => s.method === "setWebhook")!;
    expect(set.body.allowed_updates).toEqual(["message", "callback_query"]);
    expect(set.body.url).toBe("https://app.test/api/telegram/webhook");
  });

  it("preview do Vercel não mexe no webhook do robô de produção", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    try {
      await say("Contas a pagar hoje feito");
      expect(card().buttons.length).toBeGreaterThan(0);
      expect(sent.some((s) => s.method === "getWebhookInfo" || s.method === "setWebhook")).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("despesa e receita novas", () => {
  it("'35,90 almoço nubank' → resumo → Confirmar cria o lançamento", async () => {
    await say("35,90 almoço nubank");
    const c = card();
    expect(c.text).toContain("Despesa");
    expect(c.text).toContain("R$ 35,90");
    expect(c.text).toContain("almoço");
    expect(c.text).toContain("Nubank");
    expect(txs()).toHaveLength(0);

    await tap("✅ Confirmar");
    const t = txs();
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({
      type: "expense", amount: 35.9, description: "almoço", accountId: "nubank", date: TODAY,
      ownerId: OWNER, categoryId: null, billId: null, notes: "Lançado pelo Telegram",
    });
    expect(t[0].dedupHash).toMatch(/^[0-9a-f]{8}$/);
    expect(db.all("auditLog").at(-1)).toMatchObject({ action: "manual_create", details: { via: "telegram", amount: 35.9 } });
    expect(card().text).toContain("Despesa lançada");
  });

  it("sem conta na frase: a primeira tela é a escolha da conta", async () => {
    await say("almoço 35");
    expect(card().buttons.map((b) => b.text)).toEqual(["Bradesco", "Cora", "Nubank", "❌ Cancelar"]);
    await tap("Cora");
    expect(card().buttons[0].text).toBe("✅ Confirmar");
    await tap("✅ Confirmar");
    expect(txs()[0]).toMatchObject({ accountId: "cora", amount: 35 });
  });

  it("escolhe categoria e subcategoria; o centro de custo vem da categoria", async () => {
    await say("35 almoço nubank");
    await tap("🗂 Categoria");
    await tap("Alimentação");
    await tap("Restaurante");
    expect(card().text).toContain("Alimentação › Restaurante");
    expect(card().text).toContain("Casa");
    await tap("✅ Confirmar");
    expect(txs()[0]).toMatchObject({ categoryId: "rest", costCenterId: "cc1" });
  });

  it("aprende: o próximo lançamento com a mesma descrição já vem classificado", async () => {
    await say("35 almoço nubank");
    await tap("🗂 Categoria");
    await tap("Alimentação");
    await tap("Restaurante");
    await tap("✅ Confirmar");

    await say("almoço 42");
    const c = card();
    expect(c.text).toContain("Nubank");
    expect(c.text).toContain("Alimentação › Restaurante");
    expect(c.buttons[0].text).toBe("✅ Confirmar");
    await tap("✅ Confirmar");
    expect(txs().find((t) => t.amount === 42)).toMatchObject({ accountId: "nubank", categoryId: "rest", costCenterId: "cc1" });
  });

  it("aprende também com o histórico do app", async () => {
    db.seed("transactions", "old", {
      ownerId: OWNER, type: "expense", description: "Uber", amount: 20, accountId: "cora", categoryId: "transp",
      costCenterId: "cc1", date: YESTERDAY, createdAt: 1, dedupHash: "x",
    });
    await say("uber 18,50");
    expect(card().text).toContain("Cora");
    expect(card().text).toContain("Transporte");
  });

  it("receita: pela frase ou trocando no botão", async () => {
    await say("recebi 1.200 cliente João cora");
    expect(card().text).toContain("Receita");
    await tap("✅ Confirmar");
    expect(txs()[0]).toMatchObject({ type: "income", amount: 1200, description: "cliente João", accountId: "cora" });

    await say("500 venda balcão cora");
    await tap("É receita");
    expect(card().text).toContain("Receita");
    await tap("✅ Confirmar");
    expect(txs().find((t) => t.amount === 500)).toMatchObject({ type: "income" });
  });

  it("/gasto e /receita", async () => {
    await say("/gasto 35,90 almoço nubank");
    expect(card().text).toContain("Despesa");
    await say("/receita 1200 cliente cora");
    expect(card().text).toContain("Receita");
    await say("/gasto");
    expect(lastMessage().text).toContain("/gasto 35,90 almoço nubank");
  });

  it("conta com taxa (ex.: Depix) e gasto vinculado: mostra no resumo e lança junto", async () => {
    seed("accounts", [
      account("depix", "Depix", {
        fee: { percent: 2, fixed: 0, onIncome: false, onExpense: true, onTransfer: false, categoryId: null, costCenterId: null },
        linkedFees: [{ id: "r1", accountId: "lbtc", percent: 0, fixed: 0.425, onIncome: false, onExpense: true, onTransfer: false, categoryId: null, costCenterId: null }],
      }),
      account("lbtc", "L-BTC"),
    ]);
    await say("100 fornecedor depix");
    expect(card().text).toContain("Taxa Depix: R$ 2,00");
    expect(card().text).toContain("Gasto em L-BTC: R$ 0,425");
    await tap("✅ Confirmar");

    const all = txs();
    expect(all).toHaveLength(3);
    const main = all.find((t) => t.description === "fornecedor")!;
    const fee = all.find((t) => t.description === "Taxa Depix — fornecedor")!;
    const linked = all.find((t) => t.accountId === "lbtc")!;
    expect(main).toMatchObject({ amount: 100, feeTransactionId: fee.id, feeAmount: 2, feeGross: 100, linkedFeeTransactionIds: [linked.id] });
    expect(fee).toMatchObject({ amount: 2, type: "expense", accountId: "depix", feeOfId: main.id });
    expect(linked).toMatchObject({ amount: 0.425, feeOfId: main.id });

    await tap("Desfazer");
    expect(txs()).toHaveLength(0);
    expect(db.all("auditLog").at(-1)).toMatchObject({ action: "manual_delete" });
  });

  it("gasto com nome de título em aberto: oferece dar baixa em vez de lançar em dobro", async () => {
    seed("bills", [bill("en", { description: "Energia", amount: 320, accountId: "cora" })]);
    await say("320 energia cora");
    expect(card().text).toContain("título em aberto parecido");
    await tap("É a baixa do título");
    expect(card().text).toContain("Dar baixa");
    await tap("Confirmar");
    expect(getBill("en").payments).toHaveLength(1);
    const t = txs();
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ billId: "en", amount: 320 });
  });

  it("'paguei 35 almoço' sem título com esse nome vira despesa", async () => {
    await say("paguei 35 almoço nubank");
    expect(card().text).toContain("Despesa");
    expect(card().text).toContain("almoço");
  });

  it("trocar valor e descrição pelo resumo", async () => {
    await say("35 almoço nubank");
    await tap("💲 Valor");
    await say("48,70");
    expect(card().text).toContain("R$ 48,70");
    await tap("✏️ Descrição");
    await say("Almoço com cliente");
    expect(card().text).toContain("Almoço com cliente");
    await tap("✅ Confirmar");
    expect(txs()[0]).toMatchObject({ amount: 48.7, description: "Almoço com cliente" });
  });

  it("toque duplo em Confirmar não lança em dobro", async () => {
    await say("35 almoço nubank");
    const c = card();
    const ok = c.buttons.find((b) => b.text === "✅ Confirmar")!;
    for (let i = 0; i < 3; i++) {
      await post({ callback_query: { id: "cb", data: ok.data, from: { id: 111 }, message: { message_id: c.id, chat: CHAT } } });
    }
    expect(txs()).toHaveLength(1);
  });
});

describe("o que não é pedido", () => {
  it("conversa solta recebe a ajuda, lendo só o vínculo e os centros de custo", async () => {
    const before = db.reads;
    await say("oi, tudo bem?");
    expect(lastMessage().text).toContain("Dar baixa em contas a pagar");
    // A busca do vínculo do chat e o único centro de custo (para os exemplos).
    expect(db.reads - before).toBe(2);
    // Os centros ficam alguns segundos em memória: a próxima só lê o vínculo.
    const again = db.reads;
    await say("valeu");
    expect(db.reads - again).toBe(1);
  });

  it("os comandos de consulta continuam funcionando", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", accountId: "cora" })]);
    await say("/pagar hoje");
    expect(lastMessage().text).toContain("Marta Lima");
    await say("/ajuda");
    expect(lastMessage().text).toContain("/contas");
  });
});

describe("quedas e resumos antigos", () => {
  const MIN = 60_000;
  const draft = () => db.all<{ status: string; createdAt: number; updatedAt: number }>("telegramDrafts")[0];
  const retap = (c: ReturnType<typeof card>, label: string) => {
    const b = c.buttons.find((x) => x.text.includes(label))!;
    return post({ callback_query: { id: "cb", data: b.data, from: { id: 111 }, message: { message_id: c.id, chat: CHAT } } });
  };

  it("servidor caiu depois de gravar uma baixa parcial: confirmar de novo não paga outra vez", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", amount: 500, accountId: "cora" })]);
    await say("Marta lima pago 200");
    const before = card();
    await tap("Confirmar");
    expect(getBill("b1").payments).toHaveLength(1);

    // A baixa foi gravada, mas o servidor caiu antes de anotar no resumo.
    const d = draft();
    db.seed("telegramDrafts", d.id, { ...d, status: "working", job: "commit", outcomes: [], updatedAt: Date.now() - 10 * MIN });
    await retap(before, "Confirmar"); // destrava
    await retap(before, "Confirmar"); // grava de novo

    expect(getBill("b1").payments).toHaveLength(1);
    expect(getBill("b1").payments[0].amount).toBe(200);
    expect(txs()).toHaveLength(1);
    expect(card().text).toContain("Baixa feita");
    // E o Desfazer continua valendo para a baixa reconhecida.
    await tap("Desfazer");
    expect(getBill("b1").payments).toHaveLength(0);
    expect(txs()).toHaveLength(0);
  });

  it("servidor caiu no meio de um lote: o que já foi baixado aparece e dá para desfazer", async () => {
    seed("bills", [
      bill("b1", { description: "Aluguel", amount: 100, accountId: "cora" }),
      bill("b2", { description: "Internet", amount: 50, accountId: "cora" }),
    ]);
    await say("contas a pagar hoje feito");
    const before = card();
    await tap("Confirmar");
    const d = draft() as unknown as { id: string; outcomes: unknown[] };
    db.seed("telegramDrafts", d.id, { ...d, status: "working", job: "commit", updatedAt: Date.now() - 10 * MIN });
    await retap(before, "Confirmar");
    expect(draft().status).toBe("done");
    expect(card().text).toContain("Baixa feita");
    expect(txs()).toHaveLength(2);
    await tap("Desfazer");
    expect(txs()).toHaveLength(0);
    expect(getBill("b1").payments).toHaveLength(0);
    expect(getBill("b2").payments).toHaveLength(0);
  });

  it("gravação em andamento: outro toque só avisa", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", amount: 350, accountId: "cora" })]);
    await say("Marta lima pago");
    const d = draft();
    db.seed("telegramDrafts", d.id, { ...d, status: "working", job: "commit", updatedAt: Date.now() });
    await tap("Confirmar");
    expect(alerts().at(-1)).toContain("Ainda processando");
    expect(getBill("b1").payments).toHaveLength(0);
  });

  it("resumo sem confirmação por mais de um dia expira e não grava", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", amount: 350, accountId: "cora" })]);
    await say("Marta lima pago");
    const d = draft();
    db.seed("telegramDrafts", d.id, { ...d, createdAt: Date.now() - 25 * 60 * MIN });
    await tap("Confirmar");
    expect(lastMessage().text).toContain("expirou");
    expect(lastMessage().buttons).toHaveLength(0);
    expect(getBill("b1").payments).toHaveLength(0);
    expect(draft().status).toBe("cancelled");
  });

  it("a limpeza diária apaga só os resumos antigos", async () => {
    await say("35 almoço nubank");
    await say("40 jantar nubank");
    const [old] = db.all<{ createdAt: number }>("telegramDrafts");
    db.seed("telegramDrafts", old.id, { ...old, createdAt: Date.now() - 8 * 24 * 60 * MIN });
    expect(await cleanupDrafts()).toBe(1);
    expect(db.all("telegramDrafts")).toHaveLength(1);
    expect(await cleanupDrafts()).toBe(0);
  });

  it("botão de um resumo já apagado avisa, sem gravar", async () => {
    await say("35 almoço nubank");
    const c = card();
    db.store("telegramDrafts").clear();
    await retap(c, "Confirmar");
    expect(alerts().at(-1)).toContain("não existe mais");
    expect(txs()).toHaveLength(0);
  });

  it("falha inesperada: a pessoa é avisada em vez de ficar sem resposta", async () => {
    seed("bills", [bill("b1", { description: "Marta Lima", amount: 350, accountId: "cora" })]);
    const original = db.collection.bind(db);
    db.collection = ((name: string) => {
      if (name === "bills") throw new Error("banco fora do ar");
      return original(name);
    }) as typeof db.collection;
    await say("Marta lima pago");
    expect(lastMessage().text).toContain("Algo deu errado");
  });
});

describe("atalhos", () => {
  it("só 'feito' dá baixa nas contas a pagar de hoje", async () => {
    seed("bills", [
      bill("b1", { description: "Aluguel", amount: 100, accountId: "cora" }),
      bill("b2", { description: "Internet", amount: 50, accountId: "cora", dueDate: shift(TODAY, 3) }),
    ]);
    await say("feito");
    expect(card().text).toContain("Aluguel");
    expect(card().text).not.toContain("Internet");
    await tap("Confirmar");
    expect(getBill("b1").payments).toHaveLength(1);
    expect(getBill("b2").payments).toHaveLength(0);
  });

  it("botão 'Dar baixa' do relatório abre o resumo do dia", async () => {
    seed("bills", [bill("b1", { description: "Aluguel", amount: 100, accountId: "cora" })]);
    await say("/contas");
    await tap(/baixa/i);
    expect(card().text).toContain("Aluguel");
    await tap("Confirmar");
    expect(getBill("b1").payments).toHaveLength(1);
  });

  it("muitos títulos num dia: o resumo cabe numa mensagem do Telegram", async () => {
    seed(
      "bills",
      Array.from({ length: 45 }, (_, i) =>
        bill(`b${i}`, { description: `Fornecedor de materiais de construção número ${i} — parcela mensal`, amount: 1000 + i, accountId: "cora" }),
      ),
    );
    await say("contas a pagar hoje feito");
    const raw = sent.filter((x) => x.method === "sendMessage").at(-1)!;
    expect(raw.body.text!.length).toBeLessThanOrEqual(4096);
    for (const row of raw.body.reply_markup!.inline_keyboard!) {
      for (const b of row) expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    }
    // O que não coube é avisado, não some em silêncio.
    expect(card().text).toMatch(/45|mais \d+/);
  });
});

describe("botões fixos e ajuda com os centros do dono", () => {
  const GROUP = { id: -500, type: "group", title: "Financeiro" };
  /** A última mensagem como saiu para o Telegram (HTML cru e botões fixos). */
  const lastSent = () => sent.filter((x) => x.method === "sendMessage").at(-1)!;
  const menuTexts = (s: Sent) => (s.body.reply_markup?.keyboard ?? []).flat().map((b) => b.text);
  const BUTTONS = ["📋 A pagar hoje", "📅 A pagar amanhã", "📊 Resumo do dia", "❓ Ajuda"];
  const removeCenter = () => db.collection("costCenters").doc("cc1").delete();

  it("/ajuda no privado: botões fixos e exemplos com os centros do dono", async () => {
    seed("costCenters", [{ id: "cc2", ownerId: OWNER, name: "Obra Norte", createdAt: 0 }]);
    await say("/ajuda");
    const m = lastSent();
    expect(menuTexts(m)).toEqual(BUTTONS);
    expect(m.body.reply_markup).toMatchObject({
      is_persistent: true,
      resize_keyboard: true,
      input_field_placeholder: "Ex.: Casa pago · 35,90 almoço",
    });
    const t = m.body.text!;
    expect(t).toContain("<code>Casa pago</code> — as do centro de custo Casa que vencem hoje");
    expect(t).toContain("<code>Casa e Obra Norte pagos</code> — dois centros de uma vez");
    expect(t).toContain("<code>Casa pago ontem</code>");
    expect(t).toContain("<code>Casa atrasadas pagas</code>");
    expect(t).toContain("Os botões embaixo do campo de texto");
    expect(t).not.toContain("Rita Chaves");
  });

  it("o exemplo da ajuda funciona: 'Casa pago' abre a baixa do centro", async () => {
    seed("bills", [bill("b1", { description: "Feira", categoryId: "alim", accountId: "cora" })]);
    await say("Casa pago");
    expect(card().text).toContain("Casa · vencem");
    expect(card().text).toContain("Feira");
  });

  it("📋 A pagar hoje e 📅 A pagar amanhã viram o /pagar do dia", async () => {
    seed("bills", [
      bill("h", { description: "Aluguel", accountId: "cora" }),
      bill("a", { description: "Internet", dueDate: shift(TODAY, 1), accountId: "cora" }),
    ]);
    await say("📋 A pagar hoje");
    expect(lastMessage().text).toContain("(hoje)");
    expect(lastMessage().text).toContain("Aluguel");
    expect(lastMessage().text).not.toContain("Internet");
    await say("📅 A pagar amanhã");
    expect(lastMessage().text).toContain("(amanhã)");
    expect(lastMessage().text).toContain("Internet");
  });

  it("📊 Resumo do dia manda os três relatórios do /tudo", async () => {
    await say("📊 Resumo do dia");
    const all = messages().map((m) => m.text).join("\n");
    expect(all).toContain("📋 Contas a pagar");
    expect(all).toContain("📊 Gastos por categoria");
    expect(all).toContain("🏢 Resultado por centro de custo");
  });

  it("❓ Ajuda traz a ajuda; o texto digitado sem emoji ou acento também vale", async () => {
    await say("❓ Ajuda");
    expect(menuTexts(lastSent())).toEqual(BUTTONS);
    expect(lastSent().body.text).toContain("Dar baixa em contas a pagar");
    await say("a pagar amanha");
    expect(lastMessage().text).toContain("(amanhã)");
  });

  it("conversa solta no privado também devolve os botões fixos", async () => {
    await say("oi");
    expect(menuTexts(lastSent())).toEqual(BUTTONS);
  });

  it("um botão fixo encerra a pergunta que estava em aberto", async () => {
    db.seed("telegramSettings", OWNER, {
      ownerId: OWNER, chatId: "111", enabled: true, linkCode: null, updatedAt: 0,
      awaiting: { draftId: "d1", field: "date", at: Date.now() },
    });
    seed("bills", [bill("h", { description: "Aluguel", accountId: "cora" })]);
    await say("📋 A pagar hoje");
    expect(lastMessage().text).toContain("Aluguel");
    expect(db.get<{ awaiting: unknown }>("telegramSettings", OWNER)!.awaiting).toBeNull();
  });

  it("no grupo, o texto dos botões é conversa: o robô fica quieto", async () => {
    db.seed("telegramSettings", OWNER, { ownerId: OWNER, chatId: "-500", enabled: true, updatedAt: 0 });
    const before = sent.length;
    await say("ajuda", GROUP, 222);
    await say("📋 A pagar hoje", GROUP, 222);
    expect(sent.length).toBe(before);
  });

  it("/ajuda no grupo: só as consultas, sem botões fixos", async () => {
    db.seed("telegramSettings", OWNER, { ownerId: OWNER, chatId: "-500", enabled: true, updatedAt: 0 });
    await say("/ajuda", GROUP, 222);
    const m = lastSent();
    expect(m.body.reply_markup).toBeUndefined();
    expect(m.body.text).toContain("/contas");
    expect(m.body.text).not.toContain("Dar baixa");
  });

  it("chat privado sem vínculo: avisa e tira os botões fixos que sobraram", async () => {
    db.seed("telegramSettings", OWNER, { ownerId: OWNER, chatId: null, enabled: false, linkCode: null, updatedAt: 0 });
    await say("📋 A pagar hoje");
    expect(lastSent().body.text).toContain("não está vinculado");
    expect(lastSent().body.reply_markup).toEqual({ remove_keyboard: true });
    await say("/ajuda");
    expect(lastSent().body.reply_markup).toEqual({ remove_keyboard: true });
    expect(lastSent().body.text).toContain("vincule este chat");
    expect(lastSent().body.text).not.toContain("Dar baixa");
  });

  it("dono sem centro de custo: só os exemplos que servem para qualquer um", async () => {
    await removeCenter();
    await say("/ajuda");
    const m = lastSent();
    expect(m.body.text).not.toContain("centro de custo Casa");
    expect(m.body.text).toContain("<code>Fulano pago ontem</code>");
    expect(m.body.text).toContain("um botão dá baixa direto do relatório");
    expect(m.body.reply_markup?.input_field_placeholder).toBe("Ex.: contas a pagar hoje feito · 35,90 almoço");
  });

  it("nome do centro com HTML vai escapado; nome comprido não estoura a dica do campo", async () => {
    await removeCenter();
    const name = "Sócios A&B <Matriz> — unidade de distribuição da região norte";
    seed("costCenters", [{ id: "cc9", ownerId: OWNER, name, createdAt: 0 }]);
    await say("/ajuda");
    const m = lastSent();
    expect(m.body.text).toContain("<code>Sócios A&amp;B &lt;Matriz&gt; — unidade de distribuição da região norte pago</code>");
    expect(m.body.reply_markup!.input_field_placeholder!.length).toBeLessThanOrEqual(64);
  });

  it("vínculo pelo privado: exemplo com o centro do dono e botões fixos", async () => {
    db.seed("telegramSettings", OWNER, { ownerId: OWNER, chatId: null, enabled: false, linkCode: "cod123", updatedAt: 0 });
    await say("/start cod123");
    const linked = sent.find((x) => x.method === "sendMessage" && x.body.text?.includes("Vinculado"))!;
    expect(linked.body.text).toContain("<code>Casa pago</code>");
    expect(menuTexts(linked)).toEqual(BUTTONS);
  });

  it("vínculo por um grupo: sem botões fixos", async () => {
    db.seed("telegramSettings", OWNER, { ownerId: OWNER, chatId: null, enabled: false, linkCode: "cod123", updatedAt: 0 });
    await say("/start cod123", GROUP, 222);
    const linked = sent.find((x) => x.method === "sendMessage" && x.body.text?.includes("Vinculado"))!;
    expect(linked.body.reply_markup).toBeUndefined();
    expect(linked.body.text).toContain("chat <b>privado</b>");
  });

  it("/start num chat já vinculado: ajuda e botões fixos de volta", async () => {
    await say("/start");
    expect(menuTexts(lastSent())).toEqual(BUTTONS);
    expect(lastSent().body.text).toContain("Dar baixa em contas a pagar");
  });
});

describe("baixa por linha (o /baixa_… no fim de cada linha dos relatórios)", () => {
  const GROUP = { id: -500, type: "group", title: "Financeiro" };
  const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
  const report = () => messages().map((m) => m.text).join("\n");

  beforeEach(() => {
    seed("bills", [
      bill("clube", { description: "Clube", amount: 150, dueDate: shift(TODAY, -75), accountId: "cora" }),
      bill("condo", { description: "Condomínio", amount: 870, dueDate: shift(TODAY, -75), accountId: "cora" }),
      bill("hoje", { description: "Aluguel", amount: 1200, accountId: "nubank" }),
    ]);
  });

  it("/contas no privado: cada linha leva o link da baixa do seu título", async () => {
    await say("/contas");
    const r = report();
    expect(r).toContain(`Clube · R$ 150,00 · ${settleLink("clube")}`);
    expect(r).toContain(`Condomínio · R$ 870,00 · ${settleLink("condo")}`);
    expect(r).toContain(`Aluguel · R$ 1.200,00 · ${settleLink("hoje")}`);
  });

  it("tocar no link abre o resumo só daquele título; Confirmar baixa só ele", async () => {
    await say(settleLink("condo"));
    const c = card();
    expect(c.text).toContain("Condomínio");
    expect(c.text).not.toContain("Clube");
    expect(c.buttons.map((b) => b.text)).toContain("✅ Confirmar baixa · R$ 870,00");
    await tap("Confirmar");
    expect(getBill("condo").payments).toHaveLength(1);
    expect(getBill("condo").payments[0].date).toBe(TODAY);
    expect(getBill("clube").payments).toHaveLength(0);
    expect(getBill("hoje").payments).toHaveLength(0);
  });

  it("conta antiga paga em dia: 📆 No vencimento grava o pagamento na data do vencimento", async () => {
    const due = shift(TODAY, -75);
    await say(settleLink("clube"));
    await tap("📅 Data");
    await tap(`📆 No vencimento (${ddmm(due)})`);
    expect(card().text).toContain("(no vencimento)");
    await tap("Confirmar");
    expect(getBill("clube").payments[0].date).toBe(due);
  });

  it("conta que ainda não venceu: sem o botão 'no vencimento' (seria hoje mesmo)", async () => {
    await say(settleLink("hoje"));
    await tap("📅 Data");
    expect(card().buttons.map((b) => b.text).join(" | ")).not.toContain("vencimento");
  });

  it("link de um título já quitado ou que não existe: avisa, sem resumo", async () => {
    await say(settleLink("condo"));
    await tap("Confirmar");
    await say(settleLink("condo"));
    expect(lastMessage().text).toContain("<b>Condomínio</b> já está quitado");
    await say("/baixa_zzzzzz");
    expect(lastMessage().text).toContain("Não achei esse título");
  });

  it("/pagar e /receber no privado também têm o link; o de receber abre a baixa de conta a receber", async () => {
    seed("bills", [bill("rec", { kind: "receivable", description: "Cliente Ana", amount: 300, accountId: "cora" })]);
    await say("/pagar hoje");
    expect(lastMessage().text).toContain(settleLink("hoje"));
    await say("/receber hoje");
    expect(lastMessage().text).toContain(settleLink("rec"));
    await say(settleLink("rec"));
    expect(card().text).toContain("Dar baixa — conta a receber");
    await tap("Confirmar");
    expect(getBill("rec").payments).toHaveLength(1);
  });

  it("/pagar <dia> traz também o trabalhado nesse dia com outro vencimento, em mensagem à parte e sem botão de baixa em grupo", async () => {
    const far = "2099-01-05";
    seed("bills", [bill("mot", { description: "Motorista Ana", amount: 310, dueDate: far, accountId: "cora" })]);
    const ride = { driverId: "d", clientId: "q", date: TODAY, diarias: 0, corridas: 0, notes: null, createdAt: 0, createdBy: "x", billId: "mot" };
    seed("rides", [{ id: "r1", ownerId: OWNER, ...ride }]);
    db.seed("rides", "alheio", { ownerId: "outro", ...ride, billId: "hoje" });
    await say("/pagar hoje");
    const [dia, trabalhado] = messages().slice(-2);
    expect(dia.text).not.toContain("Motorista Ana");
    expect(dia.buttons.length).toBeGreaterThan(0);
    expect(trabalhado.text).toContain("🚚 Trabalhado em");
    expect(trabalhado.text).toContain("Motorista Ana — <b>R$ 310,00</b> · vence 05/01/2099");
    expect(trabalhado.text).toContain(settleLink("mot"));
    expect(trabalhado.buttons).toHaveLength(0);
    await say("/receber hoje");
    expect(lastMessage().text).not.toContain("Trabalhado em");
  });

  it("dois títulos com o mesmo código (raríssimo): mostra os dois, sem marcar nenhum", async () => {
    // Acha dois ids com o mesmo código (determinístico).
    const seen = new Map<string, string>();
    let pair: [string, string] | null = null;
    for (let i = 0; !pair && i < 2_000_000; i++) {
      const id = `t${i}`;
      const code = settleLink(id);
      const other = seen.get(code);
      if (other) pair = [other, id];
      else seen.set(code, id);
    }
    const [a, b] = pair!;
    seed("bills", [
      bill(a, { description: "Primeiro", accountId: "cora" }),
      bill(b, { description: "Segundo", accountId: "cora" }),
    ]);
    await say(settleLink(a));
    const c = card();
    expect(c.text).toContain("Qual destes?");
    expect(c.text).toContain("0 de 2 marcado(s)");
    expect(c.buttons.some((x) => x.text.startsWith("✅ Confirmar"))).toBe(false);
  });

  it("no grupo: relatório sem links, e o link digitado não grava nada", async () => {
    db.seed("telegramSettings", OWNER, { ownerId: OWNER, chatId: "-500", enabled: true, updatedAt: 0 });
    await say("/contas", GROUP, 222);
    expect(report()).not.toContain("/baixa_");
    await say(settleLink("condo"), GROUP, 222);
    expect(lastMessage().text).toContain("chat privado");
    expect(db.all("telegramDrafts")).toHaveLength(0);
  });

  it("a ajuda explica o link do fim da linha", async () => {
    await say("/ajuda");
    expect(lastMessage().text).toContain("/baixa_…");
  });
});

describe("/recebimentos", () => {
  // Datas no passado fixo, para não depender do dia em que o teste roda.
  const income = (id: string, date: string, amount: number, p: Partial<Transaction> = {}): Transaction => ({
    ownerId: OWNER, date, amount, type: "income", description: id, accountId: "cora", dedupHash: id, createdAt: 0, ...p, id,
  });
  beforeEach(() => {
    seed("contacts", [
      { id: "ct2", ownerId: OWNER, name: "Marta Lopes", kind: "customer", createdAt: 0 },
      { id: "ct3", ownerId: OWNER, name: "Padaria Sol", kind: "customer", createdAt: 0 },
    ]);
    seed("transactions", [
      income("s1", "2025-03-07", 855, { contactId: "ct3", description: "Padaria Sol — Semanal" }),
      income("s2", "2025-03-14", 855, { description: "Pix recebido PADARIA SOL" }),
      income("m1", "2025-03-10", 5200, { billId: "bm" }),
      income("o1", "2025-03-11", 300, { contactId: "ct1" }),
      income("f1", "2025-02-10", 4000, { contactId: "ct3", description: "Padaria Sol — Mensal" }),
    ]);
    seed("bills", [
      bill("bm", { kind: "receivable", contactId: "ct3", description: "Padaria Sol — Mensal — março", amount: 5200 }),
      bill("ab", { kind: "receivable", contactId: "ct3", description: "Padaria Sol — Semanal", amount: 855, dueDate: "2025-03-28" }),
    ]);
  });

  it("um cliente num mês: grupos, contas, comparação e o que está em aberto", async () => {
    await say("/recebimentos Padaria Sol março 2025");
    const t = lastMessage().text;
    expect(t).toContain("💰 <b>Padaria Sol</b> — março/2025");
    expect(t).toContain("Total recebido: <b>R$ 6.910,00</b> · 3 recebimento(s)");
    expect(t).toContain("<b>Semanais</b> (1) · R$ 855,00");
    // Pix do banco sem "semanal" na descrição: entra pelo nome, em Outros.
    expect(t).toContain("<b>Outros</b> (1) · R$ 855,00");
    expect(t).toContain("<b>Mensais</b> (1) · R$ 5.200,00");
    expect(t).toContain("14/03  R$ 855,00  Cora  ≈");
    expect(t).toContain("📊 Fevereiro/2025: R$ 4.000,00 (+72,8%)");
    expect(t).toContain("28/03 (venceu)  R$ 855,00  Padaria Sol — Semanal");
    // Só leitura: nada gravado.
    expect(txs()).toHaveLength(5);
  });

  it("nome com mais de um cliente: botões para escolher, e o toque manda o relatório", async () => {
    await say("/recebimentos Marta mar/2025");
    const c = card();
    expect(c.text).toContain('Achei mais de um cliente com "<b>Marta</b>"');
    expect(c.buttons.map((b) => b.text)).toEqual(["Marta Lima", "Marta Lopes"]);
    await tap("Marta Lima");
    const t = lastMessage().text;
    expect(t).toContain("💰 <b>Marta Lima</b> — março/2025");
    expect(t).toContain("Total recebido: <b>R$ 300,00</b> · 1 recebimento(s)");
  });

  it("sem cliente: o ranking do período", async () => {
    await say("/recebimentos março 2025");
    const t = lastMessage().text;
    expect(t).toContain("Total: <b>R$ 7.210,00</b> · 4 recebimento(s)");
    expect(t).toContain("1. Padaria Sol — R$ 6.910,00 (3)");
    expect(t).toContain("2. Marta Lima — R$ 300,00 (1)");
  });

  it("cliente da tela Clientes, pedido pela categoria dele", async () => {
    seed("clients", [{ id: "cl1", ownerId: OWNER, name: "Padaria Sol", contactId: "ct3", categoryId: "catLia", createdAt: 0 }]);
    seed("categories", [{ id: "catLia", ownerId: OWNER, name: "Dona Lia", kind: "income", parentId: null, createdAt: 0 }]);
    seed("transactions", [income("c1", "2025-03-20", 90, { categoryId: "catLia", description: "12% do faturamento" })]);
    await say("/recebimentos Dona Lia março 2025");
    const t = lastMessage().text;
    expect(t).toContain("💰 <b>Padaria Sol</b> — março/2025");
    expect(t).toContain("Total recebido: <b>R$ 7.000,00</b> · 4 recebimento(s)");
  });

  it("dois clientes sem contato: o botão leva o cliente", async () => {
    seed("clients", [
      { id: "cl1", ownerId: OWNER, name: "Orla Tintas", categoryId: null, createdAt: 0 },
      { id: "cl2", ownerId: OWNER, name: "Orla Lanches", categoryId: null, createdAt: 0 },
    ]);
    seed("transactions", [income("c1", "2025-03-20", 90, { description: "Pix Orla Tintas" })]);
    await say("/recebimentos Orla mar/2025");
    await tap("Orla Tintas");
    expect(lastMessage().text).toContain("Total recebido: <b>R$ 90,00</b> · 1 recebimento(s)");
  });

  it("sem período e com o mês atual vazio: o mês passado, também pelos botões", async () => {
    const now = todayBr();
    const [y, m] = now.split("-").map(Number);
    const last = m === 1 ? `${y - 1}-12-10` : `${y}-${String(m - 1).padStart(2, "0")}-10`;
    seed("transactions", [
      income("p1", last, 90, { contactId: "ct3" }),
      income("p2", last, 70, { contactId: "ct2" }),
      income("p3", now, 5, { contactId: "ct1" }),
    ]);
    await say("/recebimentos Padaria Sol");
    expect(lastMessage().text).toContain("ainda sem recebimentos: mostrando o mês passado");
    expect(lastMessage().text).toContain("Total recebido: <b>R$ 90,00</b>");
    await say("/recebimentos Marta");
    await tap("Marta Lopes");
    expect(lastMessage().text).toContain("Total recebido: <b>R$ 70,00</b>");
    await say("/recebimentos Marta");
    await tap("Marta Lima");
    expect(lastMessage().text).toContain("Total recebido: <b>R$ 5,00</b>");
  });

  it("nome só com título em aberto: mostra o que está em aberto", async () => {
    seed("bills", [bill("zz", { kind: "receivable", contactId: null, description: "Zebedeu frete", amount: 40, dueDate: "2025-03-09" })]);
    await say("/recebimentos Zebedeu março 2025");
    expect(lastMessage().text).toContain("Ainda em aberto no período: 1 título(s)");
  });

  it("nome desconhecido: avisa em vez de dizer que nada foi recebido", async () => {
    await say("/recebimentos Zebedeu março 2025");
    expect(lastMessage().text).toContain("Não achei nenhum cliente, contato ou categoria");
  });

  it("em grupo: sem botões, pede o nome completo", async () => {
    db.seed("telegramSettings", OWNER, { ownerId: OWNER, chatId: "-500", enabled: true, updatedAt: 0 });
    await say("/recebimentos Marta mar/2025", { id: -500, type: "group", title: "Sócios" });
    const m = lastMessage();
    expect(m.buttons).toEqual([]);
    expect(m.text).toContain("Escreva o nome completo");
  });
});
