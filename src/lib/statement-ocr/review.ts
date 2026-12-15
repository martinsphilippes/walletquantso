// Revisão dos lançamentos lidos de prints — lógica pura.
//
// Junta o que foi lido de um ou mais prints (na ordem em que foram
// escolhidos) numa lista só para conferir antes de lançar, e marca o que não
// deve entrar de novo:
//   • repetido — o mesmo lançamento aparece em dois prints (a parte de baixo
//     de um print e a de cima do seguinte costumam se sobrepor); fica o mais
//     completo, o outro vem desmarcado;
//   • já lançado — já existe lançamento com a mesma data, valor e descrição;
//   • parecido — já existe lançamento com a mesma data e valor, mas outra
//     descrição (ex.: veio do arquivo do banco): só aviso, continua marcado.

import type { Transaction } from "@/types";
import type { Direction, ParsedStatement } from "./parse";

export interface ReviewRow {
  key: string;
  /** Posição do print na lista escolhida (0, 1, …). */
  image: number;
  /** ISO; "" quando nem o print nem os anteriores mostram a data. */
  date: string;
  /** Data herdada do print anterior (o lançamento estava antes do 1º cabeçalho). */
  dateGuessed: boolean;
  description: string;
  amount: number;
  amountSure: boolean;
  direction: Direction | null;
  label: string | null;
}

export type RowFlag =
  | { kind: "repeat"; image: number }
  | { kind: "posted"; description: string }
  | { kind: "similar"; description: string };

/** Texto para comparar: sem acento, minúsculo, espaços simples. */
export const normText = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

const cents = (n: number) => Math.round(Math.abs(n) * 100);

/** Uma lista só, na ordem dos prints; sem data herda a do print anterior. */
export function buildRows(images: ParsedStatement[]): ReviewRow[] {
  const rows: ReviewRow[] = [];
  let carried: string | null = null;
  images.forEach((img, i) => {
    img.entries.forEach((e, j) => {
      rows.push({
        key: `${i}-${j}`,
        image: i,
        date: e.date ?? carried ?? "",
        dateGuessed: !e.date && !!carried,
        description: e.description,
        amount: e.amount,
        amountSure: e.amountSure,
        direction: e.direction,
        label: e.label,
      });
    });
    if (img.lastDate) carried = img.lastDate;
  });
  return rows;
}

/**
 * Mesmo lançamento visto em dois prints? Mesma data e valor, e a descrição
 * igual, ou uma é o começo da outra (o print cortou linhas), ou uma é só o
 * rótulo da outra (o print cortou a descrição inteira).
 */
function sameEntry(a: ReviewRow, b: ReviewRow): boolean {
  if (!a.date || a.date !== b.date || cents(a.amount) !== cents(b.amount)) return false;
  const da = normText(a.description);
  const db = normText(b.description);
  if (!da || !db) return false;
  if (da === db || da.startsWith(`${db} `) || db.startsWith(`${da} `)) return true;
  const la = a.label ? normText(a.label) : "";
  const lb = b.label ? normText(b.label) : "";
  return (!a.label && da === lb) || (!b.label && db === la);
}

/** Quanto do lançamento o print mostra (para ficar com o mais completo). */
const completeness = (r: ReviewRow) => normText(r.description).length + (r.label ? 1000 : 0);

/** Lançamento existente compatível com a direção lida do print. */
function directionFits(dir: Direction | null, tx: Transaction): boolean {
  if (dir === "out") return tx.type !== "income";
  if (dir === "in") return tx.type !== "expense";
  return true;
}

/**
 * `kept`: linhas que já foram lançadas — num par repetido, nunca são a que
 * fica de fora (senão o print seguinte lançaria o mesmo de novo).
 */
export function flagRows(
  rows: ReviewRow[],
  existing: Transaction[],
  kept: ReadonlySet<string> = new Set(),
): Map<string, RowFlag> {
  const flags = new Map<string, RowFlag>();

  // Repetidos entre prints diferentes (cada um casa com no máximo um outro).
  const paired = new Set<string>();
  for (const r of rows) {
    if (paired.has(r.key)) continue;
    const q = rows.find((o) => o.image < r.image && !paired.has(o.key) && sameEntry(o, r));
    if (!q) continue;
    paired.add(q.key);
    paired.add(r.key);
    // Fica o já lançado; senão o mais completo; empatado, o do primeiro print.
    const dropQ = kept.has(r.key) || (!kept.has(q.key) && completeness(r) > completeness(q));
    if (dropQ) flags.set(q.key, { kind: "repeat", image: r.image });
    else flags.set(r.key, { kind: "repeat", image: q.image });
  }

  // Já lançados e parecidos: cada lançamento existente vale para uma linha só.
  const byDay = new Map<string, Transaction[]>();
  for (const t of existing) {
    const k = `${t.date}|${cents(t.amount)}`;
    byDay.set(k, [...(byDay.get(k) ?? []), t]);
  }
  const used = new Set<Transaction>();
  const open = rows.filter((r) => r.date && !flags.has(r.key));
  for (const r of open) {
    const cands = byDay.get(`${r.date}|${cents(r.amount)}`) ?? [];
    const d = normText(r.description);
    const tx = cands.find((t) => !used.has(t) && normText(t.description) === d);
    if (!tx) continue;
    used.add(tx);
    flags.set(r.key, { kind: "posted", description: tx.description });
  }
  for (const r of open) {
    if (flags.has(r.key)) continue;
    const cands = byDay.get(`${r.date}|${cents(r.amount)}`) ?? [];
    const tx = cands.find((t) => !used.has(t) && directionFits(r.direction, t));
    if (!tx) continue;
    used.add(tx);
    flags.set(r.key, { kind: "similar", description: tx.description });
  }
  return flags;
}
