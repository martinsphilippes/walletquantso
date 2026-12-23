// WalletQuantso — botões "dar baixa" dos relatórios, fiéis ao relatório (lógica pura).
//
// O botão "✅ Padaria Central (9) · R$ 7.947,00" promete dar baixa NAQUELES 9
// títulos. Antes, ele levava só a regra (centro + vencimento) e o toque relia
// o banco: um título gerado depois do relatório entrava na baixa junto, sem
// ninguém perceber — o texto do botão era de um momento e a baixa, de outro.
//
// Agora, ao mandar o relatório, o servidor guarda a lista exata de cada botão
// (telegramReports/{id}), e o botão leva só "r:<relatório>:<nº>". No toque, o
// resumo vem marcado só com os títulos que o relatório mostrou e que continuam
// iguais. O que mudou desde então aparece avisado no topo e DESMARCADO —
// incluir é um toque consciente:
//   🆕 entrou depois (mesmo centro e mesmo vencimento do botão);
//   ✏️ mudou de valor, de vencimento ou de centro;
//   ✔️ foi quitado ou excluído — fica de fora.

import { brl } from "@/lib/br/money";
import { remaining } from "@/lib/bills/status";
import { costCenterOfBill, describeRange, type DateRange } from "@/lib/reports/day-telegram";
import type { Bill, BillKind, Category, CostCenter } from "@/types";
import { cut, reportCallback, type Button } from "./cards";
import { MAX_ITEMS, type ReportDiff, type SettleData, type SettleItem } from "./draft";

/** Um título como o relatório o mostrou. */
export interface PickItem {
  id: string;
  /** Em aberto na hora do relatório. */
  open: number;
  /** Vencimento na hora do relatório (ISO). */
  due: string;
}

/** Um botão "dar baixa" de um relatório e os títulos que ele mostrou. */
export interface ReportPick {
  /** Texto do botão. */
  text: string;
  billKind: BillKind;
  /**
   * Vencimentos do botão em datas absolutas, de `start` ("" = sem limite:
   * os atrasados) até `end`. Ficam fixos: o botão de ontem não muda de
   * sentido hoje.
   */
  start: string;
  end: string;
  /** null = todos os centros; "" = só os sem centro de custo; senão, o id do centro. */
  center: string | null;
  items: PickItem[];
}

/** telegramReports/{id}: os botões de baixa de um relatório enviado. */
export interface ReportDoc {
  ownerId: string;
  /** Chat que recebeu o relatório (só ele pode usar os botões). */
  chatId: string;
  createdAt: number;
  picks: ReportPick[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const sum = (list: Bill[]) => round2(list.reduce((s, b) => s + remaining(b), 0));
const byDue = (a: Bill, b: Bill) =>
  a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.description.localeCompare(b.description, "pt-BR");

function addDaysIso(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}
const brDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

function pick(text: string, billKind: BillKind, range: DateRange, center: string | null, bills: Bill[]): ReportPick {
  return {
    text,
    billKind,
    start: range.start,
    end: range.end,
    center,
    items: [...bills].sort(byDue).map((b) => ({ id: b.id!, open: round2(remaining(b)), due: b.dueDate })),
  };
}

/**
 * Botões no fim do relatório diário de contas a pagar: dar baixa nos que
 * vencem hoje e nos atrasados. Sem títulos nessas situações, sem botões.
 */
export function payablesReportPicks(bills: Bill[], today: string): ReportPick[] {
  const open = bills.filter((b) => b.kind === "payable" && !!b.id && remaining(b) > 0);
  const dueToday = open.filter((b) => b.dueDate === today);
  const late = open.filter((b) => b.dueDate < today);
  const picks: ReportPick[] = [];
  if (dueToday.length > 0) {
    picks.push(
      pick(`✅ Dar baixa: vencem hoje (${dueToday.length}) · ${brl(sum(dueToday))}`, "payable", { start: today, end: today }, null, dueToday),
    );
  }
  if (late.length > 0) {
    picks.push(
      pick(`🔴 Dar baixa: atrasados (${late.length}) · ${brl(sum(late))}`, "payable", { start: "", end: addDaysIso(today, -1) }, null, late),
    );
  }
  return picks;
}

/** Grupos do relatório com botão próprio (os demais ficam no "todos"). */
const MAX_GROUP_BUTTONS = 8;

/**
 * Botões no fim de "/pagar <data>" e "/receber <data>". Com títulos de mais
 * de um centro de custo, um botão por centro — os mesmos grupos e a mesma
 * ordem do relatório — e um para todos: dar baixa num grupo é um toque.
 */
export function dayReportPicks(
  billKind: BillKind,
  bills: Bill[],
  range: DateRange,
  groups?: { categories: Category[]; costCenters: CostCenter[] },
): ReportPick[] {
  const open = bills.filter(
    (b) => b.kind === billKind && !!b.id && remaining(b) > 0 && b.dueDate >= range.start && b.dueDate <= range.end,
  );
  if (open.length === 0) return [];
  if (!groups) return [pick(`✅ Dar baixa nestes ${open.length} título(s)`, billKind, range, null, open)];

  const byCat = new Map(groups.categories.filter((c) => c.id).map((c) => [c.id!, c]));
  const names = new Map(groups.costCenters.map((c) => [c.id!, c.name]));
  const byCenter = new Map<string, Bill[]>();
  for (const b of open) {
    const key = costCenterOfBill(b, byCat) ?? "";
    byCenter.set(key, [...(byCenter.get(key) ?? []), b]);
  }
  if (byCenter.size <= 1) {
    return [pick(`✅ Dar baixa nestes ${open.length} título(s) · ${brl(sum(open))}`, billKind, range, null, open)];
  }
  // Maior subtotal primeiro; "Sem centro de custo" por último (como no relatório).
  const ordered = [...byCenter.entries()]
    .map(([key, list]) => ({
      key,
      list,
      total: sum(list),
      name: key ? (names.get(key) ?? "Centro removido") : "Sem centro de custo",
    }))
    .sort((a, b) =>
      a.key === "" ? 1 : b.key === "" ? -1 : b.total - a.total || a.name.localeCompare(b.name, "pt-BR"),
    );
  return [
    ...ordered
      .slice(0, MAX_GROUP_BUTTONS)
      .map((g) => pick(`✅ ${cut(g.name, 26)} (${g.list.length}) · ${brl(g.total)}`, billKind, range, g.key, g.list)),
    pick(`✅ Todos (${open.length}) · ${brl(sum(open))}`, billKind, range, null, open),
  ];
}

/** Os botões do relatório guardado em telegramReports/{reportId}, um por linha. */
export function pickButtons(reportId: string, picks: ReportPick[]): Button[][] {
  return picks.map((p, i) => [{ text: p.text, data: reportCallback(reportId, i) }]);
}

export type PickResolution = { kind: "settle"; data: SettleData } | { kind: "empty" };

/**
 * O resumo da baixa de um botão de relatório, com os títulos de AGORA
 * (`data.bills` recém-lidos) comparados ao que o relatório mostrou. `at`:
 * quando o relatório foi mandado.
 */
export function settleFromPick(
  p: ReportPick,
  data: { bills: Bill[]; categories: Category[]; costCenters: CostCenter[] },
  today: string,
  at: number,
): PickResolution {
  const byCat = new Map(data.categories.filter((c) => c.id).map((c) => [c.id!, c]));
  const inCenter = (b: Bill) => p.center === null || (costCenterOfBill(b, byCat) ?? "") === p.center;
  const inRange = (b: Bill) => (p.start === "" || b.dueDate >= p.start) && b.dueDate <= p.end;
  const open = new Map(
    data.bills.filter((b) => !!b.id && b.kind === p.billKind && remaining(b) > 0).map((b) => [b.id!, b]),
  );
  const listed = new Set(p.items.map((it) => it.id));

  const same: Bill[] = [];
  const changed: Bill[] = [];
  let gone = 0;
  for (const it of p.items) {
    const b = open.get(it.id);
    if (!b) {
      gone++;
      continue;
    }
    const moved = Math.abs(remaining(b) - it.open) > 0.005 || b.dueDate !== it.due || !inCenter(b);
    (moved ? changed : same).push(b);
  }
  const added = [...open.values()].filter((b) => !listed.has(b.id!) && inRange(b) && inCenter(b));

  // O que o relatório mostrou e segue igual vem primeiro (e marcado).
  const all: Array<{ bill: Bill; item: SettleItem }> = [
    ...same.sort(byDue).map((b) => ({ bill: b, item: { id: b.id!, on: true } })),
    ...changed.sort(byDue).map((b) => ({ bill: b, item: { id: b.id!, on: false, tag: "changed" as const } })),
    ...added.sort(byDue).map((b) => ({ bill: b, item: { id: b.id!, on: false, tag: "new" as const } })),
  ];
  if (all.length === 0) return { kind: "empty" };
  const shown = all.slice(0, MAX_ITEMS);

  const centerName =
    p.center === null
      ? ""
      : p.center === ""
        ? "Sem centro de custo"
        : (data.costCenters.find((c) => c.id === p.center)?.name ?? "Centro removido");
  const when =
    p.start === ""
      ? p.end === addDaysIso(today, -1)
        ? "atrasados"
        : `vencidos até ${brDate(p.end)}`
      : `vencem ${describeRange({ start: p.start, end: p.end }, today)}`;
  const report: ReportDiff = {
    at,
    count: p.items.length,
    total: round2(p.items.reduce((s, it) => s + it.open, 0)),
    added: added.length,
    addedTotal: sum(added),
    changed: changed.length,
    gone,
  };
  return {
    kind: "settle",
    data: {
      kind: "settle",
      billKind: p.billKind,
      title: centerName ? `${centerName} · ${when}` : when,
      items: shown.map((x) => x.item),
      payDate: today,
      accountId: null,
      amount: null,
      mode: "auto",
      ...(all.length > shown.length ? { found: all.length } : {}),
      group: true,
      report,
    },
  };
}
