// WalletQuantso — o resumo com botões que o robô mostra (lógica pura).
//
// Cada rascunho vira uma mensagem em HTML do Telegram + um teclado de botões
// (inline keyboard). Os botões carregam "d:<rascunho>:<op>:<arg>" — no
// máximo 64 bytes, limite do Telegram — e o efeito de cada um está em
// draft.ts. Aqui só se decide o que aparece na tela.

import { brl } from "@/lib/br/money";
import { dateBr, timeBr } from "@/lib/br/date";
import { computeFee, feeAccountFor, linkedChargesFor } from "@/lib/fees/fee";
import { remaining } from "@/lib/bills/status";
import type { Account, Bill, BillKind, Category, Contact, CostCenter } from "@/types";
import {
  accountScope,
  planSelected,
  settlePlan,
  type DraftData,
  type EntryData,
  type PlanLine,
  type ReportDiff,
  type SettleData,
  type SettleItem,
} from "./draft";

export interface Button {
  text: string;
  /** callback_data (≤ 64 bytes). */
  data: string;
}

export interface Card {
  text: string;
  keyboard: Button[][];
}

export interface Lookups {
  today: string;
  accounts: Account[];
  categories: Category[];
  costCenters: CostCenter[];
  contacts: Contact[];
}

/** Escapa o que o modo HTML do Telegram interpretaria. */
export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const ddmmyyyy = (iso: string) => `${ddmm(iso)}/${iso.slice(0, 4)}`;

function addDaysIso(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

/** "hoje (15/12)", "ontem (14/12)", "12/12/2026". */
export function dateLabel(iso: string, today: string): string {
  if (iso === today) return `hoje (${ddmm(iso)})`;
  if (iso === addDaysIso(today, -1)) return `ontem (${ddmm(iso)})`;
  if (iso === addDaysIso(today, 1)) return `amanhã (${ddmm(iso)})`;
  return ddmmyyyy(iso);
}

// ── callback_data ──────────────────────────────────────────────────────────

/** Botão de um rascunho: "d:<id>:<op>[:<arg>]". */
export function cb(draftId: string, op: string, arg?: string): string {
  return `d:${draftId}:${op}${arg !== undefined ? `:${arg}` : ""}`;
}

export type Callback =
  | { kind: "draft"; draftId: string; op: string; arg: string }
  /**
   * Botão "dar baixa" de um relatório: os títulos que ESSE relatório mostrou
   * nesse botão, guardados em telegramReports/{reportId} (ver report-picks.ts).
   */
  | { kind: "report"; reportId: string; index: number }
  /** "/recebimentos" com mais de um cliente com aquele nome: o escolhido e o período. */
  | {
      kind: "receipts";
      /** Cliente da tela Clientes, contato ou categoria. */
      clientId: string;
      period: { start: string; end: string; kind: "day" | "week" | "month" | "year" | "range" };
    }
  /**
   * Botão de um relatório mandado antes dos botões fiéis: levava só o
   * vencimento (e o centro de custo, "" = sem centro). Não dá mais baixa —
   * o robô manda o relatório atualizado.
   */
  | {
      kind: "open";
      billKind: BillKind;
      range: { start: string; end: string } | "overdue";
      costCenterId?: string;
    };

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Id de documento do Firestore (sem "/", que mudaria o caminho lido). */
const DOC_ID_RE = /^[A-Za-z0-9]{1,40}$/;

/** Botão "dar baixa" de um relatório: "r:<relatório>:<nº do botão>". */
export function reportCallback(reportId: string, index: number): string {
  return `r:${reportId}:${index}`;
}

const PERIOD_KINDS = { d: "day", w: "week", m: "month", y: "year", r: "range" } as const;
type PeriodLetter = keyof typeof PERIOD_KINDS;

/** Cliente escolhido no "/recebimentos": "rc:<cliente>:<aaaammdd>:<aaaammdd>:<tipo>" (até 62 bytes). */
export function receiptsCallback(
  clientId: string,
  period: { start: string; end: string; kind: (typeof PERIOD_KINDS)[PeriodLetter] },
): string {
  const letter = (Object.keys(PERIOD_KINDS) as PeriodLetter[]).find((k) => PERIOD_KINDS[k] === period.kind)!;
  return `rc:${clientId}:${period.start.replace(/-/g, "")}:${period.end.replace(/-/g, "")}:${letter}`;
}

export function parseCallback(data: string): Callback | null {
  const parts = data.split(":");
  if (parts[0] === "rc" && parts.length === 5 && DOC_ID_RE.test(parts[1]) && parts[4] in PERIOD_KINDS) {
    const toIso = (s: string) => (/^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : "");
    const start = toIso(parts[2]);
    const end = toIso(parts[3]);
    if (ISO_RE.test(start) && ISO_RE.test(end) && start <= end) {
      return { kind: "receipts", clientId: parts[1], period: { start, end, kind: PERIOD_KINDS[parts[4] as PeriodLetter] } };
    }
    return null;
  }
  if (parts[0] === "d" && parts.length >= 3 && parts[1]) {
    return { kind: "draft", draftId: parts[1], op: parts[2], arg: parts.slice(3).join(":") };
  }
  if (parts[0] === "r" && parts.length === 3 && DOC_ID_RE.test(parts[1]) && /^\d{1,2}$/.test(parts[2])) {
    return { kind: "report", reportId: parts[1], index: Number(parts[2]) };
  }
  if (parts[0] === "n" && (parts[1] === "p" || parts[1] === "r")) {
    const billKind: BillKind = parts[1] === "p" ? "payable" : "receivable";
    if (parts[2] === "late") return { kind: "open", billKind, range: "overdue" };
    if (ISO_RE.test(parts[2] ?? "") && ISO_RE.test(parts[3] ?? "")) {
      const range = { start: parts[2], end: parts[3] };
      if (parts[4] === undefined) return { kind: "open", billKind, range };
      return { kind: "open", billKind, range, costCenterId: parts[4] === "-" ? "" : parts[4] };
    }
  }
  return null;
}

// ── Peças comuns ───────────────────────────────────────────────────────────

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name, "pt-BR");

function accountButtons(id: string, accounts: Account[]): Button[][] {
  const active = accounts.filter((a) => a.id && !a.archived).sort(byName);
  return chunk(
    active.map((a) => ({ text: cut(a.name, 28), data: cb(id, "a", a.id!) })),
    2,
  );
}

/** `due`: texto do botão "pagar no vencimento" (só na baixa; null = sem ele). */
function dateButtons(id: string, due: string | null): Button[][] {
  const rows: Button[][] = [
    [
      { text: "Hoje", data: cb(id, "dt", "t") },
      { text: "Ontem", data: cb(id, "dt", "y") },
      { text: "Anteontem", data: cb(id, "dt", "a") },
    ],
  ];
  if (due) rows.push([{ text: due, data: cb(id, "dt", "due") }]);
  rows.push([{ text: "✏️ Digitar outra data", data: cb(id, "dt", "ask") }]);
  rows.push([{ text: "⬅️ Voltar", data: cb(id, "v", "main") }]);
  return rows;
}

// ── Lançamento novo ────────────────────────────────────────────────────────

/** "Mãe › Filha" da categoria escolhida. */
function categoryLabel(categoryId: string | null, categories: Category[]): string | null {
  if (!categoryId) return null;
  const cat = categories.find((c) => c.id === categoryId);
  if (!cat) return null;
  const parent = cat.parentId ? categories.find((c) => c.id === cat.parentId) : null;
  return parent ? `${parent.name} › ${cat.name}` : cat.name;
}

/** Taxa da conta e gastos vinculados que este lançamento vai gerar. */
function feeLines(entry: EntryData, accounts: Account[]): string[] {
  if (!entry.accountId) return [];
  const lines: string[] = [];
  const target = feeAccountFor(entry.type, entry.accountId, null, accounts);
  if (target?.account.fee) {
    const fee = computeFee(entry.amount, target.account.fee);
    if (fee > 0) {
      const net = entry.type === "expense" ? entry.amount + fee : entry.amount - fee;
      lines.push(
        `💸 Taxa ${esc(target.account.name)}: ${brl(fee)} (${entry.type === "expense" ? "sai" : "entra"} ${brl(net)})`,
      );
    }
  }
  for (const c of linkedChargesFor(entry.type, entry.accountId, null, entry.amount, accounts)) {
    if (c.targetAccount) lines.push(`🔗 Gasto em ${esc(c.targetAccount.name)}: ${brl(c.amount)}`);
  }
  return lines;
}

const PAGE = 24;

/** Centros de custo que têm categoria deste tipo ("" = categorias sem centro). */
function categoryCenters(entry: EntryData, lk: Lookups): string[] {
  const set = new Set<string>();
  for (const c of lk.categories) {
    if (!c.parentId && c.kind === entry.type && c.id) set.add(c.costCenterId ?? "");
  }
  return [...set];
}

function categoryKeyboard(id: string, entry: EntryData, view: string, lk: Lookups): Button[][] {
  const back = (to: string): Button => ({ text: "⬅️ Voltar", data: cb(id, "v", to) });
  const none: Button = { text: "🚫 Sem categoria", data: cb(id, "c", "-") };

  if (view.startsWith("sub:")) {
    const parentId = view.slice(4);
    const parent = lk.categories.find((c) => c.id === parentId);
    const subs = lk.categories.filter((c) => c.parentId === parentId && c.id).sort(byName);
    return [
      [{ text: `✔️ Só ${cut(parent?.name ?? "a categoria", 30)}`, data: cb(id, "v", "main") }],
      ...chunk(subs.map((s) => ({ text: cut(s.name, 28), data: cb(id, "c", s.id!) })), 2),
      [back("cat")],
    ];
  }

  const centers = categoryCenters(entry, lk);
  // "cat" = raiz; "cat:<centro>[:<página>]" = categorias de um centro ("-" = sem centro).
  const [, centerArg, pageArg] = view.split(":");
  const onlyCenter = centers.length === 1 ? (centers[0] || "-") : null;
  const center = centerArg ?? onlyCenter;

  if (!center) {
    const names = new Map(lk.costCenters.map((c) => [c.id!, c.name]));
    const rows = centers
      .map((cc) => ({ cc, name: cc ? (names.get(cc) ?? "Centro removido") : "Sem centro de custo" }))
      .sort((a, b) => (a.cc === "" ? 1 : b.cc === "" ? -1 : a.name.localeCompare(b.name, "pt-BR")))
      .map(({ cc, name }) => [{ text: `🏢 ${cut(name, 34)}`, data: cb(id, "v", `cat:${cc || "-"}`) }]);
    return [...rows, [none], [back("main")]];
  }

  const ccId = center === "-" ? "" : center;
  const tops = lk.categories
    .filter((c) => !c.parentId && c.id && c.kind === entry.type && (c.costCenterId ?? "") === ccId)
    .sort(byName);
  const page = Math.max(0, Number(pageArg) || 0);
  const slice = tops.slice(page * PAGE, (page + 1) * PAGE);
  const nav: Button[] = [];
  if (page > 0) nav.push({ text: "◀️ Anteriores", data: cb(id, "v", `cat:${center}:${page - 1}`) });
  if ((page + 1) * PAGE < tops.length) nav.push({ text: "Mais ▶️", data: cb(id, "v", `cat:${center}:${page + 1}`) });
  return [
    ...chunk(slice.map((c) => ({ text: cut(c.name, 28), data: cb(id, "c", c.id!) })), 2),
    ...(nav.length ? [nav] : []),
    [none],
    [back(onlyCenter ? "main" : "cat")],
  ];
}

function entryCard(id: string, entry: EntryData, view: string, lk: Lookups, similar: Bill | null): Card {
  const isExpense = entry.type === "expense";
  const account = entry.accountId ? lk.accounts.find((a) => a.id === entry.accountId) : null;
  const category = categoryLabel(entry.categoryId, lk.categories);
  const center = entry.costCenterId ? lk.costCenters.find((c) => c.id === entry.costCenterId) : null;

  const lines = [
    `${isExpense ? "📤" : "📥"} <b>${isExpense ? "Despesa" : "Receita"}</b> · <b>${brl(entry.amount)}</b>`,
    entry.description ? esc(entry.description) : "<i>(sem descrição)</i>",
    account ? `🏦 ${esc(account.name)}` : "🏦 <i>Escolha a conta abaixo</i>",
    category ? `🗂 ${esc(category)}` : "🗂 <i>Sem categoria</i>",
    ...(center ? [`🏢 ${esc(center.name)}`] : []),
    `📅 ${dateLabel(entry.date, lk.today)}`,
    ...feeLines(entry, lk.accounts),
  ];
  if (entry.learned) lines.push("<i>Conta/categoria do último lançamento com essa descrição.</i>");
  if (similar) {
    lines.push(
      "",
      `⚠️ Existe um título em aberto parecido: <b>${esc(cut(similar.description, 60))}</b> — ${brl(remaining(similar))}, ` +
        `vence ${ddmm(similar.dueDate)}. Se este valor é o pagamento dele, toque em <b>É a baixa do título</b> ` +
        "(senão o gasto entra duas vezes).",
    );
  }

  // Sem conta não dá para lançar: a primeira tela já é a escolha da conta.
  const screen = view === "main" && !entry.accountId ? "acc" : view;
  let keyboard: Button[][];
  if (screen === "acc") {
    keyboard = [
      ...accountButtons(id, lk.accounts),
      [entry.accountId ? { text: "⬅️ Voltar", data: cb(id, "v", "main") } : { text: "❌ Cancelar", data: cb(id, "x") }],
    ];
  } else if (screen === "date") {
    keyboard = dateButtons(id, null);
  } else if (screen === "cat" || screen.startsWith("cat:") || screen.startsWith("sub:")) {
    keyboard = categoryKeyboard(id, entry, screen, lk);
  } else {
    keyboard = [
      [{ text: "✅ Confirmar", data: cb(id, "ok") }],
      ...(similar ? [[{ text: "🧾 É a baixa do título", data: cb(id, "bl") }]] : []),
      [
        { text: "🏦 Conta", data: cb(id, "v", "acc") },
        { text: "🗂 Categoria", data: cb(id, "v", "cat") },
      ],
      [
        { text: "📅 Data", data: cb(id, "v", "date") },
        { text: "💲 Valor", data: cb(id, "am") },
      ],
      [
        { text: "✏️ Descrição", data: cb(id, "ds") },
        { text: isExpense ? "↔️ É receita" : "↔️ É despesa", data: cb(id, "ty") },
      ],
      [{ text: "❌ Cancelar", data: cb(id, "x") }],
    ];
  }
  return { text: lines.join("\n"), keyboard };
}

// ── Baixa de títulos ───────────────────────────────────────────────────────

const settleTitle = (kind: BillKind, many: boolean) =>
  kind === "payable"
    ? `📤 <b>Dar baixa — ${many ? "contas a pagar" : "conta a pagar"}</b>`
    : `📥 <b>Dar baixa — ${many ? "contas a receber" : "conta a receber"}</b>`;

/** Folga sob o limite de 4096 caracteres por mensagem do Telegram. */
const MAX_TEXT = 3800;

/** Marca de um título que veio de um relatório, mas não como ele mostrou. */
const TAG_ICON: Record<NonNullable<SettleItem["tag"]>, string> = { new: "🆕 ", changed: "✏️ " };

/**
 * Aviso no topo do resumo aberto por um botão de relatório, quando algo
 * mudou entre o relatório e o toque. Sem mudança, nada: o resumo bate com o
 * texto do botão.
 */
function reportLines(r: ReportDiff, today: string): string[] {
  if (r.added + r.changed + r.gone === 0) return [];
  const at = new Date(r.at);
  const day = dateBr(at);
  const when = day === today ? `das ${timeBr(at)}` : `de ${ddmm(day)} às ${timeBr(at)}`;
  const out = [`⚠️ <b>Mudou desde o relatório ${when}</b> (${r.count} título(s) · ${brl(r.total)}):`];
  if (r.added > 0) {
    out.push(`🆕 ${r.added === 1 ? "1 entrou depois" : `${r.added} entraram depois`} · ${brl(r.addedTotal)}`);
  }
  if (r.changed > 0) out.push(`✏️ ${r.changed === 1 ? "1 mudou" : `${r.changed} mudaram`} de valor, vencimento ou centro`);
  if (r.gone > 0) {
    out.push(
      r.gone === 1
        ? "✔️ 1 já foi quitado ou excluído: ficou de fora"
        : `✔️ ${r.gone} já foram quitados ou excluídos: ficaram de fora`,
    );
  }
  if (r.added + r.changed > 0) out.push("<i>Novos e alterados vêm desmarcados: confira e toque para incluir.</i>");
  return out;
}

/**
 * Uma linha do resumo. `plain`: um título só, sem caixinha. `compact`: lista
 * longa — nome mais curto, sem o contato, e a conta só quando falta (para a
 * mensagem caber no Telegram).
 */
function planLineText(
  l: PlanLine,
  lk: Lookups,
  contactName: Map<string, string>,
  plain: boolean,
  compact: boolean,
  tag?: SettleItem["tag"],
): string {
  if (!l.bill) return "🚫 <i>título excluído</i>";
  const who = !compact && l.bill.contactId ? contactName.get(l.bill.contactId) : null;
  const name =
    esc(cut(l.bill.description, compact ? 28 : 60)) +
    (who && !l.bill.description.includes(who) ? ` <i>(${esc(cut(who, 24))})</i>` : "");
  if (l.state === "paid") return `✔️ <s>${name}</s> — já quitado`;
  const late = l.bill.dueDate < lk.today;
  const account = l.accountId ? lk.accounts.find((a) => a.id === l.accountId)?.name : null;
  const mark = plain ? "•" : l.on ? "✅" : "⬜";
  const where = account ? (compact ? "" : ` · ${esc(cut(account, 20))}`) : " · ⚠️ sem conta";
  const icon = tag ? TAG_ICON[tag] : "";
  return `${mark} ${icon}${name} — <b>${brl(l.open)}</b> · ${late ? "🔴 " : ""}vence ${ddmm(l.bill.dueDate)}${where}`;
}

/**
 * Quantas palavras do começo todos os nomes repetem ("Motorista …"). Saem
 * dos botões, que são estreitos: sobra o que diferencia um título do outro.
 */
function commonLead(names: string[]): number {
  const split = names.filter(Boolean).map((n) => n.split(/\s+/));
  if (split.length < 2) return 0;
  let k = 0;
  while (split.every((w) => w.length > k + 1 && w[k] === split[0][k])) k++;
  return k;
}

function settleCard(id: string, data: SettleData, view: string, lk: Lookups, bills: Map<string, Bill>): Card {
  const plan = settlePlan(data, bills, lk.today);
  const selected = planSelected(plan);
  const total = selected.reduce((s, l) => s + l.pay, 0);
  const single = data.items.length === 1;
  // Um título só vem marcado e dispensa caixinha — a não ser que tenha vindo
  // de um relatório e mudado desde então: aí vem desmarcado e precisa do botão.
  const toggles = !single || !!data.items[0]?.tag;
  const tagOf = new Map(data.items.map((it) => [it.id, it.tag]));
  const contactName = new Map(lk.contacts.map((c) => [c.id!, c.name]));
  const payWord = data.billKind === "payable" ? "Pagamento" : "Recebimento";

  const lines: string[] = [settleTitle(data.billKind, !single)];
  if (!single || data.group) lines.push(`<i>${esc(data.title)}</i>`);
  if (data.fuzzy) lines.push("<i>Não achei esse nome exato; estes são os mais parecidos.</i>");
  if (data.note) lines.push(`⚠️ <i>${esc(data.note)}</i>`);
  if (data.report) lines.push(...reportLines(data.report, lk.today));
  if (toggles) {
    lines.push(`${selected.length} de ${plan.length} marcado(s) · <b>${brl(total)}</b>`);
    if (data.found && data.found > plan.length) {
      lines.push(`<i>Mostrando ${plan.length} de ${data.found}: use um período menor ou o nome do título.</i>`);
    }
  }
  lines.push("");
  const line = (l: PlanLine, compact: boolean) => planLineText(l, lk, contactName, !toggles, compact, tagOf.get(l.id));
  const detailed = plan.map((l) => line(l, false));
  // Folga para o rodapé (data, conta, avisos), depois do que já foi escrito.
  const used = lines.reduce((n, t) => n + t.length + 1, 0);
  const fits = used + detailed.reduce((n, t) => n + t.length + 1, 0) < MAX_TEXT - 450;
  lines.push(...(fits ? detailed : plan.map((l) => line(l, true))));
  lines.push("");

  // Valor digitado só vale com um título marcado.
  const custom = selected.length === 1 && data.amount != null ? selected[0] : null;
  if (custom) {
    const rest = Math.max(0, Math.round((custom.open - custom.pay) * 100) / 100);
    if (custom.pay + 0.005 >= custom.open) {
      lines.push(
        `💲 Baixa: <b>${brl(custom.pay)}</b>` +
          (custom.pay > custom.open + 0.005 ? ` (em aberto era ${brl(custom.open)}; o título fecha por este valor)` : ""),
      );
    } else if (custom.settle) {
      lines.push(`💲 Baixa: <b>${brl(custom.pay)}</b> — <b>quita</b> o título por este valor (os ${brl(rest)} restantes são baixados)`);
    } else {
      lines.push(`💲 Baixa parcial: <b>${brl(custom.pay)}</b> — ficam ${brl(rest)} em aberto`);
    }
  }
  // Um título só, já vencido: "no vencimento" é a data dele (conta antiga
  // que foi paga em dia e só não tinha sido registrada).
  const only = single ? plan[0]?.bill : undefined;
  const lateOne = only && only.dueDate < lk.today ? only : undefined;
  lines.push(
    `📅 ${payWord}: ${
      data.payDate !== "due"
        ? dateLabel(data.payDate, lk.today)
        : single
          ? lateOne
            ? `${dateLabel(lateOne.dueDate, lk.today)} (no vencimento)`
            : dateLabel(lk.today, lk.today)
          : "cada vencido no dia do vencimento; os demais, hoje"
    }`,
  );
  const override = data.accountId ? lk.accounts.find((a) => a.id === data.accountId) : null;
  const scope = accountScope(data, bills);
  // Títulos marcados com e sem conta ao mesmo tempo: aí importa para quem vale.
  const mixed =
    selected.some((l) => !l.bill?.accountId) && selected.some((l) => !!l.bill?.accountId);
  if (override && !single) {
    lines.push(
      `🏦 Conta: ${esc(override.name)} ${scope === "all" ? "(para todos)" : "(só para os títulos sem conta)"}`,
    );
  } else if (override) lines.push(`🏦 Conta: ${esc(override.name)}`);
  else if (!single) lines.push("🏦 Conta: a de cada título");
  if (selected.some((l) => l.state === "noaccount")) {
    lines.push("⚠️ Há título marcado <b>sem conta</b>: toque em <b>Conta</b> para escolher.");
  }

  let keyboard: Button[][];
  if (view === "acc") {
    keyboard = [
      ...(plan.some((l) => l.bill?.accountId) ? [[{ text: "↩️ A conta de cada título", data: cb(id, "a", "-") }]] : []),
      ...accountButtons(id, lk.accounts),
      [{ text: "⬅️ Voltar", data: cb(id, "v", "main") }],
    ];
  } else if (view === "date") {
    keyboard = dateButtons(
      id,
      !single ? "📆 Cada um no seu vencimento" : lateOne ? `📆 No vencimento (${ddmm(lateOne.dueDate)})` : null,
    );
  } else {
    keyboard = [];
    if (selected.length > 0) {
      keyboard.push([
        {
          text: single ? `✅ Confirmar baixa · ${brl(total)}` : `✅ Confirmar ${selected.length} · ${brl(total)}`,
          data: cb(id, "ok"),
        },
      ]);
    }
    if (toggles) {
      const lead = commonLead(plan.map((l) => l.bill?.description ?? ""));
      plan.forEach((l, i) => {
        if (!l.bill || l.state === "paid") return;
        const name = l.bill.description.split(/\s+/).slice(lead).join(" ");
        const tag = tagOf.get(l.id);
        keyboard.push([
          {
            text: `${l.on ? "✅" : "⬜"} ${tag ? TAG_ICON[tag] : ""}${cut(name, tag ? 28 : 30)} · ${brl(l.open)}`,
            data: cb(id, "g", String(i)),
          },
        ]);
      });
      if (plan.length > 2) {
        keyboard.push([
          { text: "Marcar todos", data: cb(id, "ga") },
          { text: "Desmarcar todos", data: cb(id, "gn") },
        ]);
      }
    }
    const tools: Button[] = [
      { text: "📅 Data", data: cb(id, "v", "date") },
      { text: "🏦 Conta", data: cb(id, "v", "acc") },
    ];
    if (selected.length === 1) tools.push({ text: "💲 Valor", data: cb(id, "am") });
    keyboard.push(tools);
    if (custom && custom.pay + 0.005 < custom.open) {
      keyboard.push([
        custom.settle
          ? { text: "↔️ Manter o resto em aberto", data: cb(id, "st", "p") }
          : { text: `↔️ Quitar por ${brl(custom.pay)}`, data: cb(id, "st", "s") },
      ]);
    }
    if (custom) keyboard.push([{ text: "↩️ Voltar ao valor em aberto", data: cb(id, "am0") }]);
    if (override && mixed) {
      keyboard.push([
        scope === "all"
          ? { text: `↔️ ${cut(override.name, 18)} só nos sem conta`, data: cb(id, "sc", "m") }
          : { text: `↔️ Usar ${cut(override.name, 18)} em todos`, data: cb(id, "sc", "a") },
      ]);
    }
    keyboard.push([{ text: "❌ Cancelar", data: cb(id, "x") }]);
  }
  return { text: lines.join("\n"), keyboard };
}

/** Resumo de um rascunho em aberto. `bills`: os títulos envolvidos, recém-lidos. */
export function renderDraft(
  id: string,
  data: DraftData,
  view: string,
  lk: Lookups,
  bills: Map<string, Bill>,
): Card {
  if (data.kind === "settle") return settleCard(id, data, view, lk, bills);
  const similar = data.similarBillId ? (bills.get(data.similarBillId) ?? null) : null;
  return entryCard(id, data, view, lk, similar && remaining(similar) > 0 ? similar : null);
}

// ── Depois de confirmar ────────────────────────────────────────────────────

export interface EntryDone {
  type: "expense" | "income";
  amount: number;
  description: string;
  date: string;
  accountName: string;
  categoryLabel: string | null;
  fee: number;
  linked: Array<{ accountName: string; amount: number }>;
}

export function entryDoneCard(id: string, r: EntryDone, today: string): Card {
  const lines = [
    `✅ <b>${r.type === "expense" ? "Despesa lançada" : "Receita lançada"}</b> · <b>${brl(r.amount)}</b>`,
    r.description ? esc(r.description) : "<i>(sem descrição)</i>",
    `🏦 ${esc(r.accountName)}${r.categoryLabel ? ` · 🗂 ${esc(r.categoryLabel)}` : ""}`,
    `📅 ${dateLabel(r.date, today)}`,
  ];
  if (r.fee > 0) lines.push(`💸 Taxa da conta: ${brl(r.fee)}`);
  for (const l of r.linked) lines.push(`🔗 Gasto em ${esc(l.accountName)}: ${brl(l.amount)}`);
  if (!r.categoryLabel) lines.push("<i>Sem categoria — dá para classificar depois em Lançamentos.</i>");
  return { text: lines.join("\n"), keyboard: [[{ text: "↩️ Desfazer", data: cb(id, "un") }]] };
}

export interface SettleDoneLine {
  description: string;
  amount: number;
  date: string;
  accountName: string;
  /** Ficou em aberto depois desta baixa (parcial). */
  left: number;
  fee: number;
}

export interface SettleDone {
  billKind: BillKind;
  done: SettleDoneLine[];
  /** Títulos pulados e o motivo ("já estava quitado", "sem conta"…). */
  skipped: Array<{ description: string; reason: string }>;
}

export function settleDoneCard(id: string, r: SettleDone, today: string): Card {
  const total = r.done.reduce((s, l) => s + l.amount, 0);
  const what = r.billKind === "payable" ? "paga(s)" : "recebida(s)";
  const lines: string[] = [];
  if (r.done.length === 0) {
    lines.push("⚠️ <b>Nenhuma baixa feita.</b>");
  } else if (r.done.length === 1) {
    lines.push(`✅ <b>Baixa feita</b> · <b>${brl(total)}</b>`);
  } else {
    lines.push(`✅ <b>Baixa feita</b> — ${r.done.length} conta(s) ${what} · <b>${brl(total)}</b>`);
  }
  for (const l of r.done) {
    lines.push(
      `• ${esc(cut(l.description, 46))} — ${brl(l.amount)} · ${esc(cut(l.accountName, 20))} · ${dateLabel(l.date, today)}` +
        (l.left > 0 ? ` · <i>ficam ${brl(l.left)} em aberto</i>` : "") +
        (l.fee > 0 ? ` · taxa ${brl(l.fee)}` : ""),
    );
  }
  for (const s of r.skipped) lines.push(`⏭ ${esc(cut(s.description, 46))} — <i>${esc(s.reason)}</i>`);
  return {
    text: lines.join("\n"),
    keyboard: r.done.length > 0 ? [[{ text: "↩️ Desfazer", data: cb(id, "un") }]] : [],
  };
}

/** Texto final de um rascunho cancelado, desfeito ou vencido (sem botões). */
export function closedCard(text: string): Card {
  return { text, keyboard: [] };
}
