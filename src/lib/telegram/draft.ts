// WalletQuantso — rascunho de uma ação pedida pelo Telegram (lógica pura).
//
// Nada é gravado direto: cada pedido vira um RASCUNHO que o robô mostra como
// um resumo com botões. O dono confere, ajusta (conta, data, categoria, quais
// títulos) e só então confirma. Aqui ficam o formato do rascunho, o efeito de
// cada botão sobre ele e o plano da baixa (o que exatamente será gravado em
// cada título) — sem I/O, para dar para testar tudo.

import { effectiveCostCenterId } from "@/lib/categories/tree";
import { remaining } from "@/lib/bills/status";
import { parseBrCurrency } from "@/lib/br/parse";
import { parseOneDate } from "@/lib/reports/day-telegram";
import type { Bill, BillKind, Category } from "@/types";

/**
 * Máximo de títulos num rascunho: cada um é uma linha do resumo e um botão,
 * e o Telegram limita a mensagem a 4096 caracteres e o teclado a 100 botões.
 */
export const MAX_ITEMS = 30;

export interface SettleItem {
  /** Id do título. */
  id: string;
  /** Marcado para dar baixa. */
  on: boolean;
  /**
   * Veio de um botão de relatório, mas não como o relatório mostrou:
   * "new" = entrou depois do relatório; "changed" = mudou de valor,
   * vencimento ou centro. Vem desmarcado — incluir é um toque consciente.
   */
  tag?: "new" | "changed";
}

/**
 * Botão de relatório: o que ele mostrava e o que mudou até o toque (para o
 * aviso no topo do resumo).
 */
export interface ReportDiff {
  /** Quando o relatório foi mandado (ms). */
  at: number;
  /** Títulos e total do botão, como o relatório mostrou. */
  count: number;
  total: number;
  /** Entraram depois (mesmo centro e vencimento do botão). */
  added: number;
  addedTotal: number;
  /** Mudaram de valor, vencimento ou centro. */
  changed: number;
  /** Quitados ou excluídos desde o relatório (ficam de fora). */
  gone: number;
}

/** Baixa de um ou mais títulos (a pagar ou a receber). */
export interface SettleData {
  kind: "settle";
  billKind: BillKind;
  /** Como o pedido chegou: "Rita Chaves · vencem terça, 15/12/2026 (hoje)", "fulano"… */
  title: string;
  items: SettleItem[];
  /** Data do pagamento (ISO) ou "due": cada vencido na data do vencimento. */
  payDate: string;
  /** Conta escolhida no resumo; null = a conta de cada título. */
  accountId: string | null;
  /**
   * A quem a conta escolhida se aplica: só aos títulos SEM conta (os outros
   * mantêm a deles) ou a todos. Sem escolha: "missing" quando há título
   * marcado sem conta, senão "all" — ver `accountScope`.
   */
  accountScope?: "missing" | "all";
  /** Valor digitado — só vale com exatamente um título marcado. */
  amount: number | null;
  /** auto: quita se o valor cobre o em aberto; senão, parcial. */
  mode: "auto" | "settle" | "partial";
  /** Achados antes do corte em MAX_ITEMS (quando maior, avisa). */
  found?: number;
  /** A busca só achou por aproximação (nome digitado com erro). */
  fuzzy?: boolean;
  /** Aviso para conferir (ex.: valor digitado que não bate com nada). */
  note?: string;
  /**
   * Pedido de um grupo (centro de custo, vencimento): o cabeçalho — qual
   * grupo, de que dia — aparece mesmo quando só um título foi achado.
   */
  group?: boolean;
  /** Veio de um botão de relatório: o que ele mostrava e o que mudou desde então. */
  report?: ReportDiff;
}

/** Despesa ou receita nova. */
export interface EntryData {
  kind: "entry";
  type: "expense" | "income";
  amount: number;
  description: string;
  date: string;
  accountId: string | null;
  categoryId: string | null;
  costCenterId: string | null;
  /** Título em aberto com o mesmo nome (pode ser a baixa dele, não um gasto novo). */
  similarBillId: string | null;
  /** Conta/categoria vieram de um lançamento anterior com a mesma descrição. */
  learned: boolean;
}

export type DraftData = SettleData | EntryData;

/** O que o robô está esperando o dono digitar. */
export type AskField = "date" | "amount" | "description";

export interface OpResult {
  data: DraftData;
  view: string;
  ask?: AskField;
  /** Aviso curto mostrado no topo do Telegram ao tocar no botão. */
  alert?: string;
  action?: "commit" | "cancel" | "undo";
}

function addDaysIso(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Efeito de um botão sobre o rascunho. `op` e `arg` vêm do callback_data
 * ("d:<rascunho>:<op>:<arg>"); a tela (`view`) diz qual teclado mostrar.
 */
export function applyOp(
  data: DraftData,
  view: string,
  op: string,
  arg: string,
  ctx: { today: string; categories: Category[] },
): OpResult {
  const same = (extra?: Partial<OpResult>): OpResult => ({ data, view, ...extra });
  const main = (next: DraftData, extra?: Partial<OpResult>): OpResult => ({ data: next, view: "main", ...extra });

  switch (op) {
    case "ok":
      return same({ action: "commit" });
    case "x":
      return same({ action: "cancel" });
    case "un":
      return same({ action: "undo" });
    case "v":
      return { data, view: arg || "main" };

    // ── Conta ("-" = a de cada título, só na baixa) ─────────────────────────
    case "a":
      if (data.kind === "settle" && arg === "-") {
        const { accountScope: _scope, ...rest } = data;
        void _scope;
        return main({ ...rest, accountId: null });
      }
      return main({ ...data, accountId: arg === "-" ? null : arg });

    // ── Data ────────────────────────────────────────────────────────────────
    case "dt": {
      if (arg === "ask") return same({ ask: "date" });
      const iso =
        arg === "t" ? ctx.today : arg === "y" ? addDaysIso(ctx.today, -1) : arg === "a" ? addDaysIso(ctx.today, -2) : null;
      if (data.kind === "settle") {
        if (arg === "due") return main({ ...data, payDate: "due" });
        return iso ? main({ ...data, payDate: iso }) : same();
      }
      return iso ? main({ ...data, date: iso }) : same();
    }
  }

  if (data.kind === "settle") {
    switch (op) {
      case "g": {
        const i = Number(arg);
        if (!Number.isInteger(i) || !data.items[i]) return same();
        const items = data.items.map((it, idx) => (idx === i ? { ...it, on: !it.on } : it));
        return same({ data: { ...data, items } });
      }
      case "ga":
        return same({ data: { ...data, items: data.items.map((it) => ({ ...it, on: true })) } });
      case "gn":
        return same({ data: { ...data, items: data.items.map((it) => ({ ...it, on: false })) } });
      case "am":
        return same({ ask: "amount" });
      case "am0":
        return main({ ...data, amount: null, mode: "auto" });
      case "st":
        // Alterna entre quitar pelo valor digitado e manter o resto em aberto.
        return same({ data: { ...data, mode: arg === "s" ? "settle" : "partial" } });
      case "sc":
        return same({ data: { ...data, accountScope: arg === "a" ? "all" : "missing" } });
    }
    return same();
  }

  // ── Lançamento novo ───────────────────────────────────────────────────────
  const byId = new Map(ctx.categories.filter((c) => c.id).map((c) => [c.id as string, c]));
  switch (op) {
    case "ty":
      // Categoria é por tipo: trocando o tipo, a escolhida deixa de valer.
      return main({
        ...data,
        type: data.type === "expense" ? "income" : "expense",
        categoryId: null,
        costCenterId: null,
        similarBillId: null,
        learned: false,
      });
    case "ds":
      return same({ ask: "description" });
    case "am":
      return same({ ask: "amount" });
    case "c": {
      if (arg === "-") return main({ ...data, categoryId: null, costCenterId: null, learned: false });
      const cat = byId.get(arg);
      if (!cat) return same({ alert: "Categoria não encontrada." });
      const next: EntryData = {
        ...data,
        categoryId: arg,
        costCenterId: effectiveCostCenterId(cat, byId),
        learned: false,
      };
      // Categoria com subcategorias: oferece a lista (pode ficar só na mãe).
      const hasSubs = ctx.categories.some((c) => c.parentId === arg);
      return hasSubs && !cat.parentId ? { data: next, view: `sub:${arg}` } : main(next);
    }
  }
  return same();
}

/**
 * Aplica o que o dono digitou em resposta a uma pergunta do robô. Devolve
 * `error` (texto para responder) quando não deu para entender.
 */
export function applyAnswer(
  data: DraftData,
  field: AskField,
  text: string,
  today: string,
): { data: DraftData; error?: string } {
  const t = text.trim();
  if (field === "date") {
    const iso = parseOneDate(t, today);
    if (!iso) return { data, error: "Não entendi a data. Exemplos: <code>hoje</code>, <code>ontem</code>, <code>12/12</code>, <code>12/12/2026</code>." };
    return { data: data.kind === "settle" ? { ...data, payDate: iso } : { ...data, date: iso } };
  }
  if (field === "amount") {
    const v = parseBrCurrency(t);
    if (v == null || !(v > 0)) return { data, error: "Não entendi o valor. Exemplos: <code>200</code>, <code>1.234,56</code>." };
    const amount = Math.round(v * 100) / 100;
    return { data: data.kind === "settle" ? { ...data, amount, mode: "auto" } : { ...data, amount } };
  }
  if (data.kind !== "entry") return { data };
  return { data: { ...data, description: t.slice(0, 200), learned: false } };
}

// ── Plano da baixa ─────────────────────────────────────────────────────────

export interface PlanLine {
  id: string;
  /** null = o título não existe mais. */
  bill: Bill | null;
  on: boolean;
  /** Em aberto agora. */
  open: number;
  /** Quanto será baixado. */
  pay: number;
  /** Fecha o título (true) ou deixa o resto em aberto (false). */
  settle: boolean;
  accountId: string | null;
  /** Data da baixa (ISO). */
  date: string;
  /** ok = pode baixar; paid = já estava quitado; gone = excluído; noaccount = falta a conta. */
  state: "ok" | "paid" | "gone" | "noaccount";
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * A quem vale a conta escolhida no resumo. A conta de um título é
 * planejamento do dono: escolher uma conta porque UM título está sem conta
 * não deve trocar a dos outros. Por isso, havendo título marcado sem conta,
 * a escolha só preenche os que faltam; se todos já têm conta, escolher outra
 * é querer trocar — vale para todos. O botão do resumo permite inverter.
 */
export function accountScope(data: SettleData, bills: Map<string, Bill>): "missing" | "all" {
  if (data.accountScope) return data.accountScope;
  const anyMissing = data.items.some((it) => {
    const bill = bills.get(it.id);
    return it.on && !!bill && remaining(bill) > 0 && !bill.accountId;
  });
  return anyMissing ? "missing" : "all";
}

/**
 * O que a confirmação vai gravar em cada título, com os dados de AGORA
 * (`bills` recém-lidos): um título pago entre o resumo e o toque em
 * Confirmar aparece como "já quitado" e é pulado.
 */
export function settlePlan(data: SettleData, bills: Map<string, Bill>, today: string): PlanLine[] {
  const selected = data.items.filter((it) => it.on).length;
  const scope = accountScope(data, bills);
  return data.items.map((it) => {
    const bill = bills.get(it.id) ?? null;
    const open = bill ? remaining(bill) : 0;
    const custom = data.amount != null && selected === 1 && it.on;
    const pay = custom ? round2(data.amount!) : open;
    const settle = !custom || data.mode === "settle" || (data.mode === "auto" && pay + 0.005 >= open);
    const chosen = data.accountId && (scope === "all" || !bill?.accountId) ? data.accountId : null;
    const accountId = chosen || bill?.accountId || null;
    const date = data.payDate === "due" ? (bill && bill.dueDate < today ? bill.dueDate : today) : data.payDate;
    const state: PlanLine["state"] = !bill ? "gone" : open <= 0 ? "paid" : !accountId ? "noaccount" : "ok";
    return { id: it.id, bill, on: it.on, open, pay, settle, accountId, date, state };
  });
}

/** Linhas marcadas que ainda podem ser baixadas (ou falta só a conta). */
export function planSelected(plan: PlanLine[]): PlanLine[] {
  return plan.filter((l) => l.on && (l.state === "ok" || l.state === "noaccount"));
}
