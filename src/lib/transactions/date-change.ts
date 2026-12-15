// Mudança de data de lançamentos (edição em massa) — lógica pura.
//
// Quem vai junto quando um lançamento muda de dia: a taxa da conta e os
// gastos das regras vinculadas que ele gerou (como na edição de um só), e a
// baixa do título feita com ele — o título passa a mostrar o mesmo dia de
// pagamento que Lançamentos.

import type { BillPayment, Transaction } from "@/types";

export interface DateChangePlan {
  /** Documentos a gravar (id → nova data): os escolhidos e o que vai junto. */
  writes: Map<string, string>;
  /** Escolhidos que mudam de dia, com a data antiga (vai para a auditoria). */
  before: { id: string; date: string }[];
  /** Escolhidos que já estavam nesse dia (nada a gravar). */
  unchanged: number;
}

/**
 * Plano para levar os lançamentos `ids` para `date`. `all` são os lançamentos
 * carregados (para achar a taxa e os vinculados sem ler um a um). Id que não
 * está em `all` (apagado em outro aparelho) fica de fora: gravar nele falharia.
 */
export function planDateChange(all: Transaction[], ids: string[], date: string): DateChangePlan {
  const byId = new Map<string, Transaction>();
  for (const t of all) if (t.id) byId.set(t.id, t);
  const writes = new Map<string, string>();
  const before: { id: string; date: string }[] = [];
  let unchanged = 0;
  for (const id of new Set(ids)) {
    const t = byId.get(id);
    if (!t) continue;
    if (t.date === date) {
      unchanged++;
      continue;
    }
    writes.set(id, date);
    before.push({ id, date: t.date });
    for (const f of [t.feeTransactionId, ...(t.linkedFeeTransactionIds ?? [])]) {
      if (f && byId.has(f)) writes.set(f, date);
    }
  }
  return { writes, before, unchanged };
}

/**
 * Pagamentos de um título com a data das baixas feitas com lançamentos que
 * mudaram de dia (`txDates`: id do lançamento → nova data). Baixa comum ou
 * vinculada, tanto faz: só a data muda; valor e conta ficam. Devolve null
 * quando nada muda neste título.
 */
export function paymentsWithNewDates(
  payments: BillPayment[],
  txDates: Map<string, string>,
): BillPayment[] | null {
  let changed = false;
  const next = payments.map((p) => {
    const d = p.transactionId ? txDates.get(p.transactionId) : undefined;
    if (!d || d === p.date) return p;
    changed = true;
    return { ...p, date: d };
  });
  return changed ? next : null;
}
