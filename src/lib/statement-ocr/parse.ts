// Leitura de print de extrato bancário — lógica pura (o OCR fica na tela).
//
// Entra o que o reconhecimento de texto (Tesseract) devolve: linhas com as
// palavras e a posição de cada uma. Sai a lista de lançamentos do print: data,
// descrição exatamente como está escrita, valor e, quando dá para saber, se
// é entrada ou saída.
//
// Por que pela posição, e não só pelo texto: o valor fica à direita, no meio
// do bloco do lançamento, e o Tesseract o junta com a linha de texto mais
// próxima — às vezes a do rótulo ("Débito De Cartão R$ 26,14"), às vezes a
// da descrição. Tirando o valor pela posição, cada lançamento vira um bloco:
// o rótulo do banco em cima ("Saída Pix"), a descrição (uma ou mais linhas)
// embaixo e o valor ao lado. Os blocos são separados pelo espaço vazio entre
// um lançamento e outro, e pelos cabeçalhos de data ("28/11/26").
//
// Valor: extrato de banco sempre mostra centavos, então o valor é "todos os
// dígitos ÷ 100". Assim a vírgula que o OCR às vezes perde em valores
// pequenos ("R$ 26,14" lido "2614", "R$ 2,00" lido "200") não muda o número;
// esses casos voltam marcados para conferir.

import { daysInMonth, shiftDays, toIso } from "@/lib/br/calendar";

export interface OcrBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
export interface OcrWord {
  text: string;
  confidence: number;
  bbox: OcrBox;
}
export interface OcrLine {
  words: OcrWord[];
}

export type Direction = "in" | "out";

export interface StatementEntry {
  /** ISO; null quando o print não mostra a data deste lançamento. */
  date: string | null;
  /** Descrição como está no print (as linhas dela juntadas com espaço). */
  description: string;
  /** Valor positivo, em reais. */
  amount: number;
  /** false: a vírgula não foi lida ou a leitura foi incerta — conferir. */
  amountSure: boolean;
  /** Entrada/saída quando o print deixa claro (rótulo, sinal); senão null. */
  direction: Direction | null;
  /** Rótulo do banco acima da descrição ("Saída Pix", "Débito De Cartão"). */
  label: string | null;
}

export interface ParseOptions {
  /** Hoje (ISO): para "Hoje"/"Ontem" e para o ano de datas sem ano. */
  today: string;
  /** Largura da imagem: valor sem "R$" só conta na parte direita. */
  width?: number;
}

export interface ParsedStatement {
  entries: StatementEntry[];
  /** Última data vista no print (cabeçalho), para o print seguinte. */
  lastDate: string | null;
}

interface Row {
  words: OcrWord[];
  text: string;
  top: number;
  bottom: number;
  right: number;
  height: number;
}

interface Amount {
  value: number;
  sure: boolean;
  sign: Direction | null;
  top: number;
  bottom: number;
  left: number;
}

const median = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const heightOf = (w: OcrWord) => w.bbox.y1 - w.bbox.y0;
const centerOf = (top: number, bottom: number) => (top + bottom) / 2;

// ── Valores ────────────────────────────────────────────────────────────────

const SIGN = /^[-+−–]$/;
const MONEY_PREFIX = /^([-+−–]?)R[$S5]\$?$/i; // "R$", "RS", "R5", "-R$"
const MONEY_MERGED = /^([-+−–]?)R[$S5]\$?([-+−–]?\d[\d.,]*)$/i; // "R$741,99"
const NUMBER = /^([-+−–]?)(\d[\d.,]*)$/;
const BARE_MONEY = /^([-+−–]?)(\d{1,3}(?:\.\d{3})*,\d{2})$/; // "741,99" sem R$

const signOf = (s: string | undefined): Direction | null =>
  !s ? null : s === "+" ? "in" : "out";

function moneyOf(raw: string, conf: number): { value: number; sure: boolean } | null {
  const digits = raw.replace(/\D/g, "");
  if (!digits) return null;
  const value = Number(digits) / 100;
  if (!(value > 0)) return null;
  return { value, sure: /[.,]\d{2}$/.test(raw) && conf >= 75 };
}

/** Separa os valores ("R$ 741,99") das palavras de texto de uma linha. */
function takeAmounts(words: OcrWord[], width?: number): { rest: OcrWord[]; amounts: Amount[] } {
  const rest: OcrWord[] = [];
  const amounts: Amount[] = [];
  const push = (ws: OcrWord[], raw: string, sign: Direction | null) => {
    const m = moneyOf(raw, Math.min(...ws.map((w) => w.confidence)));
    if (!m) return false;
    amounts.push({
      ...m,
      sign,
      top: Math.min(...ws.map((w) => w.bbox.y0)),
      bottom: Math.max(...ws.map((w) => w.bbox.y1)),
      left: Math.min(...ws.map((w) => w.bbox.x0)),
    });
    return true;
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const t = w.text.trim();
    const next = words[i + 1];
    const nt = next?.text.trim() ?? "";
    // Sinal solto antes do valor: "- R$ 10,00".
    if (SIGN.test(t) && next && (MONEY_PREFIX.test(nt) || MONEY_MERGED.test(nt))) {
      const after = words[i + 2];
      const m1 = nt.match(MONEY_PREFIX);
      const n2 = after?.text.trim().match(NUMBER);
      if (m1 && after && n2 && push([w, next, after], n2[2], signOf(t))) {
        i += 2;
        continue;
      }
      const mm = nt.match(MONEY_MERGED);
      if (mm && push([w, next], mm[2], signOf(t))) {
        i += 1;
        continue;
      }
    }
    const mp = t.match(MONEY_PREFIX);
    const nn = nt.match(NUMBER);
    if (mp && next && nn && push([w, next], nn[2], signOf(mp[1] || nn[1]))) {
      i += 1;
      continue;
    }
    const mm = t.match(MONEY_MERGED);
    if (mm && push([w], mm[2], signOf(mm[1] || (/^[-+−–]/.test(mm[2]) ? mm[2][0] : undefined)))) continue;
    const bare = t.match(BARE_MONEY);
    if (bare && width && w.bbox.x0 > width * 0.55 && push([w], bare[2], signOf(bare[1]))) continue;
    rest.push(w);
  }
  return { rest, amounts };
}

// ── Linhas de texto ────────────────────────────────────────────────────────

const hasAlnum = (s: string) => /[\p{L}\p{N}]/u.test(s);

/**
 * Tira o que não é texto do lançamento: sinais soltos, o ícone da esquerda
 * (lido como "0", "o", "(0)") — reconhecido pelo vão grande até a palavra
 * seguinte — e um resto curto e incerto na ponta direita.
 */
function cleanWords(words: OcrWord[]): OcrWord[] {
  const ws = words.filter((w) => w.text.trim() && hasAlnum(w.text));
  if (ws.length === 0) return ws;
  const h = median(ws.map(heightOf)) || 1;
  if (ws.length >= 2) {
    const [a, b] = ws;
    if (a.text.trim().length <= 3 && b.bbox.x0 - a.bbox.x1 > 1.5 * h) ws.shift();
  } else if (ws[0].text.trim().length <= 2 && !/\p{L}{2}/u.test(ws[0].text)) {
    return [];
  }
  if (ws.length >= 2) {
    const z = ws[ws.length - 1];
    const y = ws[ws.length - 2];
    if (z.text.trim().length <= 2 && z.confidence < 60 && z.bbox.x0 - y.bbox.x1 > 3 * h) ws.pop();
  }
  return ws;
}

function rowOf(words: OcrWord[]): Row {
  return {
    words,
    text: words
      .map((w) => w.text.trim())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim(),
    top: Math.min(...words.map((w) => w.bbox.y0)),
    bottom: Math.max(...words.map((w) => w.bbox.y1)),
    right: Math.max(...words.map((w) => w.bbox.x1)),
    height: median(words.map(heightOf)),
  };
}

const SKIP = /\b(saldo|total|limite|dispon[ií]vel)\b/i;
const STATUS_BAR = /^\d{1,2}:\d{2}\b/; // "08:12 ..." no topo do print

// ── Datas ──────────────────────────────────────────────────────────────────

const MONTHS = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];
const WEEKDAY =
  /^(dom(ingo)?|seg(unda)?|ter(ça|ca)?|qua(rta)?|qui(nta)?|sex(ta)?|s[áa]b(ado)?)(-feira)?\.?,?\s*/i;

function validIso(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
  return toIso(y, m, d);
}

/** Ano ausente: o mais recente que não fica no futuro. */
function withYear(m: number, d: number, today: string): string | null {
  const y = Number(today.slice(0, 4));
  const iso = validIso(y, m, d);
  if (iso && iso <= today) return iso;
  return validIso(y - 1, m, d);
}

/** Cabeçalho de data de um extrato ("28/11/26", "Sexta, 28 de novembro", "Hoje"). */
export function parseDateHeader(text: string, today: string): string | null {
  let t = text.trim();
  // "28 de novembro  Saldo do dia ...": a data é o que vem antes do saldo.
  const cut = t.search(SKIP);
  if (cut >= 0) t = t.slice(0, cut);
  t = t.replace(/\s*[|·•,-]\s*$/, "").trim();
  if (/^hoje\b/i.test(t) && !/\d/.test(t)) return today;
  if (/^ontem\b/i.test(t) && !/\d/.test(t)) return shiftDays(today, -1);
  t = t.replace(/^(hoje|ontem)[,.]?\s*/i, "").replace(WEEKDAY, "").trim();
  const num = t.match(/^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2}|\d{4}))?$/);
  if (num) {
    const d = Number(num[1]);
    const m = Number(num[2]);
    if (!num[3]) return withYear(m, d, today);
    const y = num[3].length === 2 ? 2000 + Number(num[3]) : Number(num[3]);
    return validIso(y, m, d);
  }
  const txt = t.toLowerCase().match(/^(\d{1,2})\s*(?:de\s+|\/)?([a-zç]{3,})\.?(?:\s*(?:de\s+|\/)?(\d{4}))?$/);
  if (txt) {
    const m = MONTHS.indexOf(txt[2].slice(0, 3).replace("ç", "c")) + 1;
    if (m === 0) return null;
    const d = Number(txt[1]);
    return txt[3] ? validIso(Number(txt[3]), m, d) : withYear(m, d, today);
  }
  return null;
}

// ── Rótulo e direção ───────────────────────────────────────────────────────

const KIND =
  /^(sa[ií]da|entrada|d[ée]bito|cr[ée]dito|compra|pagamento|pgto|pix|ted|doc|transf|tarifa|estorno|dep[óo]sito|saque|rendimento|aplica|resgate|recebimento|boleto|cashback|juros|iof|devolu|reembolso)/i;
const IN =
  /(entrada|receb|^cr[ée]dito|estorno|dep[óo]sito|rendimento|resgate|reembolso|devolu|cashback)/i;
const OUT =
  /(sa[ií]da|enviad|d[ée]bito|compra|pagamento|pgto|tarifa|saque|aplica[çc][ãa]o|boleto|\biof\b|juros)/i;

function directionOf(text: string): Direction | null {
  if (!text) return null;
  if (IN.test(text)) return "in";
  if (OUT.test(text)) return "out";
  return null;
}

/**
 * Primeira linha do bloco é o rótulo do banco ("Saída Pix")? Texto só quebra
 * de linha quando chega ao fim da coluna; uma primeira linha que termina bem
 * antes disso (`textRight`) não continua na de baixo — é um campo à parte.
 */
function isLabel(first: Row, others: Row[], textRight: number): boolean {
  if (others.length === 0) return false;
  if (first.text.split(" ").length > 4) return false;
  if (first.right > 0.75 * textRight) return false;
  const smaller = first.height <= 0.88 * median(others.map((r) => r.height));
  return KIND.test(first.text) || smaller;
}

// ── Leitura do print ───────────────────────────────────────────────────────

export function parseStatement(lines: OcrLine[], opts: ParseOptions): ParsedStatement {
  const rows: Row[] = [];
  const dates: { y: number; iso: string }[] = [];
  const amounts: Amount[] = [];
  const skips: { top: number; bottom: number }[] = [];

  for (const line of lines) {
    const raw = line.words.filter((w) => w.text.trim());
    if (raw.length === 0) continue;
    const lineText = raw.map((w) => w.text.trim()).join(" ");
    const { rest, amounts: found } = takeAmounts(raw, opts.width);
    const words = cleanWords(rest);
    // Saldo, total, limite: nem o valor nem o texto viram lançamento.
    if (SKIP.test(lineText)) {
      const r = rowOf(raw);
      const iso = parseDateHeader(words.length ? rowOf(words).text : "", opts.today);
      if (iso) dates.push({ y: r.top, iso });
      skips.push({ top: r.top, bottom: r.bottom });
      continue;
    }
    amounts.push(...found);
    if (words.length === 0) continue;
    const row = rowOf(words);
    const iso = found.length === 0 ? parseDateHeader(row.text, opts.today) : null;
    if (iso) {
      dates.push({ y: row.top, iso });
      continue;
    }
    rows.push(row);
  }

  rows.sort((a, b) => a.top - b.top);
  // Barra de status do aparelho no topo do print ("08:12 ..."): não é do extrato.
  if (rows.length > 0 && STATUS_BAR.test(rows[0].text)) rows.shift();
  amounts.sort((a, b) => a.top - b.top);
  dates.sort((a, b) => a.y - b.y);
  const h = median(rows.map((r) => r.height)) || 20;
  // Fim da coluna de texto: a linha mais comprida ou, se os valores ficam à
  // direita, onde eles começam.
  const amountsLeft = amounts.length > 0 ? Math.min(...amounts.map((a) => a.left)) : 0;
  const textRight = Math.max(amountsLeft, ...rows.map((r) => r.right));

  // Blocos: linhas de texto próximas; um vão grande, uma data ou uma linha de
  // saldo separa um lançamento do outro.
  const breaks = [...dates.map((d) => d.y), ...skips.map((s) => s.top)].sort((a, b) => a - b);
  const blocks: Row[][] = [];
  let cur: Row[] = [];
  let bottom = 0;
  for (const r of rows) {
    if (cur.length > 0) {
      const crossed = breaks.some((y) => y > bottom && y < r.top);
      if (r.top - bottom > 1.5 * h || crossed) {
        blocks.push(cur);
        cur = [];
      }
    }
    bottom = cur.length === 0 ? r.bottom : Math.max(bottom, r.bottom);
    cur.push(r);
  }
  if (cur.length > 0) blocks.push(cur);

  // Cada valor vai para o bloco que o contém (ou o mais perto); bloco com
  // dois ou mais valores divide as linhas pelo valor mais próximo.
  const byBlock = new Map<number, Amount[]>();
  for (const a of amounts) {
    const c = centerOf(a.top, a.bottom);
    let best = -1;
    let bestDist = Infinity;
    blocks.forEach((b, i) => {
      const top = b[0].top;
      const bot = Math.max(...b.map((r) => r.bottom));
      const dist = c < top ? top - c : c > bot ? c - bot : 0;
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    });
    if (best < 0 || bestDist > h) continue; // valor solto, sem descrição perto
    byBlock.set(best, [...(byBlock.get(best) ?? []), a]);
  }

  const entries: (StatementEntry & { y: number })[] = [];
  blocks.forEach((block, i) => {
    const found = byBlock.get(i);
    if (!found) return; // título, menu, cabeçalho: sem valor, não é lançamento
    const groups = new Map<Amount, Row[]>(found.map((a) => [a, []]));
    for (const r of block) {
      const c = centerOf(r.top, r.bottom);
      let best = found[0];
      for (const a of found) {
        if (Math.abs(centerOf(a.top, a.bottom) - c) < Math.abs(centerOf(best.top, best.bottom) - c)) best = a;
      }
      groups.get(best)!.push(r);
    }
    for (const [a, rs] of groups) {
      if (rs.length === 0) continue;
      const label = isLabel(rs[0], rs.slice(1), textRight) ? rs[0].text : null;
      const description = (label ? rs.slice(1) : rs).map((r) => r.text).join(" ").replace(/\s+/g, " ").trim();
      const y = rs[0].top;
      const date = [...dates].reverse().find((d) => d.y < y)?.iso ?? null;
      entries.push({
        date,
        description,
        amount: a.value,
        amountSure: a.sure,
        direction: a.sign ?? directionOf(label ?? "") ?? directionOf(description),
        label,
        y,
      });
    }
  });

  entries.sort((a, b) => a.y - b.y);
  return {
    entries: entries.map(({ y: _y, ...e }) => e),
    lastDate: dates.length > 0 ? dates[dates.length - 1].iso : null,
  };
}
