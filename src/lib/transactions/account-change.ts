// Troca de conta de lançamentos (edição em massa) — lógica pura.
//
// Regra: depois da troca, o lançamento fica como se tivesse sido feito direto
// na nova conta.
//   • A taxa da conta antiga e os gastos das regras vinculadas dela saem; os
//     da nova conta entram, pela configuração dela (como num lançamento novo).
//   • A baixa do título feita com ele passa a mostrar a nova conta.
//   • O que estava conciliado volta a pendente: quem confirma agora é o
//     extrato da nova conta.
//   • O dedupHash fica (como na troca de data): ele identifica a linha do
//     extrato importado de onde o lançamento veio.
//
// Ficam onde estão, com o motivo:
//   • transferência: tem origem e destino, e "a conta" seria ambíguo; troca-se
//     no Editar;
//   • taxa automática: acompanha o lançamento que a gerou;
//   • movimento do extrato do banco (sincronização do Cora): o banco registrou
//     o dinheiro na conta em que ele está; tirá-lo de lá desencontra o saldo
//     do app do saldo do banco.

import { computeFee, feeApplies, linkedChargesFor, type LinkedCharge } from "@/lib/fees/fee";
import type { Account, BillPayment, Transaction } from "@/types";

/** Por que um lançamento escolhido não muda de conta. */
export type KeepReason = "same" | "transfer" | "fee" | "bank";

export interface AccountMove {
  id: string;
  /** Conta de onde sai (vai para a auditoria). */
  from: string;
  /** Taxa e gastos vinculados da conta antiga, a apagar. */
  drop: string[];
  /** Taxa da nova conta; null quando ela não cobra neste tipo de operação. */
  fee: { account: Account; amount: number; gross: number } | null;
  /** Gastos das regras vinculadas da nova conta. */
  linked: LinkedCharge[];
  /** Estava conciliado: volta a pendente. */
  unreconcile: boolean;
}

export interface AccountChangePlan {
  moves: AccountMove[];
  /** Escolhidos que ficam onde estão, por motivo. */
  kept: Record<KeepReason, number>;
}

/**
 * Plano para levar os lançamentos `ids` para a conta `accountId`. `all` são os
 * lançamentos carregados (para achar taxas e vinculados sem ler um a um);
 * `accounts`, as contas do dono (taxa e regras da nova conta). Id que não está
 * em `all` (apagado em outro aparelho) fica de fora: gravar nele falharia.
 */
export function planAccountChange(
  all: Transaction[],
  ids: string[],
  accountId: string,
  accounts: Account[],
): AccountChangePlan {
  const byId = new Map<string, Transaction>();
  for (const t of all) if (t.id) byId.set(t.id, t);
  const target = accounts.find((a) => a.id === accountId);
  const kept: Record<KeepReason, number> = { same: 0, transfer: 0, fee: 0, bank: 0 };
  const moves: AccountMove[] = [];
  const feeRows: Transaction[] = [];

  for (const id of new Set(ids)) {
    const t = byId.get(id);
    if (!t) continue;
    if (t.accountId === accountId) kept.same++;
    else if (t.feeOfId) feeRows.push(t);
    else if (t.type === "transfer") kept.transfer++;
    else if (t.externalId) kept.bank++;
    else {
      // Receita e despesa: o principal guarda o valor cheio (a taxa é à parte).
      const gross = t.feeGross ?? t.amount;
      const feeAmount = target?.fee && feeApplies(target.fee, t.type) ? computeFee(gross, target.fee) : 0;
      moves.push({
        id,
        from: t.accountId,
        drop: [t.feeTransactionId, ...(t.linkedFeeTransactionIds ?? [])].filter(
          (f): f is string => !!f && byId.has(f),
        ),
        fee: target && feeAmount > 0 ? { account: target, amount: feeAmount, gross } : null,
        linked: linkedChargesFor(t.type, accountId, null, gross, accounts).filter((c) => !!c.targetAccount),
        unreconcile: !!t.reconciled,
      });
    }
  }

  // Taxa automática escolhida junto com o lançamento que a gerou é refeita com
  // ele (não conta como "ficou"); escolhida sozinha, fica onde está.
  const moving = new Set(moves.map((m) => m.id));
  for (const f of feeRows) if (!moving.has(f.feeOfId!)) kept.fee++;

  return { moves, kept };
}

/** Quantos escolhidos ficam onde estão. */
export function keptCount(kept: Record<KeepReason, number>): number {
  return kept.same + kept.transfer + kept.fee + kept.bank;
}

const KEEP_TEXT: Record<KeepReason, (n: number) => string> = {
  same: (n) => (n === 1 ? "1 já estava nela" : `${n} já estavam nela`),
  transfer: (n) => `${n} transferência${n === 1 ? "" : "s"} (troque no Editar)`,
  fee: (n) =>
    n === 1
      ? "1 taxa automática (acompanha o lançamento dela)"
      : `${n} taxas automáticas (acompanham o lançamento delas)`,
  bank: (n) => `${n} do extrato do banco (fica${n === 1 ? "" : "m"} na conta do banco)`,
};

/** "1 transferência (troque no Editar); 2 do extrato do banco (…)": só os motivos presentes. */
export function describeKept(kept: Record<KeepReason, number>): string {
  return (Object.keys(KEEP_TEXT) as KeepReason[])
    .filter((r) => kept[r] > 0)
    .map((r) => KEEP_TEXT[r](kept[r]))
    .join("; ");
}

/**
 * Pagamentos de um título com a conta das baixas feitas com lançamentos que
 * mudaram de conta (`txAccounts`: id do lançamento → nova conta). Baixa comum
 * ou vinculada, tanto faz: só a conta muda; data e valor ficam. Devolve null
 * quando nada muda neste título.
 */
export function paymentsWithNewAccounts(
  payments: BillPayment[],
  txAccounts: Map<string, string>,
): BillPayment[] | null {
  let changed = false;
  const next = payments.map((p) => {
    const a = p.transactionId ? txAccounts.get(p.transactionId) : undefined;
    if (!a || a === p.accountId) return p;
    changed = true;
    return { ...p, accountId: a };
  });
  return changed ? next : null;
}
