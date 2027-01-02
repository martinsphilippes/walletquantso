// WalletQuantso — Telegram (server-only).
//
// Fala com a Bot API usando o token do robô (TELEGRAM_BOT_TOKEN, só no
// servidor). Guarda a vinculação de cada dono em telegramSettings/{ownerId}
// via Admin SDK: o navegador nunca lê essa coleção diretamente, então as
// regras do Firestore não precisam mudar.

import crypto from "node:crypto";
import { getAdminDb } from "./firebase-admin";
import { buildPayablesMessages } from "@/lib/reports/payables-telegram";
import { buildExpensesMessages } from "@/lib/reports/expenses-telegram";
import { buildCostCenterDetailMessages, buildCostCentersMessages } from "@/lib/reports/costcenters-telegram";
import { buildDayBillsMessages, buildWorkedDayMessages, HELP_DATES, parseDateArg, type DateRange } from "@/lib/reports/day-telegram";
import { esc, receiptsCallback, type Button } from "@/lib/telegram/cards";
import {
  anyReceipt,
  buildClientReceiptsMessages,
  buildReceiptsRankingMessages,
  clientById,
  clientReceipts,
  defaultPeriod,
  findClients,
  splitQuery,
  unknownClientMessage,
  type ClientOption,
  type Period,
  type ReceiptsData,
} from "@/lib/reports/receipts-telegram";
import {
  dayReportPicks,
  payablesReportPicks,
  pickButtons,
  type ReportDoc,
  type ReportPick,
} from "@/lib/telegram/report-picks";
import type { AskField } from "@/lib/telegram/draft";
import { menuMarkup } from "@/lib/telegram/menu";
import { todayBr } from "@/lib/br/date";
import type { Account, Bill, Category, Client, Contact, CostCenter, RideEntry, Transaction } from "@/types";

export interface TelegramSettings {
  ownerId: string;
  /** Chat vinculado (null até a pessoa mandar /start com o código). */
  chatId: string | null;
  chatName?: string | null;
  /** Código de uma vez usado no link t.me/<bot>?start=<código>. */
  linkCode: string | null;
  /** Envio diário ligado. */
  enabled: boolean;
  linkedAt?: number | null;
  lastSentAt?: number | null;
  lastError?: string | null;
  /**
   * Pergunta em aberto num resumo ("digite a data"): a próxima mensagem de
   * texto do chat é a resposta, não um pedido novo.
   */
  awaiting?: { draftId: string; field: AskField; at: number } | null;
  updatedAt: number;
}

const COLLECTION = "telegramSettings";
/** Botões de baixa de cada relatório enviado: os títulos que cada um mostrou. */
export const REPORTS = "telegramReports";
/** Botões de relatório valem por isto (depois, o robô pede o relatório atualizado). */
const REPORT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

function token(): string {
  const t = process.env.TELEGRAM_BOT_TOKEN;
  if (!t) throw new Error("TELEGRAM_BOT_TOKEN não configurado no servidor.");
  return t;
}

async function api<T>(method: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; result?: T; description?: string };
  if (!json.ok) throw new Error(`Telegram: ${json.description ?? res.statusText}`);
  return json.result as T;
}

const inlineKeyboard = (keyboard: Button[][]) => ({
  inline_keyboard: keyboard.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))),
});

/**
 * Botões fixos embaixo do campo de texto (ver lib/telegram/menu): mostrar,
 * com a dica do campo, ou tirar.
 */
export type Menu = { placeholder: string } | "remove";

/**
 * Envia uma mensagem em HTML, opcionalmente com botões. Devolve o id da
 * mensagem (para editar depois, quando o resumo muda). `menu`: botões fixos
 * do chat; o Telegram aceita um tipo de botão por mensagem, então só vale
 * numa mensagem sem `keyboard`.
 */
export async function sendMessage(chatId: string, html: string, keyboard?: Button[][], menu?: Menu): Promise<number> {
  const withButtons = !!keyboard && keyboard.length > 0;
  // Botão só funciona se o Telegram entregar os toques a este servidor.
  if (withButtons) await ensureWebhook().catch(() => {});
  const markup = withButtons
    ? inlineKeyboard(keyboard)
    : menu === "remove"
      ? { remove_keyboard: true }
      : menu
        ? menuMarkup(menu.placeholder)
        : null;
  const sent = await api<{ message_id: number }>("sendMessage", {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...(markup ? { reply_markup: markup } : {}),
  });
  return sent.message_id;
}

/** Troca o texto e os botões de uma mensagem já enviada (o resumo). */
export async function editMessage(
  chatId: string,
  messageId: number,
  html: string,
  keyboard: Button[][] = [],
): Promise<void> {
  try {
    await api("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: html,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: inlineKeyboard(keyboard),
    });
  } catch (err) {
    // Tocar duas vezes no mesmo botão não muda nada: o Telegram recusa a
    // edição idêntica, e isso não é erro.
    if (!/not modified/i.test((err as Error).message)) throw err;
  }
}

/** Encerra o "carregando" do botão tocado; `text` aparece como aviso. */
export async function answerCallback(id: string, text?: string, alert = false): Promise<void> {
  await api("answerCallbackQuery", {
    callback_query_id: id,
    ...(text ? { text: text.slice(0, 190), show_alert: alert } : {}),
  }).catch(() => {});
}

/**
 * Chat privado? No Telegram, grupos e canais têm id negativo. Só o chat
 * privado grava — então só ele recebe botões de baixa nos relatórios.
 */
export const isPrivateChat = (chatId: string): boolean => !chatId.startsWith("-");

/** Nome de usuário do robô (para montar o link t.me/...). */
export async function botUsername(): Promise<string> {
  const me = await api<{ username?: string }>("getMe", {});
  if (!me.username) throw new Error("O robô não tem nome de usuário.");
  return me.username;
}

/** Comandos do robô, como aparecem no menu "/" do Telegram. */
export const BOT_COMMANDS: Array<{ command: string; description: string }> = [
  { command: "gasto", description: "Lançar despesa: /gasto 35,90 almoço" },
  { command: "receita", description: "Lançar receita: /receita 1200 cliente" },
  { command: "tudo", description: "Os três relatórios de uma vez" },
  { command: "contas", description: "Contas a pagar em aberto, por conta" },
  { command: "gastos", description: "Gastos do mês por categoria" },
  { command: "centros", description: "Resultado do mês por centro de custo" },
  { command: "centro", description: "Detalhe de um centro: /centro nome" },
  { command: "pagar", description: "A pagar de um dia: /pagar 25/09" },
  { command: "receber", description: "A receber de um dia: /receber sexta" },
  { command: "recebimentos", description: "Quanto um cliente pagou: /recebimentos nome dezembro" },
  { command: "ajuda", description: "Lista de comandos" },
];

/**
 * Como dar baixa e lançar escrevendo (HTML). Os exemplos usam os centros de
 * custo do próprio dono (`centers`, na ordem em que devem aparecer); sem
 * centro cadastrado, ficam só os exemplos que servem para qualquer um.
 */
export function helpWrite(centers: string[] = []): string {
  const [c1, c2] = centers.map(esc);
  return [
    "<b>Dar baixa em contas a pagar</b> (escreva do seu jeito)",
    ...(c1 ? [`• <code>${c1} pago</code> — as do centro de custo ${c1} que vencem hoje (os grupos do /pagar)`] : []),
    ...(c2 ? [`• <code>${c1} e ${c2} pagos</code> — dois centros de uma vez`] : []),
    "• <code>Fulano pago</code> — o título com esse nome (o de hoje, se houver)",
    `• <code>${c1 ?? "Fulano"} pago ontem</code> ou <code>Fulano pago 200</code> — com data ou valor parcial`,
    ...(c1 ? [`• <code>${c1} atrasadas pagas</code> — as vencidas do centro`] : []),
    "• <code>contas a pagar hoje feito</code> — todas as que vencem hoje",
    "• <code>contas a pagar 20/12 pago</code> — as de outra data",
    "• <code>Fulano recebido</code> — baixa em conta a receber",
    "• Nos relatórios (/contas, /pagar), o <code>/baixa_…</code> no fim de cada linha dá baixa só naquela conta",
    c1
      ? "• No <code>/pagar hoje</code>, cada centro de custo tem um botão de baixa — só para as contas que aparecem no relatório"
      : "• No <code>/pagar hoje</code>, um botão dá baixa direto do relatório — só nas contas que aparecem nele",
    "",
    "<b>Lançar despesa ou receita</b>",
    "• <code>35,90 almoço nubank</code> — despesa",
    "• <code>recebi 1.200 cliente João</code> — receita",
    "",
    "Antes de gravar, o robô mostra um resumo: você confere, ajusta pelos botões e toca em <b>Confirmar</b>. " +
      "Depois de gravado ainda dá para <b>Desfazer</b>. Várias linhas numa mensagem viram vários pedidos.",
  ].join("\n");
}

/**
 * Texto de ajuda (HTML). `write`: inclui como dar baixa e lançar, com os
 * exemplos dos centros de custo do dono — só faz sentido no chat privado, o
 * único que grava (e o único com os botões fixos).
 */
export function helpText(write = true, centers: string[] = []): string {
  return (
    (write ? `${helpWrite(centers)}\n\n` : "") +
    "<b>Consultas</b>\n" +
    BOT_COMMANDS.map((c) => `/${c.command} — ${c.description}`).join("\n") +
    "\n\nTodo dia às 7h chegam /contas, /gastos e /centros automaticamente." +
    (write ? "\nOs botões embaixo do campo de texto abrem o /pagar de hoje e de amanhã, o resumo do dia e esta ajuda." : "")
  );
}

/** Resposta ao vínculo feito pelo /start <código>, com exemplo do centro do dono. */
export function linkedText(isPrivate: boolean, centers: string[] = []): string {
  const c1 = centers.map(esc)[0];
  return (
    "✅ Vinculado! Todo dia de manhã você recebe as contas a pagar por conta, os gastos do mês por categoria e o resultado por centro de custo. Comandos: /contas, /gastos, /centros ou /tudo (os três)." +
    (isPrivate
      ? `\n\nPara dar baixa, é só escrever: ${c1 ? `<code>${c1} pago</code> ou ` : ""}<code>contas a pagar hoje feito</code>. ` +
        "Para lançar: <code>35,90 almoço</code>. Os botões embaixo do campo de texto abrem os relatórios com um toque; mande /ajuda para ver tudo."
      : "\n\nPara dar baixa e lançar pelo Telegram, vincule o seu chat <b>privado</b> com o robô: grupo só recebe os relatórios.")
  );
}

/** Registra o webhook do robô apontando para este app e o menu de comandos. */
export async function setWebhook(baseUrl: string): Promise<void> {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret) throw new Error("TELEGRAM_WEBHOOK_SECRET não configurado no servidor.");
  await api("setWebhook", {
    url: `${baseUrl}/api/telegram/webhook`,
    secret_token: secret,
    allowed_updates: ALLOWED_UPDATES,
    drop_pending_updates: true,
  });
  webhookChecked = true;
  await ensureCommands(true);
}

/** Mensagens e toques em botões (callback_query). */
const ALLOWED_UPDATES = ["message", "callback_query"];

let webhookChecked = false;
/** Só para testes: volta a conferir o webhook e o menu de comandos. */
export function resetTelegramState(): void {
  webhookChecked = false;
  commandsRegistered = false;
}
/**
 * Vínculos feitos antes de o robô ter botões registraram o webhook só para
 * mensagens: os toques não chegariam. Confere uma vez por instância e, se
 * preciso, registra de novo no MESMO endereço, agora com os toques (sem
 * descartar nada pendente). Também atualiza o menu de comandos.
 *
 * Só a produção faz isso: o endereço registrado é o da produção, e um preview
 * (ou o ambiente local) com outro TELEGRAM_WEBHOOK_SECRET trocaria o segredo
 * do robô de produção, que passaria a recusar todas as mensagens.
 */
export async function ensureWebhook(): Promise<void> {
  if (webhookChecked) return;
  const vercelEnv = process.env.VERCEL_ENV;
  if (vercelEnv && vercelEnv !== "production") return;
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret) return;
  const info = await api<{ url?: string; allowed_updates?: string[] }>("getWebhookInfo", {});
  if (info.url && !(info.allowed_updates ?? []).includes("callback_query")) {
    await api("setWebhook", { url: info.url, secret_token: secret, allowed_updates: ALLOWED_UPDATES });
    await ensureCommands(true).catch(() => {});
  }
  webhookChecked = true;
}

let commandsRegistered = false;
/** Garante o menu de comandos no Telegram (uma vez por instância do servidor). */
export async function ensureCommands(force = false): Promise<void> {
  if (commandsRegistered && !force) return;
  await api("setMyCommands", { commands: BOT_COMMANDS });
  commandsRegistered = true;
}

export async function getSettings(ownerId: string): Promise<TelegramSettings | null> {
  const snap = await getAdminDb().collection(COLLECTION).doc(ownerId).get();
  return snap.exists ? (snap.data() as TelegramSettings) : null;
}

export async function saveSettings(ownerId: string, patch: Partial<TelegramSettings>): Promise<void> {
  await getAdminDb()
    .collection(COLLECTION)
    .doc(ownerId)
    .set({ ownerId, updatedAt: Date.now(), ...patch }, { merge: true });
}

/** Gera (ou renova) o código de vinculação do dono. */
export async function newLinkCode(ownerId: string): Promise<string> {
  const code = crypto.randomBytes(9).toString("base64url");
  await saveSettings(ownerId, { linkCode: code });
  return code;
}

/** Vincula o chat que mandou /start <código>; devolve o dono ou null. */
export async function linkByCode(code: string, chatId: string, chatName: string | null): Promise<string | null> {
  const db = getAdminDb();
  const snap = await db.collection(COLLECTION).where("linkCode", "==", code).limit(1).get();
  if (snap.empty) return null;
  const ownerId = snap.docs[0].id;
  await saveSettings(ownerId, {
    chatId,
    chatName,
    linkCode: null,
    enabled: true,
    linkedAt: Date.now(),
    lastError: null,
  });
  return ownerId;
}

/** Dono vinculado a um chat (para comandos vindos do Telegram). */
export async function ownerByChat(chatId: string): Promise<TelegramSettings | null> {
  const snap = await getAdminDb().collection(COLLECTION).where("chatId", "==", chatId).limit(1).get();
  return snap.empty ? null : (snap.docs[0].data() as TelegramSettings);
}

/**
 * Guarda o que cada botão "dar baixa" de um relatório mostrou e devolve os
 * botões ("r:<relatório>:<nº>"). O toque dá baixa NESSES títulos — não no que
 * houver no vencimento na hora do toque (ver report-picks.ts).
 */
async function reportButtons(ownerId: string, chatId: string, picks: ReportPick[]): Promise<Button[][]> {
  if (picks.length === 0) return [];
  const ref = getAdminDb().collection(REPORTS).doc();
  try {
    await ref.set({ ownerId, chatId, createdAt: Date.now(), picks } satisfies ReportDoc);
  } catch (err) {
    // O relatório é o principal: sem a lista guardada, ele vai sem os botões
    // (o /baixa_… de cada linha continua valendo) em vez de não ir.
    console.error("telegramReports: não deu para guardar os botões do relatório", err);
    return [];
  }
  return pickButtons(ref.id, picks);
}

/** Apaga os botões de relatórios antigos (chamado pelo agendamento diário). */
export async function cleanupReports(): Promise<number> {
  const db = getAdminDb();
  const snap = await db.collection(REPORTS).where("createdAt", "<", Date.now() - REPORT_KEEP_MS).limit(300).get();
  if (snap.empty) return 0;
  const batch = db.batch();
  for (const d of snap.docs) batch.delete(d.ref);
  await batch.commit();
  return snap.size;
}

/**
 * Monta o relatório "contas a pagar por conta" do dono com o Admin SDK.
 * `picks`: dar baixa nos que vencem hoje e nos atrasados (os botões vão na
 * última mensagem do relatório). `links`: o /baixa_… de cada linha (chat
 * privado).
 */
export async function payablesReport(
  ownerId: string,
  links = false,
): Promise<{ messages: string[]; picks: ReportPick[] }> {
  const db = getAdminDb();
  const [billsSnap, accountsSnap] = await Promise.all([
    db.collection("bills").where("ownerId", "==", ownerId).get(),
    db.collection("accounts").where("ownerId", "==", ownerId).get(),
  ]);
  const bills = billsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Bill);
  const accounts = accountsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Account);
  const today = todayBr();
  return {
    messages: buildPayablesMessages(bills, accounts, today, { links }),
    picks: payablesReportPicks(bills, today),
  };
}

/** Monta o relatório "gastos do mês por categoria" do dono. */
export async function expensesReport(ownerId: string): Promise<string[]> {
  const db = getAdminDb();
  const [txSnap, catSnap] = await Promise.all([
    db.collection("transactions").where("ownerId", "==", ownerId).get(),
    db.collection("categories").where("ownerId", "==", ownerId).get(),
  ]);
  const txs = txSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Transaction);
  const cats = catSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Category);
  return buildExpensesMessages(txs, cats, todayBr());
}

/** Monta o relatório "resultado do mês por centro de custo" do dono. */
export async function costCentersReport(ownerId: string): Promise<string[]> {
  const db = getAdminDb();
  const [txSnap, catSnap, ccSnap] = await Promise.all([
    db.collection("transactions").where("ownerId", "==", ownerId).get(),
    db.collection("categories").where("ownerId", "==", ownerId).get(),
    db.collection("costCenters").where("ownerId", "==", ownerId).get(),
  ]);
  const txs = txSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Transaction);
  const cats = catSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Category);
  const ccs = ccSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as CostCenter);
  return buildCostCentersMessages(txs, cats, ccs, todayBr());
}

/** Detalhe de um centro de custo (receitas e despesas por categoria). */
export async function costCenterDetailReport(ownerId: string, query: string): Promise<string[]> {
  const db = getAdminDb();
  const [txSnap, catSnap, ccSnap] = await Promise.all([
    db.collection("transactions").where("ownerId", "==", ownerId).get(),
    db.collection("categories").where("ownerId", "==", ownerId).get(),
    db.collection("costCenters").where("ownerId", "==", ownerId).get(),
  ]);
  const txs = txSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Transaction);
  const cats = catSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Category);
  const ccs = ccSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as CostCenter);
  return buildCostCenterDetailMessages(txs, cats, ccs, todayBr(), query);
}

/** Manda o detalhe de um centro ao chat vinculado do dono. */
export async function sendCostCenterDetail(ownerId: string, query: string): Promise<number> {
  const s = await getSettings(ownerId);
  if (!s?.chatId) throw new Error("Telegram ainda não vinculado.");
  const messages = await costCenterDetailReport(ownerId, query);
  for (const m of messages) await sendMessage(s.chatId, m);
  return messages.length;
}

/** O que o "/recebimentos" precisa ler do dono. */
async function receiptsData(ownerId: string): Promise<ReceiptsData> {
  const db = getAdminDb();
  const all = (coll: string) => db.collection(coll).where("ownerId", "==", ownerId).get();
  const [txs, bills, contacts, clients, accounts, cats] = await Promise.all(
    ["transactions", "bills", "contacts", "clients", "accounts", "categories"].map(all),
  );
  const rows = <T>(snap: Awaited<ReturnType<typeof all>>) =>
    snap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as T);
  return {
    transactions: rows<Transaction>(txs),
    bills: rows<Bill>(bills),
    contacts: rows<Contact>(contacts),
    clients: rows<Client>(clients),
    accounts: rows<Account>(accounts),
    categories: rows<Category>(cats),
  };
}

/**
 * "/recebimentos <cliente> <período>": tudo o que o cliente pagou no período.
 * Sem cliente, o ranking de quem mais pagou. Nome que casa com mais de um
 * cliente: a lista para escolher (botões no chat privado). `picked`: o
 * cliente escolhido num desses botões.
 */
export async function sendReceipts(
  ownerId: string,
  arg: string,
  picked?: { clientId: string; period: Period },
): Promise<number> {
  const s = await getSettings(ownerId);
  if (!s?.chatId) throw new Error("Telegram ainda não vinculado.");
  const today = todayBr();
  const data = await receiptsData(ownerId);
  const report = (option: ClientOption | null, name: string, period: Period) =>
    buildClientReceiptsMessages(data, option, name, period, today);
  let messages: string[];
  if (picked) {
    const option = clientById(picked.clientId, data);
    if (!option) {
      await sendMessage(s.chatId, "Esse cliente não existe mais. Mande o /recebimentos de novo.");
      return 1;
    }
    messages = report(option, option.name, picked.period);
  } else {
    const { name, period: asked, explicit } = splitQuery(arg, today);
    // Período não pedido: o mês atual ou, se ele ainda está vazio, o passado.
    const choose = (has: (p: Period) => boolean) =>
      explicit ? { period: asked, note: null } : defaultPeriod(today, has);
    let note: string | null;
    if (!name) {
      const c = choose((p) => anyReceipt(data, p));
      note = c.note;
      messages = buildReceiptsRankingMessages(data, c.period, today);
    } else {
      const options = findClients(name, data);
      const has = (option: ClientOption | null) => (p: Period) =>
        clientReceipts(data, option, name, p, today).receipts.length > 0;
      if (options.length > 1) {
        const shown = options.slice(0, 8);
        const text =
          `Achei mais de um cliente com "<b>${esc(name)}</b>":\n` +
          shown.map((o) => `• ${esc(o.name)}`).join("\n") +
          (isPrivateChat(s.chatId)
            ? "\n\nToque no cliente:"
            : `\n\nEscreva o nome completo, ex.: <code>/recebimentos ${esc(shown[0].name)} dezembro</code>`);
        const buttons: Button[][] = isPrivateChat(s.chatId)
          ? shown.map((o) => [{ text: o.name, data: receiptsCallback(o.id, choose(has(o)).period) }])
          : [];
        await sendMessage(s.chatId, text, buttons);
        return 1;
      }
      const option = options[0] ?? null;
      const c = choose(has(option));
      const found = clientReceipts(data, option, name, c.period, today);
      if (!option && found.receipts.length === 0 && found.open.length === 0) {
        await sendMessage(s.chatId, unknownClientMessage(name, data));
        return 1;
      }
      note = c.note;
      messages = report(option, name, c.period);
    }
    if (note) messages[0] = `${note}\n${messages[0]}`;
  }
  for (const m of messages) await sendMessage(s.chatId, m);
  return messages.length;
}

/** Títulos de um dia/intervalo (a pagar ou a receber) para o chat do dono. */
export async function sendDayBills(
  ownerId: string,
  kind: "payable" | "receivable",
  when: string | DateRange,
): Promise<number> {
  const s = await getSettings(ownerId);
  if (!s?.chatId) throw new Error("Telegram ainda não vinculado.");
  const today = todayBr();
  const range = typeof when === "string" ? parseDateArg(when, today) : when;
  if (!range) {
    await sendMessage(s.chatId, `Não entendi a data "<b>${String(when).replace(/[<>&]/g, "")}</b>".\n${HELP_DATES}`);
    return 1;
  }
  const db = getAdminDb();
  const [billsSnap, accountsSnap, contactsSnap, catSnap, ccSnap, ridesSnap] = await Promise.all([
    db.collection("bills").where("ownerId", "==", ownerId).get(),
    db.collection("accounts").where("ownerId", "==", ownerId).get(),
    db.collection("contacts").where("ownerId", "==", ownerId).get(),
    db.collection("categories").where("ownerId", "==", ownerId).get(),
    db.collection("costCenters").where("ownerId", "==", ownerId).get(),
    // Só o "a pagar" tem dia trabalhado (os títulos da tela Motoristas).
    kind === "payable" ? db.collection("rides").where("ownerId", "==", ownerId).get() : null,
  ]);
  const bills = billsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Bill);
  const accounts = accountsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Account);
  const contacts = contactsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Contact);
  const cats = catSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Category);
  const ccs = ccSnap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as CostCenter);
  // No chat privado (o que grava), cada linha leva o /baixa_… daquele título.
  const links = isPrivateChat(s.chatId);
  const rides = (ridesSnap?.docs ?? []).map((d) => ({ id: d.id, ...(d.data() as object) }) as RideEntry);
  const worked = buildWorkedDayMessages(bills, rides, accounts, range, { links });
  const messages = buildDayBillsMessages(kind, bills, accounts, contacts, cats, ccs, range, today, {
    links,
    workedBelow: worked.length > 0,
  });
  // O botão de baixa vai na última mensagem do que VENCE no dia (só no chat
  // privado); o trabalhado no dia vem depois, sem botão, para não confundir.
  const buttons = isPrivateChat(s.chatId)
    ? await reportButtons(ownerId, s.chatId, dayReportPicks(kind, bills, range, { categories: cats, costCenters: ccs }))
    : [];
  for (let i = 0; i < messages.length; i++) {
    await sendMessage(s.chatId, messages[i], i === messages.length - 1 ? buttons : undefined);
  }
  for (const m of worked) await sendMessage(s.chatId, m);
  return messages.length + worked.length;
}

export type ReportKind = "payables" | "expenses" | "costcenters" | "all";

/** Envia o(s) relatório(s) ao chat vinculado do dono. Devolve quantas mensagens. */
export async function sendReports(ownerId: string, kind: ReportKind = "all"): Promise<number> {
  const s = await getSettings(ownerId);
  if (!s?.chatId) throw new Error("Telegram ainda não vinculado.");
  const messages: Array<{ html: string; buttons?: Button[][] }> = [];
  if (kind === "payables" || kind === "all") {
    const report = await payablesReport(ownerId, isPrivateChat(s.chatId));
    const buttons = isPrivateChat(s.chatId) ? await reportButtons(ownerId, s.chatId, report.picks) : [];
    report.messages.forEach((html, i) =>
      messages.push({ html, buttons: i === report.messages.length - 1 ? buttons : undefined }),
    );
  }
  if (kind === "expenses" || kind === "all") for (const html of await expensesReport(ownerId)) messages.push({ html });
  if (kind === "costcenters" || kind === "all") for (const html of await costCentersReport(ownerId)) messages.push({ html });
  try {
    for (const m of messages) await sendMessage(s.chatId, m.html, m.buttons);
    await saveSettings(ownerId, { lastSentAt: Date.now(), lastError: null });
  } catch (err) {
    await saveSettings(ownerId, { lastError: (err as Error).message });
    throw err;
  }
  return messages.length;
}

/** Compatibilidade: só as contas a pagar. */
export function sendPayablesReport(ownerId: string): Promise<number> {
  return sendReports(ownerId, "payables");
}

/** Envio diário (contas a pagar, gastos por categoria, centros de custo) a todos os donos vinculados. */
export async function runDailyPayables(): Promise<{
  owners: number;
  details: Array<{ ownerId: string; messages?: number; error?: string }>;
}> {
  // Antes de mandar botões: o Telegram precisa entregar os toques aqui.
  await ensureWebhook().catch(() => {});
  const snap = await getAdminDb().collection(COLLECTION).where("enabled", "==", true).get();
  const details: Array<{ ownerId: string; messages?: number; error?: string }> = [];
  for (const doc of snap.docs) {
    const s = doc.data() as TelegramSettings;
    if (!s.chatId) continue;
    try {
      details.push({ ownerId: doc.id, messages: await sendReports(doc.id, "all") });
    } catch (err) {
      details.push({ ownerId: doc.id, error: (err as Error).message });
    }
  }
  return { owners: details.length, details };
}
