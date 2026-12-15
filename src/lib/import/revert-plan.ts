// Desfazer uma importação: o que apagar e o que desligar (lógica pura).
//
// Uma importação cria lançamentos OU títulos, todos com o mesmo
// `importBatchId`. Desfazer apaga esses registros e deixa o resto coerente:
//   • a taxa gerada para um lançamento apagado vai junto com ele;
//   • um título que fica e tinha pagamento ligado a um lançamento apagado
//     perde esse pagamento (o valor volta a ficar em aberto);
//   • um lançamento que fica e apontava para um título apagado é desligado
//     dele. É o pagamento feito depois num título importado: o dinheiro saiu
//     de verdade, então o lançamento continua — como ao excluir um título.

import type { Bill, BillPayment, Transaction } from "@/types";

export interface BillUpdate {
  id: string;
  payments: BillPayment[];
  /** Quitado antes e depois (para refletir nas corridas do motorista). */
  wasPaid: boolean;
  isPaid: boolean;
}

export interface RevertPlan {
  deleteTransactions: string[];
  deleteBills: string[];
  /** Títulos que ficam, com os pagamentos que sobram. */
  updateBills: BillUpdate[];
  /** Lançamentos que ficam e apontavam para um título apagado. */
  unlinkTransactions: string[];
}

const paidOff = (bill: Bill, payments: BillPayment[]) =>
  payments.reduce((s, p) => s + (p.amount || 0), 0) + 0.005 >= bill.amount;

export function planRevert(batchId: string, txs: Transaction[], bills: Bill[]): RevertPlan {
  const known = new Set(txs.map((t) => t.id).filter(Boolean));
  const delTx = new Set<string>();
  for (const t of txs) {
    if (!t.id || t.importBatchId !== batchId) continue;
    delTx.add(t.id);
    for (const fee of [t.feeTransactionId, ...(t.linkedFeeTransactionIds ?? [])]) {
      if (fee && known.has(fee)) delTx.add(fee);
    }
  }
  const delBills = new Set(bills.filter((b) => b.id && b.importBatchId === batchId).map((b) => b.id!));

  const updateBills: BillUpdate[] = [];
  for (const b of bills) {
    if (!b.id || delBills.has(b.id)) continue;
    const current = b.payments ?? [];
    const payments = current.filter((p) => !(p.transactionId && delTx.has(p.transactionId)));
    if (payments.length === current.length) continue;
    updateBills.push({ id: b.id, payments, wasPaid: paidOff(b, current), isPaid: paidOff(b, payments) });
  }

  const unlinkTransactions = txs
    .filter((t) => t.id && !delTx.has(t.id) && t.billId && delBills.has(t.billId))
    .map((t) => t.id!);

  return { deleteTransactions: [...delTx], deleteBills: [...delBills], updateBills, unlinkTransactions };
}

/** Ainda há registros do lote para apagar? */
export const hasLeftovers = (p: RevertPlan): boolean => p.deleteTransactions.length + p.deleteBills.length > 0;

/**
 * Lotes já marcados como desfeitos em que ainda sobraram registros — até a
 * correção, desfazer uma importação de títulos pelo Histórico só marcava o
 * lote. Devolve o plano para terminar o serviço, só dos lotes com sobras.
 */
export function planLeftovers(batchIds: string[], txs: Transaction[], bills: Bill[]): Record<string, RevertPlan> {
  const out: Record<string, RevertPlan> = {};
  for (const id of batchIds) {
    const p = planRevert(id, txs, bills);
    if (hasLeftovers(p)) out[id] = p;
  }
  return out;
}
