// WalletQuantso — "/recebimentos <cliente> <período>" no Telegram (lógica pura).
//
// Tudo o que um cliente pagou num período: total, quantidade, separado em
// semanais, mensais e outros; a comparação com o período anterior; e o que
// ainda está em aberto desse cliente no período. Sem cliente, o ranking de
// quem mais pagou.
//
// Quem é o cliente: a lista oficial é a da tela Clientes. Cada um é achado,
// nesta ordem, pelo contato ligado ao lançamento (ou ao título do qual ele é
// baixa); pela categoria do cliente, quando ela é só dele; e pelo nome na
// descrição, para pegar o que veio do extrato do banco sem contato. Contato e
// categoria fora da tela Clientes também podem ser pedidos pelo nome. Cada
// recebimento conta uma vez só.
//
// Conta a data em que o dinheiro entrou: os lançamentos de receita (o caixa),
// não os títulos. Um recebimento abatido em dois títulos (semanal dentro do
// mensal) continua sendo um lançamento só.

import type { Account, Bill, Category, Client, Contact, Transaction } from "@/types";
import { remaining } from "@/lib/bills/status";
import { parseDateArg, type DateRange } from "./day-telegram";
import { escapeHtml } from "./payables-telegram";

const MAX_MESSAGE = 3800;
/** Acima disto, cada grupo mostra um total por mês em vez de uma linha por recebimento. */
const MAX_DAYS_DETAILED = 62;
const MAX_OPEN_LINES = 8;
const MAX_RANKING = 15;
const MAX_CLIENT_NAMES = 30;

const brl = (n: number) => n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const round = (n: number) => Math.round(n * 100) / 100;
const brDate = (iso: string) => iso.split("-").reverse().join("/");
const shortDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const normalize = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

const MONTHS = [
  "janeiro", "fevereiro", "março", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
];
const MONTH_ABBR = MONTHS.map((m) => normalize(m).slice(0, 3));

// ── Datas ──────────────────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (y: number, m: number, d: number) => {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
};
const parts = (s: string) => s.split("-").map(Number) as [number, number, number];
function addDays(s: string, n: number): string {
  const [y, m, d] = parts(s);
  return iso(y, m, d + n);
}
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const dayCount = (r: DateRange) =>
  Math.round((Date.parse(`${r.end}T00:00:00Z`) - Date.parse(`${r.start}T00:00:00Z`)) / 86_400_000) + 1;

export type PeriodKind = "day" | "week" | "month" | "year" | "range";

export interface Period extends DateRange {
  kind: PeriodKind;
}

const monthPeriod = (y: number, m: number): Period => ({
  start: iso(y, m, 1),
  end: iso(y, m, lastDay(y, m)),
  kind: "month",
});
const yearPeriod = (y: number): Period => ({ start: `${y}-01-01`, end: `${y}-12-31`, kind: "year" });
function weekPeriod(today: string, back: number): Period {
  const [y, m, d] = parts(today);
  const dow = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // segunda = 0
  const start = addDays(today, -dow - 7 * back);
  return { start, end: addDays(start, 6), kind: "week" };
}

/** Mês pelo nome ou número: "dezembro", "dez", "dezembro 2026", "dez/26", "12/2026". */
function parseMonth(t: string, today: string): Period | null {
  const [ty, tm] = parts(today);
  const named = /^([a-zç]+)(?:\s*(?:\/|de|-)?\s*(\d{2}|\d{4}))?$/.exec(t);
  const numeric = /^(\d{1,2})\/(\d{4})$/.exec(t);
  let month = 0;
  let year: number | null = null;
  if (named) {
    const word = normalize(named[1]);
    const i = word.length >= 3 ? MONTHS.findIndex((mm, k) => normalize(mm) === word || MONTH_ABBR[k] === word) : -1;
    if (i < 0) return null;
    month = i + 1;
    if (named[2]) year = Number(named[2]) + (named[2].length === 2 ? 2000 : 0);
  } else if (numeric) {
    month = Number(numeric[1]);
    year = Number(numeric[2]);
    if (month < 1 || month > 12) return null;
  } else return null;
  // Sem ano: o último mês com esse nome que já começou ("dezembro" em janeiro
  // é o que acabou de passar).
  if (year === null) year = month > tm ? ty - 1 : ty;
  return monthPeriod(year, month);
}

/**
 * Período pedido em português. Vazio = o mês atual. Aceita hoje, ontem,
 * semana, semana passada, mês, mês passado, o nome do mês (com ou sem ano),
 * ano, ano passado, um ano ("2026") e as datas do /receber ("25/12",
 * "01/12 a 15/12").
 */
export function parsePeriod(text: string, today: string): Period | null {
  const t = normalize(text).replace(/\s+/g, " ");
  const [ty, tm] = parts(today);
  if (t === "" || /^(este |esse )?mes( atual)?$/.test(t)) return monthPeriod(ty, tm);
  if (t === "mes passado") return tm === 1 ? monthPeriod(ty - 1, 12) : monthPeriod(ty, tm - 1);
  if (/^(esta |essa )?semana( atual)?$/.test(t)) return weekPeriod(today, 0);
  if (t === "semana passada") return weekPeriod(today, 1);
  if (/^(este |esse )?ano( atual)?$/.test(t)) return yearPeriod(ty);
  if (t === "ano passado") return yearPeriod(ty - 1);
  const year = /^(\d{4})$/.exec(t);
  if (year) return yearPeriod(Number(year[1]));
  const month = parseMonth(t, today);
  if (month) return month;
  const r = parseDateArg(text, today);
  if (!r) return null;
  return { ...r, kind: r.start === r.end ? "day" : "range" };
}

/** O período anterior de mesmo tipo (mês → mês anterior, semana → semana anterior…). */
export function previousPeriod(p: Period): Period {
  const [y, m] = parts(p.start);
  if (p.kind === "month") return m === 1 ? monthPeriod(y - 1, 12) : monthPeriod(y, m - 1);
  if (p.kind === "year") return yearPeriod(y - 1);
  const n = dayCount(p);
  return { start: addDays(p.start, -n), end: addDays(p.start, -1), kind: p.kind };
}

/** "dezembro/2026", "2026", "semana de 28/12 a 03/01", "25/12/2026", "01/12 a 15/12/2026". */
export function periodLabel(p: Period): string {
  const [y, m] = parts(p.start);
  if (p.kind === "month") return `${MONTHS[m - 1]}/${y}`;
  if (p.kind === "year") return String(y);
  if (p.kind === "day") return brDate(p.start);
  const head = p.kind === "week" ? "semana de " : "";
  const from = p.start.slice(0, 4) === p.end.slice(0, 4) ? shortDate(p.start) : brDate(p.start);
  return `${head}${from} a ${brDate(p.end)}`;
}

/**
 * Separa "Rita Chaves dezembro" em cliente e período: o maior final de texto
 * que é um período; o resto é o nome. Sem período, vale o mês atual.
 */
export function splitQuery(text: string, today: string): { name: string; period: Period; explicit: boolean } {
  const words = text.trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const period = parsePeriod(words.slice(i).join(" "), today);
    if (period) return { name: words.slice(0, i).join(" "), period, explicit: true };
  }
  return { name: words.join(" "), period: parsePeriod("", today)!, explicit: false };
}

// ── Quem é o cliente ───────────────────────────────────────────────────────

// Palavras sem identidade (bancárias ou de ligação) não contam para achar o nome.
const STOPWORDS = new Set([
  "pix", "ted", "doc", "boleto", "pagamento", "pagto", "transferencia", "transf",
  "recebimento", "recebido", "recebida", "enviado", "envio", "de", "da", "do", "das", "dos", "e",
  "ltda", "me", "eireli", "sa",
]);

/** Palavras de um nome ou descrição, sem acento, sem as palavras vazias. */
export function nameWords(s: string): string[] {
  return normalize(s)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
}

/**
 * O texto tem o nome? Cada palavra do nome pedido é o começo de uma palavra
 * do texto ("Rita Cha" acha "Rita Chaves — Semanal").
 */
export function hasName(query: string[], text: string | null | undefined): boolean {
  if (query.length === 0 || !text) return false;
  const words = nameWords(text);
  return query.every((q) => words.some((w) => w.startsWith(q)));
}

export interface ClientOption {
  /** Documento que o botão de escolha leva (cliente, contato ou categoria). */
  id: string;
  name: string;
  /** Está na tela Clientes (a lista oficial). */
  registered: boolean;
  /** Contatos desse cliente (cadastro repetido conta como um só cliente). */
  contactIds: string[];
  /** Categorias que são só dele; numa opção de categoria, ela e as de baixo. */
  categoryIds: string[];
  /** Nome da categoria, quando foi por ela que o pedido achou o cliente. */
  viaCategory?: string;
}

const nameKey = (s: string) => nameWords(s).join(" ");

/** Tudo o que identifica um cliente, montado uma vez por relatório. */
interface Directory {
  registered: ClientOption[];
  /** Contatos que não são de nenhum cliente da tela Clientes. */
  others: ClientOption[];
  categories: Category[];
  /** Cliente dono da categoria (ou da categoria mais próxima acima dela). */
  ownerOf: (categoryId: string | null | undefined) => ClientOption | null;
}

function directory(data: ReceiptsData): Directory {
  const cats = new Map(data.categories.filter((c) => c.id).map((c) => [c.id!, c]));
  const registered = new Map<string, ClientOption>();
  const owners = new Map<string, Set<ClientOption>>();
  for (const c of data.clients ?? []) {
    const key = nameKey(c.name) || c.name;
    const opt = registered.get(key) ?? { id: c.id!, name: c.name, registered: true, contactIds: [], categoryIds: [] };
    registered.set(key, opt);
    if (c.contactId && !opt.contactIds.includes(c.contactId)) opt.contactIds.push(c.contactId);
    if (c.categoryId) owners.set(c.categoryId, (owners.get(c.categoryId) ?? new Set()).add(opt));
  }
  // Categoria usada por dois clientes não diz de quem é o dinheiro.
  for (const [id, set] of owners) if (set.size === 1) [...set][0].categoryIds.push(id);

  const taken = new Set([...registered.values()].flatMap((o) => o.contactIds));
  const others = new Map<string, ClientOption>();
  for (const c of data.contacts) {
    if (!c.id || taken.has(c.id)) continue;
    const key = nameKey(c.name) || c.name;
    const client = registered.get(key);
    if (client) {
      client.contactIds.push(c.id);
      continue;
    }
    const opt = others.get(key) ?? { id: c.id, name: c.name, registered: false, contactIds: [], categoryIds: [] };
    opt.contactIds.push(c.id);
    others.set(key, opt);
  }

  const ownerOf = (categoryId: string | null | undefined): ClientOption | null => {
    const seen = new Set<string>();
    for (let id = categoryId; id && !seen.has(id); id = cats.get(id)?.parentId) {
      seen.add(id);
      const set = owners.get(id);
      if (set) return set.size === 1 ? [...set][0] : null;
    }
    return null;
  };
  return {
    registered: [...registered.values()],
    others: [...others.values()],
    categories: [...cats.values()],
    ownerOf,
  };
}

/** A categoria e todas as que ficam debaixo dela. */
function withChildren(ids: string[], categories: Category[]): string[] {
  const out = new Set(ids);
  for (let size = -1; size !== out.size; ) {
    size = out.size;
    for (const c of categories) if (c.parentId && out.has(c.parentId)) out.add(c.id!);
  }
  return [...out];
}

/**
 * Quem foi pedido. Nome igual vence nome parcial e, em cada um, a tela
 * Clientes (pelo nome ou pela categoria que é só do cliente) vence os outros
 * contatos, que vencem as categorias de receita.
 */
export function findClients(query: string, data: ReceiptsData): ClientOption[] {
  const q = nameWords(query);
  if (q.length === 0) return [];
  const dir = directory(data);
  const catName = new Map(dir.categories.map((c) => [c.id!, c.name]));

  const byCategory = new Map<string, ClientOption>();
  for (const c of dir.categories) {
    if (c.kind !== "income") continue;
    const key = nameKey(c.name) || c.name;
    const opt = byCategory.get(key) ?? { id: c.id!, name: c.name, registered: false, contactIds: [], categoryIds: [] };
    opt.categoryIds.push(c.id!);
    byCategory.set(key, opt);
  }

  const search = (test: (name: string) => boolean): ClientOption[] => {
    const clients = dir.registered.flatMap((o) => {
      if (test(o.name)) return [o];
      const via = o.categoryIds.map((id) => catName.get(id)).find((n) => n && test(n));
      return via ? [{ ...o, viaCategory: via }] : [];
    });
    if (clients.length > 0) return clients;
    const contacts = dir.others.filter((o) => test(o.name));
    if (contacts.length > 0) return contacts;
    return [...byCategory.values()]
      .filter((o) => test(o.name))
      .map((o) => ({ ...o, categoryIds: withChildren(o.categoryIds, dir.categories) }));
  };
  const exact = search((name) => nameKey(name) === q.join(" "));
  const found = exact.length > 0 ? exact : search((name) => hasName(q, name));
  return found.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
}

/** O cliente de um botão de escolha (também os botões antigos, que levam o contato). */
export function clientById(id: string, data: ReceiptsData): ClientOption | null {
  const dir = directory(data);
  const sameName = data.clients?.find((c) => c.id === id)?.name;
  const client = dir.registered.find((o) => o.id === id || o.contactIds.includes(id) || o.name === sameName);
  if (client) return client;
  const contact = dir.others.find((o) => o.contactIds.includes(id));
  if (contact) return contact;
  const cat = dir.categories.find((c) => c.id === id);
  return cat ? (findClients(cat.name, data).find((o) => o.categoryIds.includes(id)) ?? null) : null;
}

// ── O relatório ────────────────────────────────────────────────────────────

export type ReceiptGroup = "Semanais" | "Mensais" | "Outros";

export interface Receipt {
  tx: Transaction;
  group: ReceiptGroup;
  /** Como se soube que é do cliente. */
  how: "contact" | "category" | "name";
}

export interface ReceiptsData {
  transactions: Transaction[];
  bills: Bill[];
  contacts: Contact[];
  clients?: Client[];
  accounts: Account[];
  categories: Category[];
}

/** Semanal, mensal ou outro, pela descrição (do lançamento e do título) e pela categoria. */
function groupOf(t: Transaction, bill: Bill | undefined, cat: Category | undefined): ReceiptGroup {
  const text = normalize(`${t.description} ${bill?.description ?? ""} ${cat?.name ?? ""}`);
  if (/\bsemana(l|is)?\b/.test(text)) return "Semanais";
  if (/\bmensa(l|is|lidade)\b|\bmes\b/.test(text)) return "Mensais";
  return "Outros";
}

/** Receitas do caixa no intervalo (sem transferências nem taxas). */
function incomesIn(txs: Transaction[], r: DateRange): Transaction[] {
  return txs.filter((t) => t.type === "income" && !t.feeOfId && t.date >= r.start && t.date <= r.end);
}

interface Entry {
  contactId: string | null | undefined;
  categoryId: string | null | undefined;
  texts: Array<string | null | undefined>;
}

/** O contato e a categoria do lançamento; na falta deles, os do título. */
const entryOf = (t: Transaction, bill: Bill | undefined): Entry => ({
  contactId: t.contactId || bill?.contactId,
  categoryId: t.categoryId || bill?.categoryId,
  texts: [t.description, bill?.description],
});

/**
 * Cliente da tela Clientes de um lançamento: o contato manda; sem contato de
 * cliente, a categoria que é só dele. Contato de dois clientes: a categoria ou
 * o nome na descrição desempata; sem desempate, é dos dois.
 */
function registeredOf(dir: Directory, e: Entry): { clients: ClientOption[]; how: "contact" | "category" } | null {
  const owner = dir.ownerOf(e.categoryId);
  const byContact = e.contactId ? dir.registered.filter((o) => o.contactIds.includes(e.contactId!)) : [];
  if (byContact.length > 0) {
    const named = byContact.filter((o) => e.texts.some((s) => hasName(nameWords(o.name), s)));
    const clients =
      byContact.length === 1 ? byContact : owner && byContact.includes(owner) ? [owner] : named.length === 1 ? named : byContact;
    return { clients, how: "contact" };
  }
  return owner ? { clients: [owner], how: "category" } : null;
}

/** Como saber se um lançamento (ou título) é do cliente escolhido. */
function matcher(dir: Directory, option: ClientOption | null, query: string) {
  const ids = new Set(option?.contactIds ?? []);
  const catIds = new Set(option?.categoryIds ?? []);
  // Escolhido um cliente, o nome dele (completo) é o que se procura na descrição.
  const words = nameWords(option?.name ?? query);
  return (e: Entry): Receipt["how"] | null => {
    // Pedido de uma categoria: vale o que está classificado nela.
    if (option && !option.registered && e.categoryId && catIds.has(e.categoryId)) return "category";
    const reg = registeredOf(dir, e);
    if (reg) return option?.registered && reg.clients.some((c) => c.id === option.id) ? reg.how : null;
    if (e.contactId) return ids.has(e.contactId) ? "contact" : null; // de OUTRO contato: nunca pelo nome
    return e.texts.some((s) => hasName(words, s)) ? "name" : null;
  };
}

export interface ClientReceipts {
  receipts: Receipt[];
  total: number;
  previousTotal: number;
  previous: Period;
  open: Bill[];
  openTotal: number;
}

/** Recebimentos do cliente no período, o total do anterior e o que está em aberto. */
export function clientReceipts(
  data: ReceiptsData,
  option: ClientOption | null,
  query: string,
  period: Period,
  today: string,
): ClientReceipts {
  const bills = new Map(data.bills.filter((b) => b.id).map((b) => [b.id!, b]));
  const cats = new Map(data.categories.filter((c) => c.id).map((c) => [c.id!, c]));
  const match = matcher(directory(data), option, query);
  const of = (t: Transaction) => {
    const bill = t.billId ? bills.get(t.billId) : undefined;
    return { bill, how: match(entryOf(t, bill)) };
  };

  const receipts: Receipt[] = [];
  for (const t of incomesIn(data.transactions, period)) {
    const { bill, how } = of(t);
    if (!how) continue;
    receipts.push({ tx: t, group: groupOf(t, bill, t.categoryId ? cats.get(t.categoryId) : undefined), how });
  }
  receipts.sort((a, b) => (a.tx.date < b.tx.date ? -1 : a.tx.date > b.tx.date ? 1 : 0));

  // Período ainda correndo: compara com o mesmo trecho do anterior (1 a 2 de
  // janeiro com 1 a 2 de dezembro), não com o anterior inteiro.
  let previous = previousPeriod(period);
  if (period.start <= today && today < period.end) {
    const elapsed = dayCount({ start: period.start, end: today });
    const end = addDays(previous.start, elapsed - 1);
    previous = { ...previous, end: end < previous.end ? end : previous.end };
  }
  const previousTotal = round(
    incomesIn(data.transactions, previous)
      .filter((t) => of(t).how)
      .reduce((s, t) => s + t.amount, 0),
  );

  const open = data.bills
    .filter(
      (b) =>
        b.kind === "receivable" &&
        b.dueDate >= period.start &&
        b.dueDate <= period.end &&
        remaining(b) > 0.005 &&
        !!match({ contactId: b.contactId, categoryId: b.categoryId, texts: [b.description] }),
    )
    .sort((a, b) => (a.dueDate < b.dueDate ? -1 : 1));

  return {
    receipts,
    total: round(receipts.reduce((s, r) => s + r.tx.amount, 0)),
    previousTotal,
    previous,
    open,
    openTotal: round(open.reduce((s, b) => s + remaining(b), 0)),
  };
}

/** Junta as linhas em mensagens que cabem no Telegram. */
function pack(lines: string[]): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of lines) {
    if (cur && cur.length + line.length + 1 > MAX_MESSAGE) {
      out.push(cur);
      cur = "";
    }
    cur = cur ? `${cur}\n${line}` : line;
  }
  if (cur) out.push(cur);
  return out;
}

function comparison(total: number, previousTotal: number, previous: Period, fullPrevious: Period): string {
  const trimmed = previous.end !== fullPrevious.end;
  const label = trimmed
    ? `Mesmo trecho de ${periodLabel(fullPrevious)} (${shortDate(previous.start)} a ${shortDate(previous.end)})`
    : periodLabel(previous).replace(/^./, (c) => c.toUpperCase());
  if (previousTotal <= 0) return `📊 ${label}: nada recebido.`;
  const pct = ((total - previousTotal) / previousTotal) * 100;
  const sign = pct > 0 ? "+" : "";
  return `📊 ${label}: ${brl(previousTotal)} (${sign}${pct.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%)`;
}

const MARK: Record<Receipt["how"], string> = { contact: "", category: "  ≡", name: "  ≈" };
const NOTE = {
  category: "≡ achado pela categoria (sem o contato do cliente ligado).",
  name: "≈ achado pelo nome na descrição (sem o contato ligado).",
};

/**
 * Sem período no pedido, vale o mês atual; se nada entrou nele ainda (começo
 * do mês), o mês passado, com o aviso. `hasReceipts`: se o período tem algum.
 */
export function defaultPeriod(today: string, hasReceipts: (p: Period) => boolean): { period: Period; note: string | null } {
  const current = parsePeriod("", today)!;
  const last = previousPeriod(current);
  if (hasReceipts(current) || !hasReceipts(last)) return { period: current, note: null };
  const label = periodLabel(current).replace(/^./, (c) => c.toUpperCase());
  return { period: last, note: `<i>${label} ainda sem recebimentos: mostrando o mês passado.</i>` };
}

/** Alguma receita entrou no período (de qualquer cliente)? */
export const anyReceipt = (data: ReceiptsData, p: Period): boolean => incomesIn(data.transactions, p).length > 0;

/** Nome que não é de ninguém: avisa, em vez de dizer que nada foi recebido. */
export function unknownClientMessage(query: string, data: ReceiptsData): string {
  const names = directory(data).registered.map((o) => o.name).sort((a, b) => a.localeCompare(b, "pt-BR"));
  const shown = names.slice(0, MAX_CLIENT_NAMES).map((n) => `• ${escapeHtml(n)}`);
  if (names.length > MAX_CLIENT_NAMES) shown.push(`… e mais ${names.length - MAX_CLIENT_NAMES}.`);
  return [
    `Não achei nenhum cliente, contato ou categoria com "<b>${escapeHtml(query)}</b>".`,
    ...(shown.length > 0 ? ["", "Seus clientes:", ...shown] : []),
  ].join("\n");
}

/** Mensagens do relatório de um cliente (HTML). */
export function buildClientReceiptsMessages(
  data: ReceiptsData,
  option: ClientOption | null,
  query: string,
  period: Period,
  today: string,
): string[] {
  const r = clientReceipts(data, option, query, period, today);
  const accounts = new Map(data.accounts.filter((a) => a.id).map((a) => [a.id!, a.name]));
  const who = escapeHtml(option?.name ?? query);
  const running = period.start <= today && today < period.end ? ` (até ${shortDate(today)})` : "";
  const lines: string[] = [`💰 <b>${who}</b> — ${periodLabel(period)}${running}`];
  if (option?.viaCategory) lines.push(`<i>${escapeHtml(option.viaCategory)} é a categoria deste cliente.</i>`);

  if (r.receipts.length === 0) {
    lines.push("Nenhum recebimento no período.");
  } else {
    lines.push(`Total recebido: <b>${brl(r.total)}</b> · ${r.receipts.length} recebimento(s)`);
    const detailed = dayCount(period) <= MAX_DAYS_DETAILED;
    for (const g of ["Semanais", "Mensais", "Outros"] as ReceiptGroup[]) {
      const items = r.receipts.filter((x) => x.group === g);
      if (items.length === 0) continue;
      const sum = round(items.reduce((s, x) => s + x.tx.amount, 0));
      lines.push("", `<b>${g}</b> (${items.length}) · ${brl(sum)}`);
      if (detailed) {
        for (const x of items) {
          const acc = accounts.get(x.tx.accountId);
          lines.push(`  ${shortDate(x.tx.date)}  ${brl(x.tx.amount)}${acc ? `  ${escapeHtml(acc)}` : ""}${MARK[x.how]}`);
        }
      } else {
        // Período longo: um total por mês, para caber e dar para comparar.
        const byMonth = new Map<string, { n: number; sum: number }>();
        for (const x of items) {
          const k = x.tx.date.slice(0, 7);
          const v = byMonth.get(k) ?? { n: 0, sum: 0 };
          v.n++;
          v.sum += x.tx.amount;
          byMonth.set(k, v);
        }
        for (const [k, v] of byMonth) {
          const [y, m] = k.split("-").map(Number);
          lines.push(`  ${MONTH_ABBR[m - 1]}/${y}  ${brl(round(v.sum))} (${v.n})`);
        }
      }
    }
    const notes = detailed ? (["category", "name"] as const).filter((h) => r.receipts.some((x) => x.how === h)) : [];
    if (notes.length > 0) lines.push("", ...notes.map((h) => `<i>${NOTE[h]}</i>`));
  }

  lines.push("", comparison(r.total, r.previousTotal, r.previous, previousPeriod(period)));
  if (r.open.length === 0) {
    lines.push("✅ Nada em aberto deste cliente no período.");
  } else {
    lines.push(`⏳ Ainda em aberto no período: ${r.open.length} título(s) · <b>${brl(r.openTotal)}</b>`);
    for (const b of r.open.slice(0, MAX_OPEN_LINES)) {
      const late = b.dueDate < today ? " (venceu)" : "";
      const desc = b.description.length > 48 ? `${b.description.slice(0, 47)}…` : b.description;
      lines.push(`  ${shortDate(b.dueDate)}${late}  ${brl(remaining(b))}  ${escapeHtml(desc)}`);
    }
    if (r.open.length > MAX_OPEN_LINES) lines.push(`  … e mais ${r.open.length - MAX_OPEN_LINES}.`);
  }
  return pack(lines);
}

/** Sem cliente: quem mais pagou no período (com o total e a comparação). */
export function buildReceiptsRankingMessages(data: ReceiptsData, period: Period, today: string): string[] {
  const bills = new Map(data.bills.filter((b) => b.id).map((b) => [b.id!, b]));
  const dir = directory(data);
  // Para o que não tem contato: o nome inteiro na descrição (nome de uma
  // palavra só precisa ter 5 letras ou mais, para não confundir).
  const named = [...dir.registered, ...dir.others]
    .map((o) => ({ name: o.name, words: nameWords(o.name) }))
    .filter((c) => c.words.length >= 2 || (c.words.length === 1 && c.words[0].length >= 5))
    .sort((a, b) => b.words.length - a.words.length);
  const who = (t: Transaction): string | null => {
    const e = entryOf(t, t.billId ? bills.get(t.billId) : undefined);
    const reg = registeredOf(dir, e);
    if (reg) return reg.clients.map((c) => c.name).join(" / ");
    if (e.contactId) return dir.others.find((o) => o.contactIds.includes(e.contactId!))?.name ?? null;
    return named.find((c) => e.texts.some((s) => hasName(c.words, s)))?.name ?? null;
  };

  const incomes = incomesIn(data.transactions, period);
  const total = round(incomes.reduce((s, t) => s + t.amount, 0));
  const groups = new Map<string, { name: string; n: number; sum: number }>();
  let none = { n: 0, sum: 0 };
  for (const t of incomes) {
    const name = who(t);
    if (!name) {
      none = { n: none.n + 1, sum: none.sum + t.amount };
      continue;
    }
    const key = nameWords(name).join(" ");
    const g = groups.get(key) ?? { name, n: 0, sum: 0 };
    groups.set(key, { ...g, n: g.n + 1, sum: g.sum + t.amount });
  }
  const running = period.start <= today && today < period.end ? ` (até ${shortDate(today)})` : "";
  const lines = [`💰 <b>Recebimentos</b> — ${periodLabel(period)}${running}`];
  if (incomes.length === 0) lines.push("Nenhum recebimento no período.");
  else {
    lines.push(`Total: <b>${brl(total)}</b> · ${incomes.length} recebimento(s)`, "");
    const ranked = [...groups.values()].sort((a, b) => b.sum - a.sum);
    ranked.slice(0, MAX_RANKING).forEach((g, i) => {
      lines.push(`${i + 1}. ${escapeHtml(g.name)} — ${brl(round(g.sum))} (${g.n})`);
    });
    if (ranked.length > MAX_RANKING) {
      const rest = ranked.slice(MAX_RANKING);
      lines.push(`… outros ${rest.length} cliente(s) — ${brl(round(rest.reduce((s, g) => s + g.sum, 0)))}`);
    }
    if (none.n > 0) lines.push(`Sem cliente identificado — ${brl(round(none.sum))} (${none.n})`);
  }
  // Comparação do total com o período anterior (o mesmo trecho, se ainda corre).
  let previous = previousPeriod(period);
  if (period.start <= today && today < period.end) {
    const end = addDays(previous.start, dayCount({ start: period.start, end: today }) - 1);
    previous = { ...previous, end: end < previous.end ? end : previous.end };
  }
  const prevTotal = round(incomesIn(data.transactions, previous).reduce((s, t) => s + t.amount, 0));
  lines.push("", comparison(total, prevTotal, previous, previousPeriod(period)));
  lines.push("", HELP_RECEIPTS);
  return pack(lines);
}

export const HELP_RECEIPTS =
  "Use: <code>/recebimentos Nome do cliente período</code>. Períodos: <code>dezembro</code>, " +
  "<code>dez/2026</code>, <code>mês passado</code>, <code>semana</code>, <code>semana passada</code>, " +
  "<code>2026</code>, <code>01/12 a 15/12</code>. Sem período, vale o mês atual (ou o passado, se nada entrou ainda); sem cliente, vem o ranking.";
