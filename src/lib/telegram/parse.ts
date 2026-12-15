// WalletQuantso — o que o dono quis dizer numa mensagem do Telegram
// (lógica pura, sem I/O).
//
// O robô recebe frases curtas, do jeito que a pessoa fala:
//
//   "Rita Chaves pago"                → dar baixa no título da Rita Chaves
//   "Piaccere Pizzaria pago ontem"    → idem, com a data do pagamento
//   "Rita Chaves pago 200"            → baixa de R$ 200 (parcial)
//   "contas a pagar hoje feito"       → baixa em todos os que vencem hoje
//   "feito" (só isso)                 → idem: os que vencem hoje
//   "contas a pagar 20/12 pago"       → baixa nos que vencem em 20/12
//   "contas atrasadas pagas"          → baixa nos vencidos
//   "35,90 almoço nubank"             → despesa nova
//   "recebi 1.200 cliente João"       → receita nova
//
// Aqui a frase só é decomposta (verbo, lote, valor, data, texto). Encontrar
// o título, a conta e a categoria é trabalho do resolve.ts, que conhece os
// cadastros do dono.

import { parseBrCurrency } from "@/lib/br/parse";
import { parseDateArg, parseOneDate, type DateRange } from "@/lib/reports/day-telegram";
import type { BillKind } from "@/types";

/** Sem acento, minúsculo. */
export function norm(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}

export type Verb = "paid" | "received";

export interface ParsedLine {
  raw: string;
  /** "pago/paguei/feito/quitado" → paid; "recebido/recebi" → received. */
  verb: Verb | null;
  /** Pedido em lote: os títulos de um vencimento ("contas a pagar hoje"). */
  bulk: { billKind: BillKind; range: DateRange | "overdue" } | null;
  /** Valor citado (positivo), se houver. */
  amount: number | null;
  /** Data citada fora do lote: a do pagamento ou a do lançamento. */
  date: string | null;
  /** Receita ou despesa, quando a frase diz ("recebi", "+35", "gastei"). */
  type: "expense" | "income" | null;
  /** O que sobrou: nome do título ou descrição do lançamento. */
  text: string;
  /**
   * O mesmo texto com o número que foi lido como valor de volta no lugar.
   * Serve para "parcela 3 pago": antes de tratar o 3 como valor, quem
   * resolve procura um título chamado "parcela 3".
   */
  textWithAmount: string;
}

const PAID = new Set([
  "pago", "paga", "pagos", "pagas", "paguei", "pagamos",
  "quitado", "quitada", "quitados", "quitadas", "quitei", "quitamos",
  "feito", "feita", "feitos", "feitas",
  "baixado", "baixada", "baixados", "baixadas", "baixei",
  "liquidado", "liquidada", "liquidados", "liquidadas",
]);
const RECEIVED = new Set(["recebido", "recebida", "recebidos", "recebidas", "recebi", "recebemos"]);
/** Só valem imediatamente antes do verbo: "foi pago", "já paguei". */
const AUX = new Set(["foi", "foram", "ja", "esta", "estao", "ta", "tao", "fica", "ficou"]);

/** Abrem a frase e dizem o tipo do lançamento novo. */
const EXPENSE_WORDS = new Set(["gastei", "gasto", "gastos", "despesa", "comprei", "saida", "saiu"]);
const INCOME_WORDS = new Set(["receita", "entrada", "entrou", "ganhei"]);

const QUANT = new Set(["tudo", "todas", "todos", "toda", "todo"]);
const ARTICLES = new Set(["as", "os", "a", "o"]);
const BILL_NOUNS = new Set(["conta", "contas", "titulo", "titulos", "boleto", "boletos"]);
const DUE_PREPS = new Set([
  "de", "do", "da", "dia", "em", "no", "na", "para", "pra", "que", "com",
  "vence", "vencem", "vencendo", "vencimento", "vencimentos",
]);
const OVERDUE = new Set(["atrasada", "atrasadas", "atrasado", "atrasados", "vencida", "vencidas", "vencido", "vencidos"]);
/** Sobram nas pontas do texto depois de tirar valor, data e verbo. */
const EDGE_STOP = new Set(["de", "do", "da", "das", "dos", "a", "o", "as", "os", "e", "em", "com", "para", "pra", "por"]);
const MONEY_WORDS = new Set(["reais", "real", "conto", "contos", "pila", "pilas", "rs"]);

interface Tok {
  raw: string;
  n: string;
  used: boolean;
}

/** Tira pontuação das pontas sem estragar "35,90" nem "20/12". */
function cleanToken(t: string): string {
  return t.replace(/^[("'“”]+/, "").replace(/[)"'“”.;:!?]+$/, "").replace(/,+$/, "");
}

const MONEY_RE = /^[+-]?(?:r\$)?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2})?$|^[+-]?(?:r\$)?\d+\.\d{1,2}$/;
const DATE_RE = /^\d{1,2}\/\d{1,2}(?:\/(?:\d{2}|\d{4}))?$/;

function addDaysIso(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

/**
 * O pedido é sobre os títulos de um vencimento? Aceita, nesta ordem e tudo
 * opcional: quantificador, artigo, "contas/títulos/boletos", "a pagar" ou "a
 * receber", preposição e a data (ou "atrasadas"). Só é lote se houver um
 * marcador (contas, pagar/receber, tudo) — ou, com verbo, quando a frase é
 * apenas uma data falada ("hoje pago").
 */
function parseBulk(
  words: string[],
  verb: Verb | null,
  todayIso: string,
): ParsedLine["bulk"] {
  let i = 0;
  let marker = false;
  let kind: BillKind | null = null;
  if (QUANT.has(words[i] ?? "")) {
    marker = true;
    i++;
  }
  if (ARTICLES.has(words[i] ?? "")) i++;
  if (BILL_NOUNS.has(words[i] ?? "")) {
    marker = true;
    i++;
  }
  // "a pagar" / "para receber" / "pagar"
  const j = words[i] === "a" || words[i] === "para" || words[i] === "pra" ? i + 1 : i;
  if (words[j] === "pagar" || words[j] === "receber") {
    kind = words[j] === "pagar" ? "payable" : "receivable";
    marker = true;
    i = j + 1;
  }
  let overdue = false;
  if (words[i] === "em" && words[i + 1] === "atraso") {
    overdue = true;
    i += 2;
  } else if (OVERDUE.has(words[i] ?? "")) {
    overdue = true;
    i++;
  }
  while (!overdue && DUE_PREPS.has(words[i] ?? "")) i++;
  const rest = words.slice(i).join(" ");
  const billKind: BillKind = kind ?? (verb === "received" ? "receivable" : "payable");

  if (overdue) return rest ? null : { billKind, range: "overdue" };
  if (!marker) {
    // Só uma data, e a frase tem verbo: "hoje pago", "sexta feito", "20/12 pago".
    if (!verb || !rest || /^\d{1,2}$/.test(rest)) return null;
    const range = parseDateArg(rest, todayIso);
    return range ? { billKind, range } : null;
  }
  if (!rest) return { billKind, range: { start: todayIso, end: todayIso } };
  const range = parseDateArg(rest, todayIso);
  return range ? { billKind, range } : null;
}

/** Decompõe uma linha. Não consulta cadastro nenhum. */
export function parseLine(raw: string, todayIso: string): ParsedLine {
  const toks: Tok[] = raw
    .trim()
    .split(/\s+/)
    .map(cleanToken)
    .filter(Boolean)
    .map((t) => ({ raw: t, n: norm(t), used: false }));

  // ── Verbo (em qualquer posição) e o auxiliar colado nele ──────────────────
  let verb: Verb | null = null;
  toks.forEach((t, i) => {
    const v: Verb | null = PAID.has(t.n) ? "paid" : RECEIVED.has(t.n) ? "received" : null;
    if (!v) return;
    verb ??= v;
    t.used = true;
    const prev = toks[i - 1];
    if (prev && !prev.used && AUX.has(prev.n)) prev.used = true;
  });

  // ── Tipo dito na abertura da frase ───────────────────────────────────────
  let type: ParsedLine["type"] = null;
  const first = toks.find((t) => !t.used);
  if (first && EXPENSE_WORDS.has(first.n)) {
    type = "expense";
    first.used = true;
  } else if (first && INCOME_WORDS.has(first.n)) {
    type = "income";
    first.used = true;
  }

  // ── Lote por vencimento ──────────────────────────────────────────────────
  const free = () => toks.filter((t) => !t.used);
  // Só "feito" / "pago" / "recebido" (resposta ao relatório da manhã): os de hoje.
  const bulk: ParsedLine["bulk"] =
    verb && free().length === 0
      ? { billKind: verb === "received" ? "receivable" : "payable", range: { start: todayIso, end: todayIso } }
      : parseBulk(free().map((t) => t.n), verb, todayIso);
  if (bulk) {
    return { raw, verb, bulk, amount: null, date: null, type, text: "", textWithAmount: "" };
  }

  // ── Data (do pagamento ou do lançamento) ─────────────────────────────────
  let date: string | null = null;
  for (let i = 0; i < toks.length && !date; i++) {
    const t = toks[i];
    if (t.used) continue;
    const next = toks[i + 1];
    if (t.n === "antes" && next?.n === "de" && toks[i + 2]?.n === "ontem") {
      date = addDaysIso(todayIso, -2);
      t.used = next.used = toks[i + 2].used = true;
    } else if (t.n === "anteontem") {
      date = addDaysIso(todayIso, -2);
      t.used = true;
    } else if (t.n === "hoje" || t.n === "ontem" || t.n === "amanha") {
      date = parseOneDate(t.n, todayIso);
      t.used = true;
    } else if (DATE_RE.test(t.n)) {
      const d = parseOneDate(t.n, todayIso);
      if (d) {
        date = d;
        t.used = true;
      }
    } else if (t.n === "dia" && next && !next.used && /^\d{1,2}$/.test(next.n)) {
      const d = parseOneDate(next.n, todayIso);
      if (d) {
        date = d;
        t.used = next.used = true;
      }
    }
  }

  // ── Valor ────────────────────────────────────────────────────────────────
  // "R$" pode vir colado ("r$35") ou solto ("R$ 35"): junta ao número.
  for (let i = 0; i < toks.length - 1; i++) {
    const t = toks[i];
    if (!t.used && (t.n === "r$" || t.n === "+r$" || t.n === "-r$") && !toks[i + 1].used) {
      toks[i + 1].raw = `${t.raw}${toks[i + 1].raw}`;
      toks[i + 1].n = `${t.n}${toks[i + 1].n}`;
      t.used = true;
    }
  }
  const cands = toks
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => !t.used && MONEY_RE.test(t.n) && /\d/.test(t.n));
  const marked = cands.find(
    ({ t, i }) => t.n.includes("r$") || MONEY_WORDS.has(toks[i + 1]?.n ?? "") || /^[+-]/.test(t.n),
  );
  const decimal = cands.find(({ t }) => /,\d{1,2}$/.test(t.n));
  const firstFree = toks.findIndex((t) => !t.used);
  const leading = cands.find(({ i }) => i === firstFree);
  const pick = marked ?? decimal ?? leading ?? cands[cands.length - 1] ?? null;

  let amount: number | null = null;
  let amountIdx = -1;
  if (pick) {
    const value = parseBrCurrency(pick.t.n);
    if (value != null && value !== 0) {
      if (/^\+/.test(pick.t.n)) type ??= "income";
      if (/^-/.test(pick.t.n)) type ??= "expense";
      amount = Math.abs(value);
      amountIdx = pick.i;
      pick.t.used = true;
      const after = toks[pick.i + 1];
      if (after && !after.used && MONEY_WORDS.has(after.n)) after.used = true;
    }
  }

  if (verb === "paid") type ??= "expense";
  if (verb === "received") type ??= "income";

  const join = (keepAmount: boolean) => {
    const kept = toks.filter((t, i) => !t.used || (keepAmount && i === amountIdx));
    while (kept.length && EDGE_STOP.has(kept[0].n)) kept.shift();
    while (kept.length && EDGE_STOP.has(kept[kept.length - 1].n)) kept.pop();
    return kept.map((t) => t.raw).join(" ");
  };

  return { raw, verb, bulk: null, amount, date, type, text: join(false), textWithAmount: join(true) };
}

/** Limite de linhas tratadas numa mensagem só. */
export const MAX_LINES = 10;

/**
 * Uma mensagem pode trazer vários pedidos: um por linha, ou separados por
 * ";" ou por " / " (com espaços — "20/12" continua sendo data).
 */
export function splitLines(text: string): string[] {
  return text
    .split(/\n|;|\s+\/\s+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, MAX_LINES);
}
