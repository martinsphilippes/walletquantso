// WalletQuantso — da frase ao rascunho (lógica pura, sem I/O).
//
// Recebe a frase já decomposta (parse.ts) e os cadastros do dono, e decide:
//   • é baixa de título?  → procura o(s) título(s) em aberto pelo nome ou
//     pelo vencimento e monta o rascunho da baixa;
//   • é lançamento novo?  → identifica conta e categoria e monta o rascunho;
//   • não deu para entender → devolve o motivo, para o robô explicar.
//
// Nada aqui grava: o resultado é sempre um rascunho que o dono confirma.

import { effectiveCostCenterId } from "@/lib/categories/tree";
import { remaining } from "@/lib/bills/status";
import { describeRange, type DateRange } from "@/lib/reports/day-telegram";
import type { Account, Bill, BillKind, Category, Contact } from "@/types";
import { MAX_ITEMS, type EntryData, type SettleData } from "./draft";
import { norm, type ParsedLine } from "./parse";

/** O que o robô lembra de um lançamento anterior com a mesma descrição. */
export interface MemoryItem {
  /** Tipo do lançamento. */
  t: "expense" | "income";
  /** Categoria (ou subcategoria). */
  c: string | null;
  /** Centro de custo. */
  k: string | null;
  /** Conta. */
  a: string | null;
  /** Quando foi usado pela última vez. */
  at: number;
}
/** Descrição normalizada → última classificação usada. */
export type EntryMemory = Record<string, MemoryItem>;

export interface OwnerData {
  accounts: Account[];
  categories: Category[];
  contacts: Contact[];
  bills: Bill[];
  memory: EntryMemory;
}

export type Resolution =
  | { kind: "settle"; data: SettleData }
  | { kind: "entry"; data: EntryData }
  /** Pedido de consulta: os títulos de um vencimento, sem dar baixa. */
  | { kind: "list"; billKind: BillKind; range: DateRange }
  /** Nenhum título em aberto com esse nome. */
  | { kind: "notfound"; billKind: BillKind; query: string }
  /** Nenhum título em aberto nesse vencimento. */
  | { kind: "empty"; billKind: BillKind; label: string }
  /** Não é baixa nem lançamento. */
  | { kind: "unknown" };

const words = (s: string) => norm(s).split(/[^a-z0-9]+/).filter(Boolean);

/** Chave da memória: descrição sem acento, sem pontuação, espaços simples. */
export function memoryKey(description: string): string {
  return words(description).join(" ");
}

// ── Busca de títulos pelo nome ─────────────────────────────────────────────

/** Palavras que não ajudam a achar um título. */
const QUERY_STOP = new Set([
  "de", "do", "da", "das", "dos", "a", "o", "as", "os", "e", "no", "na", "para", "pra",
  "conta", "contas", "titulo", "titulos", "boleto", "boletos",
]);

/** Distância de edição, parando cedo quando passa de `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** A palavra do título casa com a palavra digitada? */
function wordMatches(q: string, w: string, fuzzy: boolean): boolean {
  if (w === q) return true;
  if (q.length >= 3 && w.startsWith(q)) return true;
  if (!fuzzy || q.length < 4) return false;
  const max = q.length >= 8 ? 2 : 1;
  // "piacere" ~ "piaccere"; e também o começo da palavra ("piacer" ~ "piaccere").
  return editDistance(q, w, max) <= max || editDistance(q, w.slice(0, q.length), 1) <= 1;
}

export interface BillSearch {
  matches: Bill[];
  /** Só achou aceitando erro de digitação. */
  fuzzy: boolean;
}

/**
 * Títulos EM ABERTO de um tipo cujo nome contém todas as palavras digitadas.
 * Procura na descrição, no contato e no número do documento; cada palavra
 * pode ser só o começo ("piac" acha "Piaccere"). Sem resultado exato, tenta
 * de novo tolerando um erro de digitação. Ordem: vencimento mais antigo
 * primeiro.
 */
export function searchBills(bills: Bill[], contacts: Contact[], kind: BillKind, query: string): BillSearch {
  const all = words(query);
  const useful = all.filter((w) => !QUERY_STOP.has(w));
  const q = useful.length > 0 ? useful : all;
  if (q.length === 0) return { matches: [], fuzzy: false };

  const contactName = new Map(contacts.map((c) => [c.id!, c.name]));
  const open = bills
    .filter((b) => b.kind === kind && !!b.id && remaining(b) > 0)
    .map((b) => ({
      bill: b,
      hay: words(`${b.description} ${b.contactId ? (contactName.get(b.contactId) ?? "") : ""} ${b.documentNumber ?? ""}`),
    }));
  const run = (fuzzy: boolean) =>
    open
      .filter(({ hay }) => q.every((qw) => hay.some((w) => wordMatches(qw, w, fuzzy))))
      .map(({ bill }) => bill)
      .sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.description.localeCompare(b.description, "pt-BR")));

  const exact = run(false);
  if (exact.length > 0) return { matches: exact, fuzzy: false };
  return { matches: run(true), fuzzy: true };
}

// ── Conta citada na frase ──────────────────────────────────────────────────

const ACCOUNT_PREPS = new Set(["no", "na", "pelo", "pela", "via", "do", "da", "em", "conta", "cartao", "com"]);
/** Palavras comuns demais para identificar uma conta sozinhas. */
const ACCOUNT_GENERIC = new Set(["conta", "banco", "cartao", "credito", "debito", "corrente", "poupanca", "de", "do", "da", "pj", "pf"]);

export interface AccountMatch {
  accountId: string | null;
  /** O texto sem o nome da conta (e sem a preposição antes dele). */
  rest: string;
}

/**
 * Conta citada no texto: o nome inteiro em qualquer posição, ou uma palavra
 * que só uma conta tem — esta só vale no FIM da frase ou depois de
 * "no/na/pelo/via…" (para "caixa de leite" não virar a conta Caixa).
 */
export function matchAccount(text: string, accounts: Account[]): AccountMatch {
  const toks = text.split(/\s+/).filter(Boolean);
  const n = toks.map((t) => words(t).join(""));
  const active = accounts.filter((a) => a.id && !a.archived);
  const names = active.map((a) => ({ id: a.id!, w: words(a.name) })).filter((a) => a.w.length > 0);

  const cut = (from: number, len: number, id: string): AccountMatch => {
    let start = from;
    if (start > 0 && ACCOUNT_PREPS.has(n[start - 1])) start--;
    // "na conta nubank": tira também a preposição antes de "conta".
    if (start > 0 && n[start] === "conta" && ACCOUNT_PREPS.has(n[start - 1])) start--;
    const rest = [...toks.slice(0, start), ...toks.slice(from + len)];
    return { accountId: id, rest: rest.join(" ") };
  };

  // 1) Nome inteiro (nomes mais longos primeiro: "Nubank PJ" antes de "Nubank").
  for (const acc of [...names].sort((a, b) => b.w.length - a.w.length)) {
    for (let i = 0; i + acc.w.length <= n.length; i++) {
      if (!acc.w.every((w, k) => n[i + k] === w)) continue;
      const single = acc.w.length === 1;
      const atEnd = i + acc.w.length === n.length;
      const afterPrep = i > 0 && ACCOUNT_PREPS.has(n[i - 1]);
      if (single && !atEnd && !afterPrep) continue;
      return cut(i, acc.w.length, acc.id);
    }
  }
  // 2) Uma palavra que identifica uma única conta, no fim ou após preposição.
  for (let i = n.length - 1; i >= 0; i--) {
    const w = n[i];
    if (w.length < 3 || ACCOUNT_GENERIC.has(w)) continue;
    const atEnd = i === n.length - 1;
    const afterPrep = i > 0 && ACCOUNT_PREPS.has(n[i - 1]);
    if (!atEnd && !afterPrep) continue;
    const owners = names.filter((a) => a.w.includes(w));
    if (owners.length === 1) return cut(i, 1, owners[0].id);
  }
  return { accountId: null, rest: text };
}

// ── Montagem dos rascunhos ─────────────────────────────────────────────────

/** Vários nomes numa frase só: "Rita Chaves e Piaccere", "Rita, Piaccere". */
function splitNames(text: string): string[] {
  return text.split(/\s*,\s*|\s+e\s+/i).map((s) => s.trim()).filter(Boolean);
}

function settleFromMatches(
  billKind: BillKind,
  title: string,
  matches: Bill[],
  preselect: Set<string>,
  p: ParsedLine,
  today: string,
  fuzzy: boolean,
): SettleData {
  const shown = matches.slice(0, MAX_ITEMS);
  return {
    kind: "settle",
    billKind,
    title,
    items: shown.map((b) => ({ id: b.id!, on: preselect.has(b.id!) })),
    payDate: p.date ?? today,
    accountId: null,
    amount: p.amount,
    mode: "auto",
    ...(matches.length > shown.length ? { found: matches.length } : {}),
    ...(fuzzy ? { fuzzy: true } : {}),
  };
}

/**
 * Com vários títulos de mesmo nome (parcelas, mensalidades), o provável é o
 * que vence primeiro — ou, se a pessoa disse o valor, o que tem esse valor.
 */
function likelyOne(matches: Bill[], amount: number | null): Bill {
  if (amount != null) {
    const same = matches.find((b) => Math.abs(remaining(b) - amount) < 0.005);
    if (same) return same;
  }
  return matches[0];
}

function resolveSettleByName(p: ParsedLine, data: OwnerData, billKind: BillKind, today: string): Resolution | null {
  const search = (q: string) => searchBills(data.bills, data.contacts, billKind, q);

  // "parcela 3 pago": antes de ler o 3 como valor, procura um título com ele no nome.
  if (p.amount != null && p.textWithAmount && p.textWithAmount !== p.text) {
    const withNumber = search(p.textWithAmount);
    if (!withNumber.fuzzy && withNumber.matches.length > 0) {
      const noAmount = { ...p, amount: null };
      return {
        kind: "settle",
        data: settleFromMatches(
          billKind, p.textWithAmount, withNumber.matches,
          new Set([likelyOne(withNumber.matches, null).id!]), noAmount, today, false,
        ),
      };
    }
  }
  if (!p.text) return null;

  const whole = search(p.text);
  if (!whole.fuzzy && whole.matches.length > 0) {
    return {
      kind: "settle",
      data: settleFromMatches(
        billKind, p.text, whole.matches, new Set([likelyOne(whole.matches, p.amount).id!]), p, today, false,
      ),
    };
  }

  // Vários nomes de uma vez: cada um precisa achar pelo menos um título.
  const parts = splitNames(p.text);
  if (parts.length > 1) {
    const found = parts.map((part) => search(part));
    if (found.every((f) => f.matches.length > 0)) {
      const seen = new Set<string>();
      const matches: Bill[] = [];
      const pre = new Set<string>();
      for (const f of found) {
        pre.add(likelyOne(f.matches, null).id!);
        for (const b of f.matches) {
          if (seen.has(b.id!)) continue;
          seen.add(b.id!);
          matches.push(b);
        }
      }
      matches.sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0));
      // Valor digitado não se aplica a vários títulos.
      return {
        kind: "settle",
        data: settleFromMatches(
          billKind, p.text, matches, pre, { ...p, amount: null }, today, found.some((f) => f.fuzzy),
        ),
      };
    }
  }

  // Por aproximação (erro de digitação): mostra, mas sem marcar nada sozinho
  // quando há mais de um candidato.
  if (whole.matches.length > 0) {
    const pre = whole.matches.length === 1 ? new Set([whole.matches[0].id!]) : new Set<string>();
    return { kind: "settle", data: settleFromMatches(billKind, p.text, whole.matches, pre, p, today, true) };
  }
  return null;
}

function resolveEntry(p: ParsedLine, data: OwnerData, today: string): Resolution {
  const acc = matchAccount(p.text, data.accounts);
  const description = acc.rest.trim();
  const remembered = description ? data.memory[memoryKey(description)] : undefined;
  // O tipo dito na frase manda; sem ele, vale o do último lançamento igual.
  const type = p.type ?? remembered?.t ?? "expense";
  const usable = remembered && remembered.t === type ? remembered : undefined;

  const byId = new Map(data.categories.filter((c) => c.id).map((c) => [c.id as string, c]));
  const accountIds = new Set(data.accounts.filter((a) => a.id && !a.archived).map((a) => a.id!));

  let categoryId: string | null = usable?.c && byId.get(usable.c)?.kind === type ? usable.c : null;
  let costCenterId: string | null = categoryId ? (usable?.k ?? effectiveCostCenterId(byId.get(categoryId), byId)) : null;
  let learned = !!categoryId;

  // Sem memória: a descrição é o nome exato de UMA categoria do tipo?
  if (!categoryId && description) {
    const key = memoryKey(description);
    const named = data.categories.filter((c) => c.id && c.kind === type && memoryKey(c.name) === key);
    if (named.length === 1) {
      categoryId = named[0].id!;
      costCenterId = effectiveCostCenterId(named[0], byId);
    }
  }

  let accountId = acc.accountId;
  if (!accountId && usable?.a && accountIds.has(usable.a)) {
    accountId = usable.a;
    learned = true;
  }

  // Existe título em aberto com esse nome? Pode ser a baixa dele.
  let similarBillId: string | null = null;
  if (description) {
    const kind: BillKind = type === "expense" ? "payable" : "receivable";
    const similar = searchBills(data.bills, data.contacts, kind, description);
    if (!similar.fuzzy && similar.matches.length > 0) {
      similarBillId = likelyOne(similar.matches, p.amount).id!;
    }
  }

  return {
    kind: "entry",
    data: {
      kind: "entry",
      type,
      amount: p.amount!,
      description,
      date: p.date ?? today,
      accountId,
      categoryId,
      costCenterId,
      similarBillId,
      learned,
    },
  };
}

/** Uma linha da mensagem → o que fazer com ela. */
export function resolveLine(p: ParsedLine, data: OwnerData, today: string): Resolution {
  // ── Lote por vencimento ──────────────────────────────────────────────────
  if (p.bulk) {
    const { billKind, range } = p.bulk;
    if (range !== "overdue" && !p.verb) return { kind: "list", billKind, range };
    const open = data.bills.filter((b) => b.kind === billKind && !!b.id && remaining(b) > 0);
    const matches = (range === "overdue"
      ? open.filter((b) => b.dueDate < today)
      : open.filter((b) => b.dueDate >= range.start && b.dueDate <= range.end)
    ).sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.description.localeCompare(b.description, "pt-BR")));
    const label = range === "overdue" ? "atrasados" : `vencem ${describeRange(range, today)}`;
    if (matches.length === 0) return { kind: "empty", billKind, label };
    // Com verbo ("…pago") tudo vem marcado; só perguntando, nada marcado.
    const pre = p.verb ? new Set(matches.map((b) => b.id!)) : new Set<string>();
    return {
      kind: "settle",
      data: settleFromMatches(billKind, label, matches, pre, { ...p, amount: null, date: null }, today, false),
    };
  }

  // ── Baixa pelo nome ──────────────────────────────────────────────────────
  if (p.verb) {
    const billKind: BillKind = p.verb === "paid" ? "payable" : "receivable";
    const settle = resolveSettleByName(p, data, billKind, today);
    if (settle) return settle;
    // "paguei 35 almoço": não há título "almoço" → é um gasto novo.
    if (p.amount != null) return resolveEntry(p, data, today);
    if (!p.text) return { kind: "unknown" };
    return { kind: "notfound", billKind, query: p.text };
  }

  // ── Lançamento novo ──────────────────────────────────────────────────────
  if (p.amount != null) return resolveEntry(p, data, today);
  return { kind: "unknown" };
}

/**
 * Rascunho de baixa para o título parecido com um lançamento ("320 energia"
 * com o título Energia em aberto): o dono troca o gasto novo pela baixa.
 */
export function settleFromEntry(entry: EntryData, bill: Bill): SettleData {
  const open = remaining(bill);
  return {
    kind: "settle",
    billKind: bill.kind,
    title: bill.description,
    items: [{ id: bill.id!, on: true }],
    payDate: entry.date,
    accountId: entry.accountId,
    amount: Math.abs(entry.amount - open) < 0.005 ? null : entry.amount,
    mode: "auto",
  };
}

/**
 * Aprende com os lançamentos existentes: para cada descrição, a
 * classificação do lançamento mais recente (se ele não tiver categoria,
 * aproveita a de um mais antigo com a mesma descrição). Ignora taxas,
 * transferências e baixas de título; guarda no máximo `limit` descrições.
 */
export function buildMemory(
  txs: Array<{
    type: string; description: string; accountId: string; categoryId?: string | null;
    costCenterId?: string | null; feeOfId?: string | null; billId?: string | null; date: string; createdAt: number;
  }>,
  limit = 400,
): EntryMemory {
  const sorted = txs
    .filter((t) => (t.type === "expense" || t.type === "income") && !t.feeOfId && !t.billId && !!t.description)
    .sort((a, b) => (a.date === b.date ? b.createdAt - a.createdAt : a.date < b.date ? 1 : -1));
  const out: EntryMemory = {};
  let count = 0;
  for (const t of sorted) {
    const key = memoryKey(t.description);
    if (!key) continue;
    const have = out[key];
    if (have) {
      if (!have.c && t.categoryId && have.t === t.type) {
        have.c = t.categoryId;
        have.k = t.costCenterId ?? null;
      }
      continue;
    }
    if (count >= limit) continue;
    out[key] = {
      t: t.type as "expense" | "income",
      c: t.categoryId ?? null,
      k: t.costCenterId ?? null,
      a: t.accountId || null,
      at: t.createdAt,
    };
    count++;
  }
  return out;
}

/** Guarda a classificação recém-confirmada (e descarta as mais antigas além do limite). */
export function rememberEntry(memory: EntryMemory, entry: EntryData, at: number, limit = 400): EntryMemory {
  const key = memoryKey(entry.description);
  if (!key) return memory;
  const next: EntryMemory = {
    ...memory,
    [key]: { t: entry.type, c: entry.categoryId, k: entry.costCenterId, a: entry.accountId, at },
  };
  const keys = Object.keys(next);
  if (keys.length <= limit) return next;
  const drop = keys.sort((a, b) => next[a].at - next[b].at).slice(0, keys.length - limit);
  for (const k of drop) delete next[k];
  return next;
}
