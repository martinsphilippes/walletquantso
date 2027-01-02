// WalletQuantso — lançamentos e baixas pelo Telegram (server-only).
//
// Fluxo, sempre em três passos:
//   1. o dono escreve ("Rita Chaves pago", "contas a pagar hoje feito",
//      "35,90 almoço") ou toca num botão de um relatório;
//   2. o robô guarda um RASCUNHO (telegramDrafts/{id}) e mostra o resumo com
//      botões — nada foi gravado ainda;
//   3. o dono toca em Confirmar → aí sim grava (telegram-ledger), e o resumo
//      vira o comprovante, com o botão Desfazer.
//
// Só o Admin SDK lê e escreve os rascunhos e a memória de classificações:
// o navegador nunca toca nessas coleções, então as regras do Firestore não
// mudam (o "negar por padrão" já as protege).

import crypto from "node:crypto";
import { getAdminDb } from "./firebase-admin";
import {
  answerCallback,
  editMessage,
  helpText,
  isPrivateChat,
  REPORTS,
  saveSettings,
  sendDayBills,
  sendReceipts,
  sendMessage,
  sendReports,
  type TelegramSettings,
} from "./telegram";
import { menuPlaceholder } from "@/lib/telegram/menu";
import { billCode } from "@/lib/telegram/billcode";
import { remaining } from "@/lib/bills/status";
import { audit, createEntry, removeEntry, settleBill, undoSettle, type SettleOutcome } from "./telegram-ledger";
import { todayBr } from "@/lib/br/date";
import { brl } from "@/lib/br/money";
import {
  closedCard,
  entryDoneCard,
  esc,
  parseCallback,
  renderDraft,
  settleDoneCard,
  type Callback,
  type Card,
  type EntryDone,
  type Lookups,
  type SettleDone,
} from "@/lib/telegram/cards";
import {
  applyAnswer,
  applyOp,
  planSelected,
  settlePlan,
  type AskField,
  type DraftData,
  type EntryData,
  type SettleData,
} from "@/lib/telegram/draft";
import { parseLine, splitLines, type ParsedLine } from "@/lib/telegram/parse";
import {
  buildMemory,
  rememberEntry,
  resolveLine,
  settleChosen,
  settleFromEntry,
  type EntryMemory,
  type OwnerData,
} from "@/lib/telegram/resolve";
import { settleFromPick, type ReportDoc } from "@/lib/telegram/report-picks";
import type { Account, Bill, BillKind, Category, Contact, CostCenter, Transaction } from "@/types";

const DRAFTS = "telegramDrafts";
const MEMORY = "telegramMemory";

/** Um resumo sem confirmação deixa de valer depois disto. */
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** Rascunhos (e o Desfazer deles) são apagados depois disto. */
const DRAFT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** Pergunta ("digite a data") sem resposta deixa de valer depois disto. */
const AWAIT_MS = 15 * 60 * 1000;
/** Gravação "em andamento" há mais que isto travou (queda do servidor). */
const STALE_MS = 2 * 60 * 1000;
/** A memória de classificações é refeita a partir dos lançamentos neste intervalo. */
const RESEED_MS = 30 * 24 * 60 * 60 * 1000;

export interface DraftDoc {
  id: string;
  ownerId: string;
  chatId: string;
  /** Mensagem do resumo (editada a cada botão). */
  messageId: number | null;
  status: "open" | "working" | "done" | "cancelled" | "undone";
  /** O que está sendo gravado enquanto `working`. */
  job?: "commit" | "undo" | null;
  /** Tela do teclado: main, acc, date, cat… */
  view: string;
  data: DraftData;
  /** Baixas gravadas, uma a uma (para o comprovante e para o Desfazer). */
  outcomes?: SettleOutcome[];
  /** Lançamento gravado. */
  entry?: { txId: string; done: EntryDone } | null;
  createdAt: number;
  updatedAt: number;
}

const drafts = () => getAdminDb().collection(DRAFTS);

// ── Leitura dos cadastros (com cache curto por instância) ──────────────────
//
// Cada mensagem precisa dos cadastros do dono. Para não reler tudo a cada
// toque de botão (leituras do Firestore custam cota), as listas ficam alguns
// segundos na memória da instância do servidor. O que decide dinheiro NUNCA
// usa o cache: os títulos de uma baixa são relidos na hora de mostrar e,
// de novo, dentro da transação que grava.

const TTL_MS = 45_000;
const cache = new Map<string, { at: number; rows: unknown[] }>();

async function list<T>(coll: string, ownerId: string, fresh = false): Promise<T[]> {
  const key = `${coll}:${ownerId}`;
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.rows as T[];
  const snap = await getAdminDb().collection(coll).where("ownerId", "==", ownerId).get();
  const rows = snap.docs.map((d) => ({ ...(d.data() as object), id: d.id })) as T[];
  cache.set(key, { at: Date.now(), rows });
  return rows;
}

/** Só para testes: esquece o que está em memória. */
export function resetBotCache(): void {
  cache.clear();
  memoryCache.clear();
}

// ── Ajuda e botões fixos ───────────────────────────────────────────────────

/** Até dois centros de custo do dono, em ordem alfabética, para os exemplos. */
export async function exampleCenters(ownerId: string): Promise<string[]> {
  const names = (await list<CostCenter>("costCenters", ownerId)).map((c) => (c.name ?? "").trim()).filter(Boolean);
  return [...new Set(names)].sort((a, b) => a.localeCompare(b, "pt-BR")).slice(0, 2);
}

/**
 * Manda a ajuda. `writer`: o vínculo de quem pode gravar neste chat (o
 * privado do dono) — aí vão os exemplos com os centros dele e os botões
 * fixos. Sem ele, só as consultas; num chat privado sem vínculo, também tira
 * botões fixos que tenham sobrado de um vínculo antigo.
 */
export async function sendHelp(chatId: string, writer: TelegramSettings | null): Promise<void> {
  if (!writer) {
    const priv = isPrivateChat(chatId);
    await sendMessage(
      chatId,
      helpText(false) + (priv ? "\n\nPara usar, vincule este chat em <b>Configurações › Telegram</b> no app." : ""),
      undefined,
      priv ? "remove" : undefined,
    );
    return;
  }
  const centers = await exampleCenters(writer.ownerId);
  await sendMessage(chatId, helpText(true, centers), undefined, { placeholder: menuPlaceholder(centers) });
}

async function billsByIds(ownerId: string, ids: string[]): Promise<Map<string, Bill>> {
  const out = new Map<string, Bill>();
  if (ids.length === 0) return out;
  const db = getAdminDb();
  const snaps = await db.getAll(...ids.map((id) => db.collection("bills").doc(id)));
  for (const s of snaps) {
    if (!s.exists) continue;
    const bill = { ...(s.data() as Bill), id: s.id };
    if (bill.ownerId === ownerId) out.set(s.id, bill);
  }
  return out;
}

const draftBillIds = (data: DraftData): string[] =>
  data.kind === "settle" ? data.items.map((i) => i.id) : data.similarBillId ? [data.similarBillId] : [];

async function lookups(ownerId: string, kind: DraftData["kind"]): Promise<Lookups> {
  const [accounts, categories, costCenters, contacts] = await Promise.all([
    list<Account>("accounts", ownerId),
    kind === "entry" ? list<Category>("categories", ownerId) : Promise.resolve([] as Category[]),
    kind === "entry" ? list<CostCenter>("costCenters", ownerId) : Promise.resolve([] as CostCenter[]),
    kind === "settle" ? list<Contact>("contacts", ownerId) : Promise.resolve([] as Contact[]),
  ]);
  return { today: todayBr(), accounts, categories, costCenters, contacts };
}

// ── Memória de classificações ──────────────────────────────────────────────

interface MemoryDoc {
  ownerId: string;
  items: EntryMemory;
  seededAt: number;
  updatedAt: number;
}

const memoryCache = new Map<string, { at: number; items: EntryMemory; seededAt: number }>();

/**
 * "Almoço" já foi lançado em Alimentação pelo Nubank? Então o próximo
 * "almoço" vem assim. A memória fica num documento só (uma leitura); é
 * montada a partir dos lançamentos na primeira vez e refeita de tempos em
 * tempos, e aprende na hora com cada lançamento confirmado pelo Telegram.
 */
async function loadMemory(ownerId: string): Promise<EntryMemory> {
  const hit = memoryCache.get(ownerId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.items;
  const ref = getAdminDb().collection(MEMORY).doc(ownerId);
  const snap = await ref.get();
  const doc = snap.exists ? (snap.data() as MemoryDoc) : null;
  let items = doc?.items ?? {};
  let seededAt = doc?.seededAt ?? 0;
  if (Date.now() - seededAt > RESEED_MS) {
    try {
      const txs = await getAdminDb().collection("transactions").where("ownerId", "==", ownerId).get();
      const seeded = buildMemory(txs.docs.map((d) => d.data() as Transaction));
      // O que foi confirmado pelo Telegram depois vale mais que o histórico.
      for (const [k, v] of Object.entries(items)) if (!seeded[k] || v.at >= seeded[k].at) seeded[k] = v;
      items = seeded;
      seededAt = Date.now();
      await ref.set({ ownerId, items, seededAt, updatedAt: seededAt } satisfies MemoryDoc);
    } catch {
      /* sem memória desta vez: o lançamento segue, só sem sugestão */
    }
  }
  memoryCache.set(ownerId, { at: Date.now(), items, seededAt });
  return items;
}

async function remember(ownerId: string, entry: EntryData): Promise<void> {
  try {
    const items = rememberEntry(await loadMemory(ownerId), entry, Date.now());
    const seededAt = memoryCache.get(ownerId)?.seededAt ?? 0;
    const now = Date.now();
    memoryCache.set(ownerId, { at: now, items, seededAt });
    // Documento inteiro: descrições antigas descartadas saem de verdade.
    await getAdminDb().collection(MEMORY).doc(ownerId).set({ ownerId, items, seededAt, updatedAt: now } satisfies MemoryDoc);
  } catch {
    /* aprender é opcional */
  }
}

// ── Rascunho: criar, mostrar ───────────────────────────────────────────────

async function card(d: Pick<DraftDoc, "id" | "ownerId" | "data" | "view">, bills?: Map<string, Bill>): Promise<Card> {
  const lk = await lookups(d.ownerId, d.data.kind);
  const map = bills ?? (await billsByIds(d.ownerId, draftBillIds(d.data)));
  return renderDraft(d.id, d.data, d.view, lk, map);
}

/** Guarda o rascunho e manda o resumo com botões. */
async function createDraft(ownerId: string, chatId: string, data: DraftData, bills?: Map<string, Bill>): Promise<void> {
  const id = crypto.randomBytes(6).toString("base64url");
  const now = Date.now();
  const c = await card({ id, ownerId, data, view: "main" }, bills);
  const messageId = await sendMessage(chatId, c.text, c.keyboard);
  const doc: DraftDoc = { id, ownerId, chatId, messageId, status: "open", job: null, view: "main", data, createdAt: now, updatedAt: now };
  await drafts().doc(id).set(doc);
}

async function show(d: DraftDoc): Promise<void> {
  if (!d.messageId) return;
  const c = await card(d);
  await editMessage(d.chatId, d.messageId, c.text, c.keyboard);
}

async function close(d: DraftDoc, html: string): Promise<void> {
  if (d.messageId) await editMessage(d.chatId, d.messageId, closedCard(html).text, []);
}

/** Tenta assumir o rascunho para gravar; false = outro toque já assumiu. */
async function claim(id: string, from: DraftDoc["status"], job: "commit" | "undo"): Promise<boolean> {
  const db = getAdminDb();
  const ref = drafts().doc(id);
  return db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    if (!snap.exists || (snap.data() as DraftDoc).status !== from) return false;
    t.update(ref, { status: "working", job, updatedAt: Date.now() });
    return true;
  });
}

// ── Mensagem de texto ──────────────────────────────────────────────────────

const ASK_PROMPT: Record<AskField, string> = {
  date: "📅 Digite a data (ex.: <code>ontem</code>, <code>12/12</code>, <code>12/12/2026</code>):",
  amount: "💲 Digite o valor (ex.: <code>200</code> ou <code>1.234,56</code>):",
  description: "✏️ Digite a descrição:",
};

/** A frase parece um pedido novo (e não a resposta de uma pergunta)? */
const looksLikeRequest = (p: ParsedLine) => !!p.verb || !!p.bulk || (p.amount != null && !!p.text);

/** O texto tem cara de baixa ou lançamento? (Sem ler nada do banco.) */
export function isRequest(text: string): boolean {
  const today = todayBr();
  return splitLines(text).some((l) => looksLikeRequest(parseLine(l, today)));
}

/**
 * O texto responde à pergunta em aberto de um resumo? Devolve true se foi
 * tratado como resposta (aplicado ou recusado com explicação).
 */
async function answerAwaiting(s: TelegramSettings, text: string): Promise<boolean> {
  const aw = s.awaiting;
  if (!aw || Date.now() - aw.at > AWAIT_MS) return false;
  const chatId = s.chatId!;
  const snap = await drafts().doc(aw.draftId).get();
  const d = snap.exists ? (snap.data() as DraftDoc) : null;
  if (!d || d.status !== "open" || d.ownerId !== s.ownerId) {
    await saveSettings(s.ownerId, { awaiting: null });
    return false;
  }
  if (/^cancelar?$/i.test(text.trim())) {
    await saveSettings(s.ownerId, { awaiting: null });
    await sendMessage(chatId, "Ok, deixei como estava.");
    return true;
  }
  const today = todayBr();
  const res = applyAnswer(d.data, aw.field, text, today);
  if (res.error) {
    // Não é uma data/valor: se for claramente outro pedido, segue como pedido.
    if (isRequest(text)) {
      await saveSettings(s.ownerId, { awaiting: null });
      return false;
    }
    await sendMessage(chatId, `${res.error}\nOu escreva <code>cancelar</code>.`);
    return true;
  }
  // O resumo atualizado vai para o fim da conversa (perto do dedo); o antigo
  // perde os botões para não haver dois resumos do mesmo pedido.
  const next: DraftDoc = { ...d, data: res.data, view: "main", updatedAt: Date.now() };
  const c = await card(next);
  const messageId = await sendMessage(chatId, c.text, c.keyboard);
  await drafts().doc(d.id).update({ data: res.data, view: "main", messageId, updatedAt: next.updatedAt });
  await saveSettings(s.ownerId, { awaiting: null });
  if (d.messageId) await editMessage(chatId, d.messageId, "<i>↓ Resumo atualizado logo abaixo.</i>", []).catch(() => {});
  return true;
}

const kindWords = (k: BillKind) => (k === "payable" ? "conta a pagar" : "conta a receber");

/**
 * Trata o texto livre de um chat privado vinculado: cada linha é um pedido
 * (baixa ou lançamento). `forced`: tipo dado pelo comando (/gasto, /receita).
 */
export async function handleText(s: TelegramSettings, text: string, forced?: "expense" | "income"): Promise<void> {
  const chatId = s.chatId!;
  if (!forced && (await answerAwaiting(s, text))) return;

  const today = todayBr();
  const parsed = splitLines(text).map((l) => {
    const p = parseLine(l, today);
    if (forced) p.type = forced;
    return p;
  });
  // Nada que pareça pedido: ajuda (só os centros de custo, para os exemplos).
  if (!parsed.some((p) => p.verb || p.bulk || p.amount != null)) {
    await sendHelp(chatId, s);
    return;
  }

  const ownerId = s.ownerId;
  const needsEntry = parsed.some((p) => p.amount != null);
  // Baixa pelo nome procura também nos centros de custo (os grupos do /pagar).
  const needsCenters = parsed.some((p) => p.verb && !p.bulk);
  const [accounts, categories, costCenters, contacts, bills, memory] = await Promise.all([
    list<Account>("accounts", ownerId),
    list<Category>("categories", ownerId),
    needsCenters ? list<CostCenter>("costCenters", ownerId) : Promise.resolve([] as CostCenter[]),
    list<Contact>("contacts", ownerId),
    list<Bill>("bills", ownerId),
    needsEntry ? loadMemory(ownerId) : Promise.resolve({} as EntryMemory),
  ]);
  const data: OwnerData = { accounts, categories, costCenters, contacts, bills, memory };
  const billMap = new Map(bills.filter((b) => b.id).map((b) => [b.id!, b]));

  const unknown: string[] = [];
  for (const p of parsed) {
    const r = resolveLine(p, data, today);
    if (r.kind === "settle" || r.kind === "entry") {
      await createDraft(ownerId, chatId, r.data, billMap);
    } else if (r.kind === "list") {
      await sendDayBills(ownerId, r.billKind, r.range);
    } else if (r.kind === "notfound") {
      await sendMessage(
        chatId,
        `🔎 Não encontrei ${kindWords(r.billKind)} em aberto com "<b>${esc(r.query)}</b>".\n` +
          `Confira o nome em ${r.billKind === "payable" ? "/contas ou <code>/pagar hoje</code>" : "<code>/receber hoje</code>"}. ` +
          "Para lançar um gasto novo, inclua o valor: <code>35,90 almoço</code>.",
      );
    } else if (r.kind === "empty") {
      await sendMessage(chatId, `Nenhuma ${kindWords(r.billKind)} em aberto — ${esc(r.label)}. 🎉`);
    } else {
      unknown.push(p.raw);
    }
  }
  if (unknown.length > 0) {
    if (parsed.length === 1) await sendHelp(chatId, s);
    else {
      await sendMessage(
        chatId,
        `Não entendi: ${unknown.map((u) => `"<i>${esc(u)}</i>"`).join(", ")}.\nMande /ajuda para ver exemplos.`,
      );
    }
  }
}

/**
 * Link /baixa_<código> de uma linha de relatório: abre o resumo da baixa só
 * daquele título. Os títulos são relidos na hora (o relatório pode ser antigo).
 */
export async function openBillByCode(s: TelegramSettings, code: string): Promise<void> {
  const chatId = s.chatId!;
  const hits = (await list<Bill>("bills", s.ownerId, true)).filter((b) => b.id && billCode(b.id) === code);
  const open = hits.filter((b) => remaining(b) > 0);
  if (open.length === 0) {
    await sendMessage(
      chatId,
      hits.length > 0
        ? `✔️ <b>${esc(hits[0].description)}</b> já está quitado.`
        : "Não achei esse título: ele pode ter sido excluído. Mande /contas para a lista atualizada.",
    );
    return;
  }
  const same = open.filter((b) => b.kind === open[0].kind);
  await createDraft(s.ownerId, chatId, settleChosen(same, todayBr()), new Map(same.map((b) => [b.id!, b])));
}

// ── Toque em botão ─────────────────────────────────────────────────────────

/**
 * Botão "dar baixa" de um relatório: abre o resumo com os títulos que ESSE
 * relatório mostrou nesse botão. O que mudou desde então (entrou depois,
 * mudou de valor/vencimento/centro, foi quitado) vem avisado e desmarcado.
 */
async function openReportPick(s: TelegramSettings, reportId: string, index: number, callbackId: string): Promise<void> {
  const snap = await getAdminDb().collection(REPORTS).doc(reportId).get();
  const report = snap.exists ? (snap.data() as ReportDoc) : null;
  if (!report) {
    await answerCallback(
      callbackId,
      "Este relatório é antigo (mais de 7 dias). Mande /contas ou /pagar hoje para ver o atualizado.",
      true,
    );
    return;
  }
  if (report.ownerId !== s.ownerId || report.chatId !== s.chatId) {
    await answerCallback(callbackId, "Este relatório é de outro chat.", true);
    return;
  }
  const pick = report.picks[index];
  if (!pick) {
    await answerCallback(callbackId, "Botão inválido.");
    return;
  }
  const byCenter = pick.center !== null;
  const [bills, categories, costCenters] = await Promise.all([
    list<Bill>("bills", s.ownerId, true),
    byCenter ? list<Category>("categories", s.ownerId) : Promise.resolve([] as Category[]),
    byCenter ? list<CostCenter>("costCenters", s.ownerId) : Promise.resolve([] as CostCenter[]),
  ]);
  const r = settleFromPick(pick, { bills, categories, costCenters }, todayBr(), report.createdAt);
  if (r.kind !== "settle") {
    await answerCallback(callbackId, "Nada mais em aberto aqui: os títulos deste botão já foram quitados ou excluídos.", true);
    return;
  }
  await answerCallback(callbackId);
  await createDraft(s.ownerId, s.chatId!, r.data, new Map(bills.filter((b) => b.id).map((b) => [b.id!, b])));
}

/**
 * Botão de um relatório mandado antes dos botões fiéis: ele só sabia o
 * vencimento, não quais títulos o relatório mostrou. Em vez de dar baixa às
 * cegas, manda o relatório atualizado — com os botões novos.
 */
async function legacyReportButton(
  s: TelegramSettings,
  c: Extract<Callback, { kind: "open" }>,
  callbackId: string,
): Promise<void> {
  await answerCallback(
    callbackId,
    "Este relatório é de antes de uma atualização do robô. Mandei o atualizado logo abaixo: use os botões dele.",
    true,
  );
  if (c.range === "overdue") await sendReports(s.ownerId, "payables");
  else await sendDayBills(s.ownerId, c.billKind, c.range);
}

function accountName(accounts: Account[], id: string | null | undefined): string {
  return (id && accounts.find((a) => a.id === id)?.name) || "Sem conta";
}

function settleDone(d: DraftDoc, accounts: Account[]): SettleDone {
  const outcomes = d.outcomes ?? [];
  return {
    billKind: (d.data as SettleData).billKind,
    done: outcomes
      .filter((o): o is Extract<SettleOutcome, { status: "done" }> => o.status === "done")
      .map((o) => ({
        description: o.description,
        amount: o.amount,
        date: o.date,
        accountName: accountName(accounts, o.accountId),
        left: o.left,
        fee: o.fee,
      })),
    skipped: outcomes
      .filter((o): o is Extract<SettleOutcome, { status: "skipped" }> => o.status === "skipped")
      .map((o) => ({ description: o.description, reason: o.reason })),
  };
}

async function commitEntry(d: DraftDoc, callbackId: string): Promise<void> {
  const e = d.data as EntryData;
  const ref = drafts().doc(d.id);
  const accounts = await list<Account>("accounts", d.ownerId, true);
  const account = accounts.find((a) => a.id === e.accountId && !a.archived);
  if (!account) {
    await answerCallback(callbackId, e.accountId ? "Essa conta não existe mais: escolha outra." : "Escolha a conta.", true);
    const next = { ...d, data: { ...e, accountId: null }, view: "acc" };
    await ref.update({ data: next.data, view: "acc", updatedAt: Date.now() });
    await show(next);
    return;
  }
  if (!(e.amount > 0)) {
    await answerCallback(callbackId, "Informe um valor maior que zero.", true);
    return;
  }
  if (!(await claim(d.id, "open", "commit"))) {
    await answerCallback(callbackId, "Já está sendo gravado.");
    return;
  }
  await answerCallback(callbackId, "Gravando…");
  let outcome;
  try {
    outcome = await createEntry(
      d.ownerId,
      {
        date: e.date,
        amount: e.amount,
        type: e.type,
        description: e.description,
        accountId: account.id!,
        categoryId: e.categoryId,
        costCenterId: e.costCenterId,
        notes: "Lançado pelo Telegram",
      },
      accounts,
      `tg${d.id}`,
    );
  } catch (err) {
    await ref.update({ status: "open", job: null, updatedAt: Date.now() });
    await sendMessage(
      d.chatId,
      `❌ Não consegui gravar (${esc((err as Error).message)}). Nada foi lançado — toque em <b>Confirmar</b> de novo.`,
    );
    return;
  }
  await remember(d.ownerId, e);
  const categories = await list<Category>("categories", d.ownerId);
  const cat = e.categoryId ? categories.find((c) => c.id === e.categoryId) : null;
  const parent = cat?.parentId ? categories.find((c) => c.id === cat.parentId) : null;
  const done: EntryDone = {
    type: e.type,
    amount: e.amount,
    description: e.description,
    date: e.date,
    accountName: account.name,
    categoryLabel: cat ? (parent ? `${parent.name} › ${cat.name}` : cat.name) : null,
    fee: outcome.fee,
    linked: outcome.linked.map((l) => ({ accountName: accountName(accounts, l.accountId), amount: l.amount })),
  };
  await ref.update({ status: "done", job: null, entry: { txId: outcome.txId, done }, updatedAt: Date.now() });
  const c = entryDoneCard(d.id, done, todayBr());
  if (d.messageId) await editMessage(d.chatId, d.messageId, c.text, c.keyboard);
}

async function commitSettle(d: DraftDoc, callbackId: string): Promise<void> {
  const data = d.data as SettleData;
  const ref = drafts().doc(d.id);
  const today = todayBr();
  // Títulos relidos agora: o que foi pago por outro caminho é pulado.
  const bills = await billsByIds(d.ownerId, data.items.map((i) => i.id));
  const selected = planSelected(settlePlan(data, bills, today));
  if (selected.length === 0) {
    await answerCallback(callbackId, "Marque ao menos um título em aberto.", true);
    await show(d);
    return;
  }
  if (selected.some((l) => l.state === "noaccount")) {
    await answerCallback(callbackId, "Há título sem conta: escolha a conta da baixa.", true);
    await ref.update({ view: "acc", updatedAt: Date.now() });
    await show({ ...d, view: "acc" });
    return;
  }
  const accounts = await list<Account>("accounts", d.ownerId, true);
  if (!(await claim(d.id, "open", "commit"))) {
    await answerCallback(callbackId, "Já está sendo gravado.");
    return;
  }
  await answerCallback(callbackId, selected.length > 3 ? `Gravando ${selected.length} baixas…` : "Gravando…");

  const custom = data.amount != null && selected.length === 1;
  const outcomes: SettleOutcome[] = [];
  for (const l of selected) {
    try {
      outcomes.push(
        await settleBill(
          d.ownerId,
          l.id,
          { date: l.date, amount: custom ? l.pay : null, accountId: l.accountId!, settle: l.settle },
          accounts,
          d.id,
        ),
      );
    } catch (err) {
      outcomes.push({
        status: "skipped",
        billId: l.id,
        description: l.bill?.description ?? "Título",
        reason: `falhou: ${(err as Error).message}`,
      });
    }
    // Grava o andamento a cada título: se o servidor cair no meio, o que já
    // foi baixado continua registrado (e desfazível).
    await ref.update({ outcomes, updatedAt: Date.now() });
  }
  cache.delete(`bills:${d.ownerId}`);

  const done = outcomes.filter((o): o is Extract<SettleOutcome, { status: "done" }> => o.status === "done");
  if (done.length > 0) {
    await audit(d.ownerId, "bill_payment", {
      kind: data.billKind,
      count: done.length,
      total: Math.round(done.reduce((s, o) => s + o.amount, 0) * 100) / 100,
      bills: done.map((o) => ({ billId: o.billId, description: o.description, amount: o.amount, date: o.date, txId: o.txId })),
    }).catch(() => {});
  }
  // Nada foi baixado: o resumo fica só como aviso (sem Desfazer).
  await ref.update({ status: done.length > 0 ? "done" : "cancelled", job: null, outcomes, updatedAt: Date.now() });
  const c = settleDoneCard(d.id, settleDone({ ...d, outcomes }, accounts), today);
  if (d.messageId) await editMessage(d.chatId, d.messageId, c.text, c.keyboard);
}

async function undo(d: DraftDoc, callbackId: string): Promise<void> {
  const ref = drafts().doc(d.id);
  if (!(await claim(d.id, "done", "undo"))) {
    await answerCallback(callbackId, "Já está sendo desfeito.");
    return;
  }
  await answerCallback(callbackId, "Desfazendo…");
  try {
    // Lista inteira e fresca: para soltar baixas vinculadas a estes lançamentos.
    const bills = await list<Bill>("bills", d.ownerId, true);
    let html: string;
    if (d.data.kind === "entry") {
      const e = d.data;
      const ok = d.entry ? await removeEntry(d.ownerId, d.entry.txId, bills) : false;
      html = ok
        ? `↩️ <b>Desfeito</b> — o lançamento de ${brl(e.amount)}${e.description ? ` (${esc(e.description)})` : ""} foi excluído.`
        : "↩️ O lançamento já não existia (foi excluído pelo app).";
    } else {
      const done = (d.outcomes ?? []).filter(
        (o): o is Extract<SettleOutcome, { status: "done" }> => o.status === "done",
      );
      const undone: typeof done = [];
      for (const o of done) if (await undoSettle(d.ownerId, o, bills)) undone.push(o);
      if (undone.length > 0) {
        await audit(d.ownerId, "bill_payment_undo", {
          count: undone.length,
          bills: undone.map((o) => ({ billId: o.billId, description: o.description, amount: o.amount })),
        }).catch(() => {});
      }
      const total = undone.reduce((s, o) => s + o.amount, 0);
      html =
        undone.length > 0
          ? `↩️ <b>Baixa desfeita</b> — ${undone.length} título(s) voltaram a ficar em aberto (${brl(total)}).` +
            (undone.length < done.length ? `\n${done.length - undone.length} já tinham sido alterados pelo app.` : "")
          : "↩️ Nada a desfazer: as baixas já tinham sido removidas pelo app.";
    }
    cache.delete(`bills:${d.ownerId}`);
    await ref.update({ status: "undone", job: null, updatedAt: Date.now() });
    await close(d, html);
  } catch (err) {
    // Desfazer é repetível: o que já foi desfeito é pulado na próxima vez.
    await ref.update({ status: "done", job: null, updatedAt: Date.now() });
    await sendMessage(d.chatId, `❌ Não consegui desfazer tudo (${esc((err as Error).message)}). Toque em <b>Desfazer</b> de novo.`);
  }
}

/** Toque num botão. `s` = vínculo do chat (já conferido que é privado). */
export async function handleCallback(
  s: TelegramSettings,
  cq: { id: string; data: string },
): Promise<void> {
  const parsed = parseCallback(cq.data);
  if (!parsed) {
    await answerCallback(cq.id, "Botão inválido.");
    return;
  }
  if (parsed.kind === "report") {
    await openReportPick(s, parsed.reportId, parsed.index, cq.id);
    return;
  }
  if (parsed.kind === "open") {
    await legacyReportButton(s, parsed, cq.id);
    return;
  }
  if (parsed.kind === "receipts") {
    await answerCallback(cq.id);
    await sendReceipts(s.ownerId, "", { contactId: parsed.contactId, period: parsed.period });
    return;
  }

  const ref = drafts().doc(parsed.draftId);
  const snap = await ref.get();
  if (!snap.exists) {
    await answerCallback(cq.id, "Este resumo não existe mais. Mande o pedido de novo.", true);
    return;
  }
  let d = snap.data() as DraftDoc;
  if (d.ownerId !== s.ownerId || d.chatId !== s.chatId) {
    await answerCallback(cq.id, "Este resumo é de outro chat.", true);
    return;
  }
  const { op, arg } = parsed;

  // Gravação que travou (queda do servidor): libera para tentar de novo.
  // Repetir é seguro — lançamento tem id fixo e título quitado é pulado.
  if (d.status === "working") {
    if (Date.now() - d.updatedAt < STALE_MS) {
      await answerCallback(cq.id, "Ainda processando…");
      return;
    }
    const back: DraftDoc["status"] = d.job === "undo" || (d.outcomes ?? []).some((o) => o.status === "done") ? "done" : "open";
    await ref.update({ status: back, job: null, updatedAt: Date.now() });
    d = { ...d, status: back, job: null };
    if (back === "done" && d.data.kind === "settle") {
      const c = settleDoneCard(d.id, settleDone(d, await list<Account>("accounts", d.ownerId)), todayBr());
      if (d.messageId) await editMessage(d.chatId, d.messageId, c.text, c.keyboard);
    }
  }

  if (d.status === "done") {
    if (op === "un") await undo(d, cq.id);
    else await answerCallback(cq.id, "Já foi gravado. Para voltar atrás, use Desfazer.");
    return;
  }
  if (d.status !== "open") {
    await answerCallback(cq.id, "Este resumo já foi encerrado.");
    return;
  }
  if (Date.now() - d.createdAt > DRAFT_TTL_MS) {
    await ref.update({ status: "cancelled", updatedAt: Date.now() });
    await close(d, "⌛ Este resumo expirou sem ser confirmado. Mande o pedido de novo.");
    await answerCallback(cq.id);
    return;
  }

  // Qualquer botão encerra a pergunta que estava em aberto neste resumo.
  if (s.awaiting?.draftId === d.id) await saveSettings(s.ownerId, { awaiting: null });

  // "É a baixa do título": troca o gasto novo pela baixa do título parecido.
  if (op === "bl" && d.data.kind === "entry") {
    const bill = d.data.similarBillId ? (await billsByIds(d.ownerId, [d.data.similarBillId])).get(d.data.similarBillId) : null;
    if (!bill) {
      await answerCallback(cq.id, "Esse título não está mais em aberto.", true);
      return;
    }
    const data = settleFromEntry(d.data, bill);
    await ref.update({ data, view: "main", updatedAt: Date.now() });
    await answerCallback(cq.id);
    await show({ ...d, data, view: "main" });
    return;
  }

  const categories = d.data.kind === "entry" && op === "c" ? await list<Category>("categories", d.ownerId) : [];
  const res = applyOp(d.data, d.view, op, arg, { today: todayBr(), categories });

  if (res.action === "commit") {
    if (d.data.kind === "entry") await commitEntry(d, cq.id);
    else await commitSettle(d, cq.id);
    return;
  }
  if (res.action === "cancel") {
    await ref.update({ status: "cancelled", updatedAt: Date.now() });
    await answerCallback(cq.id);
    await close(d, "❌ <b>Cancelado</b> — nada foi gravado.");
    return;
  }
  if (res.action === "undo") {
    await answerCallback(cq.id, "Ainda não foi gravado.");
    return;
  }
  if (res.ask) {
    await saveSettings(s.ownerId, { awaiting: { draftId: d.id, field: res.ask, at: Date.now() } });
    await answerCallback(cq.id);
    await sendMessage(d.chatId, ASK_PROMPT[res.ask]);
    return;
  }
  await answerCallback(cq.id, res.alert);
  await ref.update({ data: res.data, view: res.view, updatedAt: Date.now() });
  await show({ ...d, data: res.data, view: res.view });
}

/** Apaga rascunhos antigos (chamado pelo agendamento diário). */
export async function cleanupDrafts(): Promise<number> {
  const db = getAdminDb();
  const snap = await drafts().where("createdAt", "<", Date.now() - DRAFT_KEEP_MS).limit(300).get();
  if (snap.empty) return 0;
  const batch = db.batch();
  for (const d of snap.docs) batch.delete(d.ref);
  await batch.commit();
  return snap.size;
}
