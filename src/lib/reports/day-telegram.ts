// WalletQuantso — "/pagar <data>" e "/receber <data>" para o Telegram
// (lógica pura, sem I/O).
//
// Interpreta a data pedida em português (hoje, amanhã, 25, 25/09, sexta,
// 21/09 a 25/09…) e lista os títulos em aberto que vencem naquele dia (ou
// intervalo), organizados por centro de custo com subtotal, total geral e
// os atrasados anteriores à data.

import type { Account, Bill, Category, Contact, CostCenter, RideEntry } from "@/types";
import { remaining } from "@/lib/bills/status";
import { settleLink } from "@/lib/telegram/billcode";
import { escapeHtml } from "./payables-telegram";

const MAX_MESSAGE = 3800;
const brl = (n: number) =>
  n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const round = (n: number) => Math.round(n * 100) / 100;
const brDate = (iso: string) => iso.split("-").reverse().join("/");
const WEEKDAYS = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];

const normalize = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

function validIso(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1) return null;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (d > last) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Até quantos dias da virada do ano uma data sem ano pode trocar de ano. */
const TURN_WINDOW_DAYS = 90;

const dayNumber = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000;

/**
 * Ano de uma data escrita sem ano: o de hoje, menos perto da virada. Em
 * dezembro, 05/01 é o janeiro que vem; em janeiro, 31/12 é o que acabou de
 * passar. Longe da virada vale sempre o ano corrente.
 */
function withoutYear(m: number, d: number, todayIso: string): string | null {
  const y = Number(todayIso.slice(0, 4));
  const today = dayNumber(todayIso);
  for (const near of [validIso(y + 1, m, d), validIso(y - 1, m, d)]) {
    if (near && Math.abs(dayNumber(near) - today) <= TURN_WINDOW_DAYS) return near;
  }
  return validIso(y, m, d);
}

/** Uma data isolada: hoje, amanhã, ontem, dia, dd/mm, dd/mm/aaaa ou dia da semana. */
export function parseOneDate(text: string, todayIso: string): string | null {
  const t = normalize(text);
  const [ty, tm] = todayIso.split("-").map(Number);
  if (!t || t === "hoje") return todayIso;
  if (t === "amanha") return addDays(todayIso, 1);
  if (t === "ontem") return addDays(todayIso, -1);
  if (t === "depois de amanha") return addDays(todayIso, 2);

  const wd = WEEKDAYS.findIndex((w) => normalize(w).startsWith(t.replace(/-?feira$/, "").trim()) && t.length >= 3);
  if (wd >= 0) {
    const [y, m, d] = todayIso.split("-").map(Number);
    const base = new Date(Date.UTC(y, m - 1, d));
    const diff = (wd - base.getUTCDay() + 7) % 7;
    return addDays(todayIso, diff);
  }

  const full = /^(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2}|\d{4}))?$/.exec(t);
  if (full) {
    const d = Number(full[1]);
    const m = Number(full[2]);
    if (!full[3]) return withoutYear(m, d, todayIso);
    const y = Number(full[3]) + (full[3].length === 2 ? 2000 : 0);
    return validIso(y, m, d);
  }
  const dayOnly = /^(\d{1,2})$/.exec(t);
  if (dayOnly) return validIso(ty, tm, Number(dayOnly[1]));
  return null;
}

export interface DateRange {
  start: string;
  end: string;
}

const NO_YEAR = /^\d{1,2}[\/.-]\d{1,2}$/;

/**
 * Intervalo sem ano que cabe num ano só ("01/01 a 31/12") não pode ficar com
 * uma ponta em cada ano: vale o ano de hoje se o intervalo contém hoje; senão,
 * o ano vizinho, que é o da ponta perto da virada.
 */
function sameYear(start: string, end: string, todayIso: string): DateRange | null {
  if (start.slice(0, 4) === end.slice(0, 4) || start.slice(5) > end.slice(5)) return null;
  const year = todayIso.slice(0, 4);
  const inYear = (y: string) => ({ start: `${y}${start.slice(4)}`, end: `${y}${end.slice(4)}` });
  const current = inYear(year);
  if (current.start <= todayIso && todayIso <= current.end) return current;
  return inYear(start.slice(0, 4) === year ? end.slice(0, 4) : start.slice(0, 4));
}

/** Data ou intervalo ("21/09 a 25/09", "hoje até sexta", "21/09 - 25/09"). */
export function parseDateArg(text: string, todayIso: string): DateRange | null {
  const t = text.trim();
  const parts = t.split(/\s+(?:a|ate|até|-)\s+|\s*-\s*(?=\d{1,2}[\/.]\d)/i);
  if (parts.length === 2) {
    const start = parseOneDate(parts[0], todayIso);
    const end = parseOneDate(parts[1], todayIso);
    if (!start || !end) return null;
    if (parts.every((p) => NO_YEAR.test(p.trim()))) {
      const same = sameYear(start, end, todayIso);
      if (same) return same;
    }
    return start <= end ? { start, end } : { start: end, end: start };
  }
  const one = parseOneDate(t, todayIso);
  return one ? { start: one, end: one } : null;
}

export function describeRange(r: DateRange, todayIso: string): string {
  const label = (iso: string) => {
    const [y, m, d] = iso.split("-").map(Number);
    const wd = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
    const tag = iso === todayIso ? " (hoje)" : iso === addDays(todayIso, 1) ? " (amanhã)" : "";
    return `${wd}, ${brDate(iso)}${tag}`;
  };
  return r.start === r.end ? label(r.start) : `${brDate(r.start)} a ${brDate(r.end)}`;
}

export const HELP_DATES =
  "Datas aceitas: <code>hoje</code>, <code>amanhã</code>, <code>25</code>, <code>25/09</code>, <code>25/09/2026</code>, " +
  "<code>sexta</code>, ou um intervalo como <code>21/09 a 25/09</code>. " +
  "Sem o ano, perto da virada vale a data mais próxima.";

/** Centro de custo de um título: o dele, ou o herdado da categoria (ou da mãe). */
export function costCenterOfBill(b: Bill, byCat: Map<string, Category>): string | null {
  if (b.costCenterId) return b.costCenterId;
  const cat = b.categoryId ? byCat.get(b.categoryId) : undefined;
  if (!cat) return null;
  if (cat.costCenterId) return cat.costCenterId;
  const parent = cat.parentId ? byCat.get(cat.parentId) : undefined;
  return parent?.costCenterId ?? null;
}

/**
 * Títulos em aberto de um tipo (a pagar / a receber) vencendo no intervalo,
 * organizados por centro de custo: total geral no topo e, em cada centro,
 * o subtotal e os títulos (descrição, contato, conta e valor). `links`: cada
 * linha termina com o comando de baixa daquele título (só no chat privado).
 * `workedBelow`: vem depois a mensagem do dia trabalhado; o dia vazio avisa.
 */
export function buildDayBillsMessages(
  kind: "payable" | "receivable",
  bills: Bill[],
  accounts: Account[],
  contacts: Contact[],
  categories: Category[],
  costCenters: CostCenter[],
  range: DateRange,
  todayIso: string,
  opts: { links?: boolean; workedBelow?: boolean } = {},
): string[] {
  const accName = new Map(accounts.map((a) => [a.id!, a.name]));
  const contactName = new Map(contacts.map((c) => [c.id!, c.name]));
  const ccName = new Map(costCenters.map((c) => [c.id!, c.name]));
  const byCat = new Map(categories.map((c) => [c.id!, c]));
  const isPay = kind === "payable";
  const title = isPay ? "Contas a pagar" : "Contas a receber";
  const icon = isPay ? "📤" : "📥";

  const open = bills.filter((b) => b.kind === kind && remaining(b) > 0);
  const inRange = open
    .filter((b) => b.dueDate >= range.start && b.dueDate <= range.end)
    .sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.description.localeCompare(b.description, "pt-BR")));
  const overdue = round(open.filter((b) => b.dueDate < range.start).reduce((s, b) => s + remaining(b), 0));
  const total = round(inRange.reduce((s, b) => s + remaining(b), 0));

  const groups = new Map<string, { name: string; total: number; bills: Bill[] }>();
  for (const b of inRange) {
    const ccId = costCenterOfBill(b, byCat);
    const key = ccId ?? "";
    const name = ccId ? (ccName.get(ccId) ?? "Centro removido") : "Sem centro de custo";
    const g = groups.get(key) ?? { name, total: 0, bills: [] };
    g.total = round(g.total + remaining(b));
    g.bills.push(b);
    groups.set(key, g);
  }
  // Maior subtotal primeiro; "Sem centro de custo" por último.
  const ordered = [...groups.entries()]
    .sort(([ka, a], [kb, b]) => (ka === "" ? 1 : kb === "" ? -1 : b.total - a.total || a.name.localeCompare(b.name, "pt-BR")))
    .map(([, g]) => g);

  const multi = range.start !== range.end;
  const header =
    `<b>${icon} ${title} — ${describeRange(range, todayIso)}</b>\n` +
    `Total: <b>${brl(total)}</b> · ${inRange.length} título(s) · ${ordered.length} centro(s)` +
    (overdue > 0 ? `\n🔴 Atrasados antes desta data: ${brl(overdue)}` : "");

  const messages: string[] = [];
  let current = header;
  const push = (chunk: string) => {
    if (current.length + chunk.length + 2 > MAX_MESSAGE) {
      messages.push(current);
      current = "";
    }
    current += (current ? "\n\n" : "") + chunk;
  };

  if (inRange.length === 0) {
    const when = multi ? "neste período" : "neste dia";
    push(
      `Nenhum título ${isPay ? "a pagar" : "a receber"} ${when}` +
        (opts.workedBelow ? `, pelo vencimento. Veja abaixo o que foi trabalhado ${when}.` : ". 🎉"),
    );
  }
  for (const g of ordered) {
    const pct = total > 0 ? Math.round((g.total / total) * 100) : 0;
    let block = `<b>🏢 ${escapeHtml(g.name)} — ${brl(g.total)}</b> (${pct}%)`;
    for (const b of g.bills) {
      const who = b.contactId ? contactName.get(b.contactId) : "";
      const acc = b.accountId ? accName.get(b.accountId) : "";
      const extras = [who, acc].filter(Boolean).map((x) => escapeHtml(x!)).join(" · ");
      const day = multi ? `${brDate(b.dueDate).slice(0, 5)} · ` : "";
      const line =
        `• ${day}${escapeHtml(b.description)} — <b>${brl(remaining(b))}</b>${extras ? ` <i>(${extras})</i>` : ""}` +
        (opts.links && b.id ? ` · ${settleLink(b.id)}` : "");
      if (block.length + line.length + 1 > MAX_MESSAGE) {
        push(block);
        block = `<b>🏢 ${escapeHtml(g.name)}</b> (continuação)`;
      }
      block += `\n${line}`;
    }
    push(block);
  }
  if (current) messages.push(current);
  return messages;
}

/**
 * Títulos dos motoristas gerados com o trabalho do dia (ou intervalo) que
 * vencem em outra data. Vai em mensagem própria, fora do total do dia: os
 * botões de baixa do relatório valem só para o que vence no dia pedido.
 * Sem nada a mostrar, lista vazia.
 */
export function buildWorkedDayMessages(
  bills: Bill[],
  rides: RideEntry[],
  accounts: Account[],
  range: DateRange,
  opts: { links?: boolean } = {},
): string[] {
  const within = (iso: string) => iso >= range.start && iso <= range.end;
  const worked = new Set<string>();
  const otherDays = new Set<string>();
  for (const r of rides) {
    if (r.billId) (within(r.date) ? worked : otherDays).add(r.billId);
  }
  const list = bills
    .filter((b) => b.kind === "payable" && !!b.id && worked.has(b.id) && remaining(b) > 0 && !within(b.dueDate))
    .sort((a, b) => a.description.localeCompare(b.description, "pt-BR"));
  if (list.length === 0) return [];

  const accName = new Map(accounts.map((a) => [a.id!, a.name]));
  const total = round(list.reduce((s, b) => s + remaining(b), 0));
  const when =
    range.start === range.end
      ? `em ${brDate(range.start)}`
      : `de ${brDate(range.start)} a ${brDate(range.end)}`;
  const messages: string[] = [];
  let current =
    `<b>🚚 Trabalhado ${when}, com outro vencimento</b>\n` +
    `<b>${brl(total)}</b> · ${list.length} título(s) · fora do total do dia\n`;
  for (const b of list) {
    const acc = b.accountId ? accName.get(b.accountId) : "";
    const line =
      `• ${escapeHtml(b.description)} — <b>${brl(remaining(b))}</b> · vence ${brDate(b.dueDate)}` +
      (otherDays.has(b.id!) ? " · inclui outros dias" : "") +
      (acc ? ` <i>(${escapeHtml(acc)})</i>` : "") +
      (opts.links ? ` · ${settleLink(b.id!)}` : "");
    if (current.length + line.length + 1 > MAX_MESSAGE) {
      messages.push(current);
      current = `<b>🚚 Trabalhado ${when}</b> (continuação)`;
    }
    current += `\n${line}`;
  }
  messages.push(current);
  return messages;
}
