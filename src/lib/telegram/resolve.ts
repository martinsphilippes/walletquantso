// WalletQuantso — da frase ao rascunho (lógica pura, sem I/O).
//
// Recebe a frase já decomposta (parse.ts) e os cadastros do dono, e decide:
//   • é baixa de título?  → procura o(s) título(s) em aberto pelo centro de
//     custo, pelo nome ou pelo vencimento e monta o rascunho da baixa;
//   • é lançamento novo?  → identifica conta e categoria e monta o rascunho;
//   • não deu para entender → devolve o motivo, para o robô explicar.
//
// Nada aqui grava: o resultado é sempre um rascunho que o dono confirma.

import { effectiveCostCenterId } from "@/lib/categories/tree";
import { remaining } from "@/lib/bills/status";
import { brl } from "@/lib/br/money";
import { costCenterOfBill, describeRange, type DateRange } from "@/lib/reports/day-telegram";
import type { Account, Bill, BillKind, Category, Contact, CostCenter } from "@/types";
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
  costCenters: CostCenter[];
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

/** Palavras que identificam o que foi digitado (sem "de", "conta"…). */
function queryWords(query: string): string[] {
  const all = words(query);
  const useful = all.filter((w) => !QUERY_STOP.has(w));
  return useful.length > 0 ? useful : all;
}

const byDue = (a: Bill, b: Bill) =>
  a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.description.localeCompare(b.description, "pt-BR");

/** Títulos em aberto de um tipo com todas as palavras no nome (exato ou tolerando erro). */
function billsNamed(bills: Bill[], contacts: Contact[], kind: BillKind, query: string, fuzzy: boolean): Bill[] {
  const q = queryWords(query);
  if (q.length === 0) return [];
  const contactName = new Map(contacts.map((c) => [c.id!, c.name]));
  return bills
    .filter((b) => b.kind === kind && !!b.id && remaining(b) > 0)
    .filter((b) => {
      const hay = words(`${b.description} ${b.contactId ? (contactName.get(b.contactId) ?? "") : ""} ${b.documentNumber ?? ""}`);
      return q.every((qw) => hay.some((w) => wordMatches(qw, w, fuzzy)));
    })
    .sort(byDue);
}

/**
 * Títulos EM ABERTO de um tipo cujo nome contém todas as palavras digitadas.
 * Procura na descrição, no contato e no número do documento; cada palavra
 * pode ser só o começo ("piac" acha "Piaccere"). Sem resultado exato, tenta
 * de novo tolerando um erro de digitação. Ordem: vencimento mais antigo
 * primeiro.
 */
export function searchBills(bills: Bill[], contacts: Contact[], kind: BillKind, query: string): BillSearch {
  const exact = billsNamed(bills, contacts, kind, query, false);
  if (exact.length > 0) return { matches: exact, fuzzy: false };
  return { matches: billsNamed(bills, contacts, kind, query, true), fuzzy: true };
}

/**
 * Centros de custo com todas as palavras digitadas no nome (o começo da
 * palavra basta). Havendo mais de um, fica o de nome igual ao digitado.
 */
export function matchCostCenters(costCenters: CostCenter[], query: string, fuzzy = false): CostCenter[] {
  const q = queryWords(query);
  if (q.length === 0) return [];
  const hits = costCenters.filter((c) => c.id && q.every((qw) => words(c.name).some((w) => wordMatches(qw, w, fuzzy))));
  if (hits.length <= 1) return hits;
  const exact = hits.filter((c) => memoryKey(c.name) === memoryKey(query));
  return exact.length > 0 ? exact : hits;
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

// ── Baixa pelo nome ────────────────────────────────────────────────────────
//
// "Rita Chaves pago": o nome pode ser de um CENTRO DE CUSTO — os grupos do
// relatório /pagar, como o dono enxerga as contas do dia — ou de um título
// (descrição, contato, nº do documento). O centro de custo vem primeiro.
//
// Dos títulos achados, ficam marcados os do DIA DE REFERÊNCIA: a data dita
// na frase ou, sem data, hoje. Sem nenhum nesse dia, os do último dia antes
// dele (o atrasado mais recente); sem esses, os do próximo vencimento. Assim
// "Fulano pago" marca a conta de hoje, não uma esquecida de semanas atrás,
// e a parcela atrasada continua vindo antes das próximas.

/** Vários nomes numa frase só: "Rita Chaves e Piaccere", "Rita, Piaccere". */
function splitNames(text: string): string[] {
  return text.split(/\s*,\s*|\s+e\s+/i).map((s) => s.trim()).filter(Boolean);
}

/** "Rita Chaves atrasadas pagas": só os vencidos (o resto da frase é o nome). */
const OVERDUE_WORDS = /(?:^|\s)(?:em\s+atraso|atrasad[oa]s?|vencid[oa]s?)(?=\s|$)/gi;

const sameMoney = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** O dia cujos títulos ficam marcados (ver o comentário acima). */
function pickDay(bills: Bill[], ref: string): string {
  const days = [...new Set(bills.map((b) => b.dueDate))].sort();
  if (days.includes(ref)) return ref;
  return days.filter((d) => d < ref).pop() ?? days[0];
}

/** Até MAX_ITEMS candidatos, os marcados primeiro e depois os de vencimento mais perto. */
function nearest(cands: Bill[], day: string, keep: Bill[]): Bill[] {
  if (cands.length <= MAX_ITEMS) return [...cands].sort(byDue);
  const kept = new Set(keep.map((b) => b.id));
  const dist = (b: Bill) => Math.abs(Date.parse(b.dueDate) - Date.parse(day));
  return [...cands]
    .sort((a, b) => Number(kept.has(b.id)) - Number(kept.has(a.id)) || dist(a) - dist(b))
    .slice(0, MAX_ITEMS)
    .sort(byDue);
}

/** Um nome resolvido: o que aparece no resumo e o que já vem marcado. */
interface Found {
  /** Como o pedido aparece no resumo. */
  label: string;
  shown: Bill[];
  pre: Bill[];
  /** Quantos foram achados (pode passar do que cabe no resumo). */
  total: number;
  fuzzy: boolean;
  /** Valor da frase que segue para o resumo (null = só serviu para escolher). */
  amount: number | null;
  note?: string;
  /** Veio de um grupo (centro de custo, vencimento), não do nome de um título. */
  group?: boolean;
}

/**
 * O valor dito na frase escolhe o título com esse valor em aberto, ou o dia
 * inteiro quando é o total dele. Sem bater com nada: num título só, é baixa
 * parcial; em vários, não dá para saber a quem se aplica — o dia fica
 * marcado, com um aviso.
 */
function withAmount(cands: Bill[], day: Bill[], amount: number | null): Pick<Found, "pre" | "amount" | "note"> {
  if (amount == null) return { pre: day, amount: null };
  const one = day.find((b) => sameMoney(remaining(b), amount)) ?? cands.find((b) => sameMoney(remaining(b), amount));
  if (one) return { pre: [one], amount: null };
  if (sameMoney(day.reduce((s, b) => s + remaining(b), 0), amount)) return { pre: day, amount: null };
  if (day.length === 1) return { pre: day, amount };
  return { pre: day, amount: null, note: `O valor ${brl(amount)} não bate com nenhum título nem com o total. Confira os marcados.` };
}

interface Want {
  billKind: BillKind;
  /** Dia de referência (a data da frase, ou hoje). */
  ref: string;
  today: string;
  /** Só os vencidos. */
  overdue: boolean;
  amount: number | null;
  fuzzy: boolean;
}

/** "terça, 15/12/2026 (hoje)" — ou o dia achado, avisando quando não é o de referência. */
function dayText(day: string, w: Want): string {
  const text = `vencem ${describeRange({ start: day, end: day }, w.today)}`;
  if (day === w.ref) return text;
  return `${text} · nada vence ${w.ref === w.today ? "hoje" : describeRange({ start: w.ref, end: w.ref }, w.today)}`;
}

/** Os títulos de um centro de custo. null = o nome não é de centro nenhum. */
function findCostCenter(query: string, data: OwnerData, w: Want): Found | { empty: string } | null {
  const centers = matchCostCenters(data.costCenters, query, w.fuzzy);
  if (centers.length === 0) return null;
  const ids = new Set(centers.map((c) => c.id!));
  const byCat = new Map(data.categories.filter((c) => c.id).map((c) => [c.id!, c]));
  const name = centers.map((c) => c.name).join(" + ");
  const open = data.bills.filter(
    (b) => b.kind === w.billKind && !!b.id && remaining(b) > 0 && ids.has(costCenterOfBill(b, byCat) ?? ""),
  );
  const cands = (w.overdue ? open.filter((b) => b.dueDate < w.today) : open).sort(byDue);
  if (cands.length === 0) {
    return { empty: `${w.overdue ? "atrasada " : ""}no centro de custo ${name}` };
  }
  // Nome que serve a mais de um centro, ou achado por aproximação: mostra,
  // mas não marca sozinho.
  const unsure = centers.length > 1 || w.fuzzy;
  if (w.overdue) {
    const shown = cands.slice(0, MAX_ITEMS);
    return {
      label: `${name} · atrasados`, shown, pre: unsure ? [] : shown, total: cands.length, fuzzy: w.fuzzy, amount: null, group: true,
    };
  }
  // Como no relatório: só os do dia.
  const day = pickDay(cands, w.ref);
  const dayBills = cands.filter((b) => b.dueDate === day);
  const a = withAmount(dayBills, dayBills, w.amount);
  const shown = dayBills.slice(0, MAX_ITEMS);
  return {
    label: `${name} · ${dayText(day, w)}`,
    shown,
    pre: unsure && shown.length > 1 ? [] : a.pre,
    total: dayBills.length,
    fuzzy: w.fuzzy,
    amount: a.amount,
    note: a.note,
    group: true,
  };
}

/** Os títulos com esse nome. null = nenhum. */
function findBills(query: string, data: OwnerData, w: Want): Found | null {
  const all = billsNamed(data.bills, data.contacts, w.billKind, query, w.fuzzy);
  const cands = w.overdue ? all.filter((b) => b.dueDate < w.today) : all;
  if (cands.length === 0) return null;
  // Por aproximação com mais de um candidato: mostra, sem marcar nada sozinho.
  const unsure = w.fuzzy && cands.length > 1;
  if (w.overdue) {
    const shown = cands.slice(0, MAX_ITEMS);
    return { label: query, shown, pre: unsure ? [] : shown, total: cands.length, fuzzy: w.fuzzy, amount: null };
  }
  const day = pickDay(cands, w.ref);
  const a = withAmount(cands, cands.filter((b) => b.dueDate === day), w.amount);
  const pre = unsure ? [] : a.pre;
  return {
    label: query,
    shown: nearest(cands, day, pre),
    pre,
    total: cands.length,
    fuzzy: w.fuzzy,
    amount: a.amount,
    note: a.note,
  };
}

/** Centro de custo primeiro; depois o nome do título. */
function findName(query: string, data: OwnerData, w: Want): Found | { empty: string } | null {
  const center = findCostCenter(query, data, w);
  if (center && !("empty" in center)) return center;
  return findBills(query, data, w) ?? center;
}

function settleDraft(f: Found, billKind: BillKind, payDate: string): SettleData {
  const on = new Set(f.pre.map((b) => b.id));
  return {
    kind: "settle",
    billKind,
    title: f.label,
    items: f.shown.map((b) => ({ id: b.id!, on: on.has(b.id) })),
    payDate,
    accountId: null,
    amount: f.amount,
    mode: "auto",
    ...(f.total > f.shown.length ? { found: f.total } : {}),
    ...(f.fuzzy ? { fuzzy: true } : {}),
    ...(f.note ? { note: f.note } : {}),
    ...(f.group ? { group: true } : {}),
  };
}

/**
 * Com vários títulos de mesmo nome (parcelas, mensalidades), o provável é o
 * que vence primeiro — ou, se a pessoa disse o valor, o que tem esse valor.
 */
function likelyOne(matches: Bill[], amount: number | null): Bill {
  if (amount != null) {
    const same = matches.find((b) => sameMoney(remaining(b), amount));
    if (same) return same;
  }
  return matches[0];
}

function resolveSettleByName(p: ParsedLine, data: OwnerData, billKind: BillKind, today: string): Resolution | null {
  const strip = (t: string) => t.replace(OVERDUE_WORDS, " ").replace(/\s+/g, " ").trim();
  const text = strip(p.text);
  const textWithAmount = strip(p.textWithAmount);
  const overdue = text !== p.text.trim();
  const want = (amount: number | null, fuzzy: boolean): Want => ({
    billKind, ref: p.date ?? today, today, overdue, amount, fuzzy,
  });
  const payDate = p.date ?? today;
  const ok = (f: Found | { empty: string } | null): f is Found => !!f && !("empty" in f);

  // "parcela 3 pago": antes de ler o 3 como valor, procura um nome com ele.
  if (p.amount != null && textWithAmount && textWithAmount !== text) {
    const f = findName(textWithAmount, data, want(null, false));
    if (ok(f)) return { kind: "settle", data: settleDraft(f, billKind, payDate) };
  }
  if (!text) return null;

  const whole = findName(text, data, want(p.amount, false));
  if (ok(whole)) return { kind: "settle", data: settleDraft(whole, billKind, payDate) };

  // Vários nomes de uma vez: cada um precisa achar alguma coisa.
  const parts = splitNames(text);
  if (parts.length > 1) {
    const found = parts.map((part) => {
      const f = findName(part, data, want(null, false));
      return ok(f) ? f : findName(part, data, want(null, true));
    });
    if (found.every(ok)) {
      const all = [...new Map(found.flatMap((f) => f.shown).map((b) => [b.id, b])).values()];
      const pre = found.flatMap((f) => f.pre);
      const shown = nearest(all, payDate, pre);
      const merged: Found = {
        label: found.map((f) => f.label).join(" + "),
        shown,
        pre,
        total: all.length,
        fuzzy: found.some((f) => f.fuzzy),
        // Valor digitado não se aplica a vários nomes.
        amount: null,
        group: found.some((f) => f.group),
      };
      return { kind: "settle", data: settleDraft(merged, billKind, payDate) };
    }
  }

  // Por aproximação (nome digitado com erro).
  const fuzzy = findName(text, data, want(p.amount, true));
  if (ok(fuzzy)) return { kind: "settle", data: settleDraft(fuzzy, billKind, payDate) };
  if (whole && "empty" in whole) return { kind: "empty", billKind, label: whole.empty };
  return null;
}

/**
 * Baixa dos títulos de um vencimento (ou dos atrasados) — opcionalmente só
 * os de um centro de custo ("" = sem centro), como num grupo do relatório
 * /pagar. `pick`: já vêm marcados (pedido com "pago") ou só listados.
 */
export function settleForRange(
  data: Pick<OwnerData, "bills" | "categories" | "costCenters">,
  billKind: BillKind,
  range: DateRange | "overdue",
  today: string,
  opts: { pick: boolean; costCenterId?: string },
): Resolution {
  let open = data.bills.filter((b) => b.kind === billKind && !!b.id && remaining(b) > 0);
  let center = "";
  if (opts.costCenterId !== undefined) {
    const byCat = new Map(data.categories.filter((c) => c.id).map((c) => [c.id!, c]));
    open = open.filter((b) => (costCenterOfBill(b, byCat) ?? "") === opts.costCenterId);
    center = opts.costCenterId
      ? (data.costCenters.find((c) => c.id === opts.costCenterId)?.name ?? "Centro removido")
      : "Sem centro de custo";
  }
  const matches = (
    range === "overdue"
      ? open.filter((b) => b.dueDate < today)
      : open.filter((b) => b.dueDate >= range.start && b.dueDate <= range.end)
  ).sort(byDue);
  const when = range === "overdue" ? "atrasados" : `vencem ${describeRange(range, today)}`;
  const label = center ? `${center} · ${when}` : when;
  if (matches.length === 0) return { kind: "empty", billKind, label };
  const shown = matches.slice(0, MAX_ITEMS);
  const f: Found = { label, shown, pre: opts.pick ? shown : [], total: matches.length, fuzzy: false, amount: null, group: true };
  return { kind: "settle", data: settleDraft(f, billKind, today) };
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
    // Com verbo ("…pago") tudo vem marcado; só perguntando, nada marcado.
    return settleForRange(data, billKind, range, today, { pick: !!p.verb });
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
/**
 * Baixa do título escolhido pelo link /baixa_… de uma linha de relatório.
 * Mais de um (dois títulos com o mesmo código, raríssimo): nenhum vem
 * marcado, e a pessoa escolhe.
 */
export function settleChosen(bills: Bill[], today: string): SettleData {
  const shown = [...bills].sort(byDue).slice(0, MAX_ITEMS);
  const one = shown.length === 1;
  return {
    kind: "settle",
    billKind: shown[0].kind,
    title: one ? shown[0].description : "Qual destes?",
    items: shown.map((b) => ({ id: b.id!, on: one })),
    payDate: today,
    accountId: null,
    amount: null,
    mode: "auto",
  };
}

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
