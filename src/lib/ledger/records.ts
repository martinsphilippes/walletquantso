// WalletQuantso — montagem dos registros de lançamento (lógica pura).
//
// Um lançamento nasce em dois lugares: no navegador (services/transactions,
// pelo SDK do cliente) e no servidor (robô do Telegram, pelo Admin SDK). Para
// os dois gravarem EXATAMENTE o mesmo formato, a montagem do registro mora
// aqui, sem I/O: quem chama só decide onde gravar.

import { dedupHash } from "@/lib/import/engine";
import type { LinkedCharge } from "@/lib/fees/fee";
import type { Account, Bill, BillPayment, Transaction, TransactionType } from "@/types";

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Campos de um lançamento manual (despesa, receita ou transferência). */
export interface ManualRecordInput {
  date: string; // ISO YYYY-MM-DD
  amount: number; // positivo; o sentido vem de `type`
  type: TransactionType;
  description: string;
  accountId: string;
  transferAccountId?: string | null;
  categoryId?: string | null;
  costCenterId?: string | null;
  contactId?: string | null;
  notes?: string;
}

/** Lançamento manual, no formato dos importados mas sem importBatchId. */
export function buildManualRecord(ownerId: string, input: ManualRecordInput, createdAt: number): Transaction {
  const record: Transaction = {
    ownerId,
    date: input.date,
    amount: Math.abs(input.amount),
    type: input.type,
    description: input.description,
    accountId: input.accountId,
    categoryId: input.categoryId ?? null,
    transferAccountId: input.type === "transfer" ? (input.transferAccountId ?? null) : null,
    costCenterId: input.costCenterId ?? null,
    contactId: input.contactId ?? null,
    installment: null,
    installmentGroupId: null,
    importBatchId: null,
    billId: null,
    billPaymentId: null,
    dedupHash: dedupHash({
      date: input.date,
      amount: input.amount,
      description: input.description,
      account: input.accountId,
    }),
    createdAt,
  };
  if (input.notes && input.notes.trim()) record.notes = input.notes.trim();
  return record;
}

/** Lançamento de despesa da taxa, ligado ao lançamento que a originou. */
export function buildFeeRecord(
  ownerId: string,
  account: Account,
  amount: number,
  date: string,
  description: string,
  mainId: string,
): Transaction {
  const desc = `Taxa ${account.name}${description ? ` — ${description}` : ""}`;
  return {
    ownerId,
    date,
    amount: round2(Math.abs(amount)),
    type: "expense",
    description: desc,
    accountId: account.id!,
    categoryId: account.fee?.categoryId ?? null,
    transferAccountId: null,
    costCenterId: account.fee?.costCenterId ?? null,
    contactId: null,
    installment: null,
    installmentGroupId: null,
    importBatchId: null,
    billId: null,
    billPaymentId: null,
    feeOfId: mainId,
    notes: `Taxa da conta ${account.name}`,
    dedupHash: dedupHash({ date, amount, description: desc, account: account.id! }),
    createdAt: Date.now(),
  };
}

/**
 * Gasto em OUTRA conta gerado por uma regra vinculada (ex.: Depix → L-BTC).
 * null quando a conta de destino da regra não existe mais.
 */
export function buildLinkedFeeRecord(
  ownerId: string,
  mainId: string,
  charge: LinkedCharge,
  date: string,
  description: string,
): Transaction | null {
  if (!charge.targetAccount) return null;
  const desc = `Taxa ${charge.targetAccount.name} (${charge.sourceAccount.name})${description ? ` — ${description}` : ""}`;
  return {
    ownerId,
    date,
    amount: Math.round(charge.amount * 10000) / 10000,
    type: "expense",
    description: desc,
    accountId: charge.targetAccount.id!,
    categoryId: charge.rule.categoryId ?? null,
    transferAccountId: null,
    costCenterId: charge.rule.costCenterId ?? null,
    contactId: null,
    installment: null,
    installmentGroupId: null,
    importBatchId: null,
    billId: null,
    billPaymentId: null,
    feeOfId: mainId,
    notes: `Regra da conta ${charge.sourceAccount.name}: gasto em ${charge.targetAccount.name}`,
    dedupHash: dedupHash({ date, amount: charge.amount, description: desc, account: charge.targetAccount.id! }),
    createdAt: Date.now(),
  };
}

/**
 * Build the ledger transaction that materializes a bill settlement (baixa), so
 * it shows up in Lançamentos and affects account balances. `payable`
 * settlements are expenses; `receivable` settlements are income. When no account
 * can be resolved (e.g. imported títulos with no account), the entry is still
 * created with an empty account so it appears in Lançamentos — the user can
 * assign the account later, and balance math safely ignores account-less entries.
 */
export function buildBillPaymentTransaction(
  bill: Bill,
  payment: BillPayment,
  extra?: { externalId?: string | null; reconciled?: boolean },
): Transaction {
  const accountId = payment.accountId ?? bill.accountId ?? "";
  const type: TransactionType = bill.kind === "receivable" ? "income" : "expense";
  const record: Transaction = {
    ownerId: bill.ownerId,
    date: payment.date,
    amount: Math.abs(payment.amount),
    type,
    description: bill.description,
    accountId,
    categoryId: bill.categoryId ?? null,
    transferAccountId: null,
    costCenterId: bill.costCenterId ?? null,
    contactId: bill.contactId ?? null,
    installment: null,
    installmentGroupId: null,
    importBatchId: null,
    billId: bill.id ?? null,
    billPaymentId: payment.id,
    notes: bill.kind === "receivable" ? "Baixa de conta a receber" : "Baixa de conta a pagar",
    externalId: extra?.externalId ?? null,
    dedupHash: dedupHash({
      date: payment.date,
      amount: payment.amount,
      description: bill.description,
      account: accountId,
    }),
    createdAt: Date.now(),
  };
  if (extra?.reconciled) record.reconciled = true;
  return record;
}
