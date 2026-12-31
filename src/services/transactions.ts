// WalletQuantso — manual transaction CRUD (with audit logging).
//
// Manual entries mirror the shape of imported ones but carry no importBatchId.
// Every create/update/delete appends an append-only audit entry so manual
// changes are traceable alongside imports.

import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import { db } from "./firebase";
import { COLLECTIONS, appendAudit } from "./firestore";
import { computeFee, feeApplies, learnedPercent, linkedChargesFor, mainAmount } from "@/lib/fees/fee";
import {
  buildBillPaymentTransaction,
  buildFeeRecord,
  buildLinkedFeeRecord,
  buildManualRecord,
} from "@/lib/ledger/records";
import { paymentsWithNewDates, planDateChange } from "@/lib/transactions/date-change";
import {
  paymentsWithNewAccounts,
  planAccountChange,
  type KeepReason,
} from "@/lib/transactions/account-change";
import { setRidesBillState } from "./drivers";
import { liveList } from "./live-store";
import type { Account, Bill, BillPayment, Transaction, TransactionType } from "@/types";

/**
 * Baixas vinculadas (BillPayment.linked) que abatem este lançamento em
 * QUALQUER título — inclusive quando ele é baixa comum de outro título (ex.:
 * o semanal recebido abatido no mensal) — acompanham o lançamento: editado,
 * o título leva o novo valor/data/conta; excluído (ou virou outro tipo), o
 * título volta a ter esse valor em aberto. Baixas comuns não mudam aqui.
 * Devolve os ids dos títulos dos quais o lançamento foi desligado. Falhas
 * são ignoradas: o lançamento é o que importa.
 */
async function syncLinkedPayments(
  ownerId: string,
  txId: string,
  next: { date: string; amount: number; accountId: string; type: TransactionType } | null,
): Promise<string[]> {
  const detachedFrom: string[] = [];
  let all: Bill[];
  try {
    all = await liveList<Bill>(COLLECTIONS.bills, ownerId);
  } catch {
    return detachedFrom;
  }
  const isThis = (p: BillPayment) => !!p.linked && p.transactionId === txId;
  for (const b of all) {
    if (!b.id || !(b.payments ?? []).some(isThis)) continue;
    try {
      const ref = doc(db, COLLECTIONS.bills, b.id);
      const snap = await getDoc(ref);
      if (!snap.exists()) continue;
      const bill = snap.data() as Bill;
      const current = bill.payments ?? [];
      if (!current.some(isThis)) continue;
      const want: TransactionType = bill.kind === "receivable" ? "income" : "expense";
      const detach = !next || next.type !== want;
      const payments = detach
        ? current.filter((x) => !isThis(x))
        : current.map((x) =>
            isThis(x)
              ? { ...x, date: next.date, amount: round2(Math.abs(next.amount)), accountId: next.accountId || null }
              : x,
          );
      if (JSON.stringify(payments) === JSON.stringify(current)) continue;
      await updateDoc(ref, { payments });
      if (detach) detachedFrom.push(b.id);
      const paidBefore = current.reduce((s, x) => s + (x.amount || 0), 0) + 0.005 >= bill.amount;
      const paidAfter = payments.reduce((s, x) => s + (x.amount || 0), 0) + 0.005 >= bill.amount;
      if (paidBefore !== paidAfter) {
        await setRidesBillState(bill.ownerId, b.id, paidAfter ? "paid" : "unpaid").catch(() => {});
      }
    } catch {
      /* título apagado ou sem permissão: segue */
    }
  }
  return detachedFrom;
}

/**
 * Regrava os pagamentos dos títulos que `change` altera (`change` devolve os
 * pagamentos novos, ou null quando o título não muda). Devolve quantos
 * títulos mudaram. Falhas são ignoradas: o lançamento é o que importa.
 */
async function syncBillPayments(
  ownerId: string,
  change: (payments: BillPayment[]) => BillPayment[] | null,
): Promise<number> {
  let all: Bill[];
  try {
    all = await liveList<Bill>(COLLECTIONS.bills, ownerId);
  } catch {
    return 0;
  }
  let changed = 0;
  for (const b of all) {
    if (!b.id || !change(b.payments ?? [])) continue;
    try {
      // Relê o título: grava sobre o que está no banco agora, não sobre a cópia da tela.
      const ref = doc(db, COLLECTIONS.bills, b.id);
      const snap = await getDoc(ref);
      if (!snap.exists()) continue;
      const payments = change((snap.data() as Bill).payments ?? []);
      if (!payments) continue;
      await updateDoc(ref, { payments });
      changed++;
    } catch {
      /* título apagado ou sem permissão: segue */
    }
  }
  return changed;
}

/**
 * Baixas de títulos feitas com lançamentos que mudaram de dia (comuns ou
 * vinculadas) levam a nova data: o título mostra o mesmo dia de pagamento
 * que Lançamentos. `txDates`: id do lançamento → nova data.
 */
async function syncPaymentDates(ownerId: string, txDates: Map<string, string>): Promise<number> {
  if (txDates.size === 0) return 0;
  return syncBillPayments(ownerId, (p) => paymentsWithNewDates(p, txDates));
}

export interface TransactionInput {
  date: string; // ISO YYYY-MM-DD
  amount: number; // positive; direction comes from `type`
  type: TransactionType;
  description: string;
  accountId: string;
  transferAccountId?: string | null;
  categoryId?: string | null;
  costCenterId?: string | null;
  contactId?: string | null;
  notes?: string;
  /**
   * Taxa da conta (ex.: Depix) decidida no formulário. `amount` = valor
   * LANÇADO (bruto); a taxa vira um lançamento de despesa à parte.
   * `learn`: o usuário corrigiu a taxa → o novo percentual vira o da conta.
   * Ausente (undefined) numa edição = não mexe na taxa já vinculada.
   */
  fee?: { accountId: string; amount: number; learn?: boolean } | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

async function loadAccount(id: string): Promise<Account | null> {
  const snap = await getDoc(doc(db, COLLECTIONS.accounts, id));
  return snap.exists() ? ({ id: snap.id, ...(snap.data() as object) } as Account) : null;
}

/** Grava o percentual aprendido na conta (quando o usuário corrigiu a taxa). */
async function learnFee(account: Account, gross: number, fee: number): Promise<void> {
  if (!account.fee) return;
  const percent = learnedPercent(gross, fee, account.fee.fixed ?? 0);
  if (Math.abs(percent - (account.fee.percent ?? 0)) < 0.00005) return;
  await updateDoc(doc(db, COLLECTIONS.accounts, account.id!), {
    fee: { ...account.fee, percent, updatedAt: Date.now() },
  });
}

/** Contas do dono (para as regras vinculadas). */
async function loadAccounts(ownerId: string): Promise<Account[]> {
  const snap = await getDocs(query(collection(db, COLLECTIONS.accounts), where("ownerId", "==", ownerId)));
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as object) }) as Account);
}

/**
 * Regras vinculadas: usar uma conta gera despesas em OUTRAS contas (ex.:
 * Depix → L-BTC). Cria um lançamento por regra, ligado ao principal, e
 * devolve os ids. `gross` = valor lançado (bruto) da operação.
 */
async function createLinkedFees(
  ownerId: string,
  mainId: string,
  type: TransactionType,
  accountId: string,
  transferAccountId: string | null | undefined,
  gross: number,
  date: string,
  description: string,
): Promise<string[]> {
  const accounts = await loadAccounts(ownerId);
  const charges = linkedChargesFor(type, accountId, transferAccountId, gross, accounts);
  const ids: string[] = [];
  for (const ch of charges) {
    const rec = buildLinkedFeeRecord(ownerId, mainId, ch, date, description);
    if (!rec) continue;
    ids.push((await addDoc(collection(db, COLLECTIONS.transactions), rec)).id);
  }
  return ids;
}

async function deleteLinkedFees(ids: string[] | null | undefined): Promise<void> {
  for (const id of ids ?? []) await deleteDoc(doc(db, COLLECTIONS.transactions, id)).catch(() => {});
}

/**
 * Cria (ou atualiza) o lançamento da taxa ligado a `mainId` e devolve os
 * campos de taxa do principal. Usado na criação e na edição pelo formulário.
 */
async function applyFee(
  ownerId: string,
  mainId: string,
  input: TransactionInput,
  existingFeeId: string | null,
): Promise<Partial<Transaction>> {
  const fee = input.fee!;
  const account = await loadAccount(fee.accountId);
  if (!account) throw new Error("Conta da taxa não encontrada.");
  const gross = Math.abs(input.amount);
  const feeRec = buildFeeRecord(ownerId, account, fee.amount, input.date, input.description, mainId);
  let feeId = existingFeeId;
  if (feeId) {
    const { createdAt: _c, ...patch } = feeRec;
    void _c;
    await updateDoc(doc(db, COLLECTIONS.transactions, feeId), patch as Record<string, unknown>);
  } else {
    feeId = (await addDoc(collection(db, COLLECTIONS.transactions), feeRec)).id;
  }
  if (fee.learn) await learnFee(account, gross, fee.amount);
  return {
    amount: mainAmount(input.type, gross, fee.amount, fee.accountId === input.accountId),
    feeTransactionId: feeId,
    feeAmount: round2(fee.amount),
    feeGross: round2(gross),
  };
}

// A baixa de título vira lançamento com o mesmo formato no navegador e no
// servidor (robô do Telegram): a montagem mora em lib/ledger/records.
export { buildBillPaymentTransaction };

/** Create a manual transaction. Returns its id. */
export async function createTransaction(
  ownerId: string,
  input: TransactionInput,
): Promise<string> {
  const now = Date.now();
  const ref = await addDoc(collection(db, COLLECTIONS.transactions), buildManualRecord(ownerId, input, now));
  if (input.fee && input.fee.amount > 0) {
    try {
      const patch = await applyFee(ownerId, ref.id, input, null);
      await updateDoc(ref, patch as Record<string, unknown>);
    } catch (err) {
      // Sem taxa gravada, o principal também não fica (nada pela metade).
      await deleteDoc(ref).catch(() => {});
      throw err;
    }
  }
  // Regras vinculadas (gasto em outra conta): sempre pela configuração.
  try {
    const linked = await createLinkedFees(
      ownerId, ref.id, input.type, input.accountId, input.transferAccountId, Math.abs(input.amount), input.date, input.description,
    );
    if (linked.length > 0) await updateDoc(ref, { linkedFeeTransactionIds: linked });
  } catch {
    /* sem regras ou falha ao ler contas: o lançamento fica sem vinculados */
  }
  await appendAudit({
    ownerId,
    action: "manual_create",
    details: { id: ref.id, description: input.description, amount: input.amount },
    at: now,
  });
  return ref.id;
}

/** Update an existing transaction (recomputes the dedup hash). */
export async function updateTransaction(
  ownerId: string,
  id: string,
  input: TransactionInput,
): Promise<void> {
  const now = Date.now();
  const record = buildManualRecord(ownerId, input, now);
  // Keep the original createdAt; only content fields change.
  const { createdAt: _omit, ...patch } = record;
  void _omit;
  const ref = doc(db, COLLECTIONS.transactions, id);
  const before = await getDoc(ref);
  const old = before.exists() ? (before.data() as Transaction) : null;
  const oldFeeId = old?.feeTransactionId ?? null;
  const feePatch: Partial<Transaction> = {};

  if (input.fee !== undefined) {
    // O formulário decidiu a taxa: cria/atualiza ou remove o lançamento dela.
    if (input.fee && input.fee.amount > 0) {
      Object.assign(feePatch, await applyFee(ownerId, id, input, oldFeeId));
    } else {
      if (oldFeeId) await deleteDoc(doc(db, COLLECTIONS.transactions, oldFeeId)).catch(() => {});
      Object.assign(feePatch, { feeTransactionId: null, feeAmount: null, feeGross: null });
    }
  } else if (oldFeeId) {
    // Edição rápida (sem o campo de taxa): a taxa continua; só acompanha
    // data e descrição, e o valor lançado é recalculado.
    const feeAcc = old?.feeAmount ?? 0;
    const feeSnap = await getDoc(doc(db, COLLECTIONS.transactions, oldFeeId));
    if (feeSnap.exists()) {
      const feeTx = feeSnap.data() as Transaction;
      const accName = feeTx.description.replace(/^Taxa\s+/, "").split(" — ")[0];
      await updateDoc(doc(db, COLLECTIONS.transactions, oldFeeId), {
        date: input.date,
        description: `Taxa ${accName}${input.description ? ` — ${input.description}` : ""}`,
      });
      const onSource = input.type === "transfer" && feeTx.accountId === input.accountId;
      feePatch.feeGross = round2(Math.abs(input.amount) + (onSource ? feeAcc : 0));
    }
  } else if (old?.feeOfId) {
    // Editando o próprio lançamento de taxa: o principal guarda o novo valor.
    await updateDoc(doc(db, COLLECTIONS.transactions, old.feeOfId), {
      feeAmount: round2(Math.abs(input.amount)),
    }).catch(() => {});
  }

  // Regras vinculadas: recria quando valor, conta, tipo ou data mudam.
  const linkedPatch: Partial<Transaction> = {};
  if (old && !old.feeOfId) {
    const oldGross = old.feeGross ?? old.amount;
    const changed =
      Math.abs(oldGross - Math.abs(input.amount)) > 0.005 ||
      old.accountId !== input.accountId ||
      (old.transferAccountId ?? null) !== (input.transferAccountId ?? null) ||
      old.type !== input.type ||
      old.date !== input.date ||
      old.description !== input.description;
    if (changed || (old.linkedFeeTransactionIds?.length ?? 0) === 0) {
      await deleteLinkedFees(old.linkedFeeTransactionIds);
      try {
        linkedPatch.linkedFeeTransactionIds = await createLinkedFees(
          ownerId, id, input.type, input.accountId, input.transferAccountId, Math.abs(input.amount), input.date, input.description,
        );
      } catch {
        linkedPatch.linkedFeeTransactionIds = [];
      }
    }
  }

  await updateDoc(ref, {
    ...patch,
    ...(old?.feeOfId ? { feeOfId: old.feeOfId } : {}),
    // Baixa de título continua sendo baixa depois de editada (antes a edição
    // apagava essa marca e o lançamento parecia livre para outro título).
    ...(old?.billId ? { billId: old.billId, billPaymentId: old.billPaymentId ?? null } : {}),
    notes: input.notes?.trim() ?? null,
    ...feePatch,
    ...linkedPatch,
  });
  const detachedFrom = await syncLinkedPayments(ownerId, id, {
    date: input.date,
    amount: feePatch.amount ?? patch.amount,
    accountId: input.accountId,
    type: input.type,
  });
  if (old?.billId && detachedFrom.includes(old.billId)) {
    await updateDoc(ref, { billId: null, billPaymentId: null }).catch(() => {});
  }
  // Baixa comum feita com este lançamento: a data da baixa acompanha (as
  // vinculadas já foram acima, com valor e conta).
  if (old && old.date !== input.date) {
    await syncPaymentDates(ownerId, new Map([[id, input.date]]));
  }
  await appendAudit({
    ownerId,
    action: "manual_update",
    details: { id, description: input.description, amount: input.amount },
    at: now,
  });
}

/** Toggle the bank-reconciliation (cleared) flag on a transaction. */
export async function setReconciled(id: string, reconciled: boolean): Promise<void> {
  await updateDoc(doc(db, COLLECTIONS.transactions, id), { reconciled });
}

/**
 * Apply the same classification patch (categoria / centro de custo / contato)
 * to many transactions at once. Only the given fields change; one audit entry
 * records the batch.
 */
export async function bulkPatchTransactions(
  ownerId: string,
  ids: string[],
  patch: Partial<Pick<Transaction, "categoryId" | "costCenterId" | "contactId">>,
): Promise<void> {
  for (const id of ids) {
    await updateDoc(doc(db, COLLECTIONS.transactions, id), patch as Record<string, unknown>);
  }
  await appendAudit({
    ownerId,
    action: "manual_update",
    details: { bulk: true, count: ids.length, patch },
    at: Date.now(),
  });
}

/**
 * Muda a data de vários lançamentos de uma vez (edição em massa).
 *
 * Só a data muda. O dedupHash fica como está de propósito: ele identifica a
 * linha do extrato de onde o lançamento veio, e reimportar o mesmo extrato
 * não pode duplicar o que só mudou de dia. Vão junto para a nova data a taxa
 * da conta e os gastos das regras vinculadas gerados pelo lançamento, e a
 * baixa do título feita com ele. As datas antigas ficam na auditoria.
 *
 * `all`: os lançamentos carregados na tela, para achar taxas e vinculados sem
 * ler um a um. Grava em lotes de até 400 (rápido mesmo com milhares).
 */
export async function bulkSetTransactionDate(
  ownerId: string,
  ids: string[],
  date: string,
  all: Transaction[],
): Promise<{ updated: number; unchanged: number; bills: number }> {
  const plan = planDateChange(all, ids, date);
  const writes = [...plan.writes];
  for (let i = 0; i < writes.length; i += 400) {
    const batch = writeBatch(db);
    for (const [id, d] of writes.slice(i, i + 400)) {
      batch.update(doc(db, COLLECTIONS.transactions, id), { date: d });
    }
    await batch.commit();
  }
  const bills = await syncPaymentDates(ownerId, plan.writes);
  if (plan.before.length > 0) {
    await appendAudit({
      ownerId,
      action: "manual_update",
      details: { bulk: true, count: plan.before.length, patch: { date }, before: plan.before, bills },
      at: Date.now(),
    });
  }
  return { updated: plan.before.length, unchanged: plan.unchanged, bills };
}

export interface AccountChangeResult {
  /** Lançamentos que foram para a nova conta. */
  moved: number;
  /** Escolhidos que ficaram onde estavam, por motivo. */
  kept: Record<KeepReason, number>;
  /** Movidos que estavam conciliados e voltaram a pendentes. */
  unreconciled: number;
  /** Taxas e gastos vinculados apagados (conta antiga) e criados (nova). */
  feesRemoved: number;
  feesCreated: number;
  /** Títulos cuja baixa passou a mostrar a nova conta. */
  bills: number;
}

/**
 * Leva vários lançamentos para outra conta de uma vez (edição em massa).
 *
 * Cada um fica como se tivesse sido feito direto na nova conta: a taxa e os
 * gastos vinculados da conta antiga saem e os da nova conta entram, pela
 * configuração dela; a baixa do título feita com ele passa a mostrar a nova
 * conta; e o que estava conciliado volta a pendente. Transferências, taxas
 * automáticas e movimentos do extrato do banco ficam onde estão (regras em
 * lib/transactions/account-change). O dedupHash fica, como na troca de data.
 * As contas antigas vão para a auditoria.
 *
 * `all`: os lançamentos carregados na tela (com a data já nova, se a data
 * mudou no mesmo clique), para achar taxas e vinculados sem ler um a um.
 * Grava em lotes de até 400 operações; um lançamento e as taxas dele ficam
 * sempre no mesmo lote (nunca um sem o outro).
 */
export async function bulkSetTransactionAccount(
  ownerId: string,
  ids: string[],
  accountId: string,
  all: Transaction[],
): Promise<AccountChangeResult> {
  // Contas lidas agora: a taxa e as regras valem como estão configuradas hoje.
  const accounts = await loadAccounts(ownerId);
  if (!accounts.some((a) => a.id === accountId)) throw new Error("Conta de destino não encontrada.");
  const plan = planAccountChange(all, ids, accountId, accounts);
  const byId = new Map<string, Transaction>();
  for (const t of all) if (t.id) byId.set(t.id, t);

  const txRef = (id: string) => doc(db, COLLECTIONS.transactions, id);
  const newTxRef = () => doc(collection(db, COLLECTIONS.transactions));
  let batch = writeBatch(db);
  let ops = 0;
  let feesRemoved = 0;
  let feesCreated = 0;
  for (const m of plan.moves) {
    const t = byId.get(m.id)!;
    const size = 1 + m.drop.length + (m.fee ? 1 : 0) + m.linked.length;
    if (ops > 0 && ops + size > 400) {
      await batch.commit();
      batch = writeBatch(db);
      ops = 0;
    }
    const patch: Record<string, unknown> = { accountId };
    if (m.unreconcile) patch.reconciled = false;
    for (const f of m.drop) batch.delete(txRef(f));
    feesRemoved += m.drop.length;
    if (m.fee) {
      const ref = newTxRef();
      batch.set(ref, buildFeeRecord(ownerId, m.fee.account, m.fee.amount, t.date, t.description, m.id));
      Object.assign(patch, {
        feeTransactionId: ref.id,
        feeAmount: round2(m.fee.amount),
        feeGross: round2(m.fee.gross),
      });
      feesCreated++;
    } else if (t.feeTransactionId) {
      Object.assign(patch, { feeTransactionId: null, feeAmount: null, feeGross: null });
    }
    if (m.linked.length > 0 || (t.linkedFeeTransactionIds?.length ?? 0) > 0) {
      const linkedIds: string[] = [];
      for (const ch of m.linked) {
        const rec = buildLinkedFeeRecord(ownerId, m.id, ch, t.date, t.description);
        if (!rec) continue;
        const ref = newTxRef();
        batch.set(ref, rec);
        linkedIds.push(ref.id);
      }
      patch.linkedFeeTransactionIds = linkedIds;
      feesCreated += linkedIds.length;
    }
    batch.update(txRef(m.id), patch);
    ops += size;
  }
  if (ops > 0) await batch.commit();

  const txAccounts = new Map(plan.moves.map((m) => [m.id, accountId]));
  const bills =
    txAccounts.size > 0 ? await syncBillPayments(ownerId, (p) => paymentsWithNewAccounts(p, txAccounts)) : 0;
  const unreconciled = plan.moves.filter((m) => m.unreconcile).length;
  if (plan.moves.length > 0) {
    await appendAudit({
      ownerId,
      action: "manual_update",
      details: {
        bulk: true,
        count: plan.moves.length,
        patch: { accountId },
        before: plan.moves.map((m) => ({ id: m.id, accountId: m.from })),
        unreconciled,
        feesRemoved,
        feesCreated,
        bills,
      },
      at: Date.now(),
    });
  }
  return { moved: plan.moves.length, kept: plan.kept, unreconciled, feesRemoved, feesCreated, bills };
}

/** Delete a transaction. */
export async function removeTransaction(ownerId: string, id: string): Promise<void> {
  const now = Date.now();
  const ref = doc(db, COLLECTIONS.transactions, id);
  const snap = await getDoc(ref).catch(() => null);
  const t = snap?.exists() ? (snap.data() as Transaction) : null;
  // A taxa vai junto com o lançamento que a originou.
  if (t?.feeTransactionId) {
    await deleteDoc(doc(db, COLLECTIONS.transactions, t.feeTransactionId)).catch(() => {});
  }
  await deleteLinkedFees(t?.linkedFeeTransactionIds);
  // Excluindo só a taxa: o principal deixa de apontar para ela.
  if (t?.feeOfId) {
    await updateDoc(doc(db, COLLECTIONS.transactions, t.feeOfId), {
      feeTransactionId: null,
      feeAmount: null,
      feeGross: null,
    }).catch(() => {});
  }
  // Lançamento abatido em algum título: o título volta a ter esse valor em aberto.
  await syncLinkedPayments(ownerId, id, null);
  await deleteDoc(ref);
  await appendAudit({ ownerId, action: "manual_delete", details: { id }, at: now });
}

/**
 * Taxa da conta num lançamento já criado fora do formulário (baixa de
 * título): se a conta cobra taxa neste tipo de operação, cria o lançamento
 * da taxa e liga os dois. Sem `override`, usa o percentual/fixo da conta;
 * com `override`, usa o valor que o usuário decidiu na tela e, se `learn`,
 * grava o novo percentual na conta. Devolve a taxa (0 quando não se aplica).
 */
export async function applyAccountFeeToTransaction(
  mainId: string,
  main: Transaction,
  override?: { amount: number; learn?: boolean },
): Promise<number> {
  if (!main.accountId) return 0;
  // Regras vinculadas (gasto em outra conta) valem mesmo sem taxa própria.
  try {
    const linked = await createLinkedFees(
      main.ownerId, mainId, main.type, main.accountId, main.transferAccountId, main.amount, main.date, main.description,
    );
    if (linked.length > 0) await updateDoc(doc(db, COLLECTIONS.transactions, mainId), { linkedFeeTransactionIds: linked });
  } catch {
    /* sem regras: segue */
  }
  const account = await loadAccount(main.accountId);
  if (!account?.fee || !feeApplies(account.fee, main.type)) return 0;
  const fee = override ? round2(Math.max(0, override.amount)) : computeFee(main.amount, account.fee);
  if (fee <= 0) return 0;
  if (override?.learn) await learnFee(account, main.amount, fee);
  const feeRef = await addDoc(
    collection(db, COLLECTIONS.transactions),
    buildFeeRecord(main.ownerId, account, fee, main.date, main.description, mainId),
  );
  await updateDoc(doc(db, COLLECTIONS.transactions, mainId), {
    feeTransactionId: feeRef.id,
    feeAmount: fee,
    feeGross: round2(main.amount),
  });
  return fee;
}

/** Apaga um lançamento e a taxa ligada a ele (sem auditoria; uso interno). */
export async function deleteTransactionWithFee(id: string): Promise<void> {
  const ref = doc(db, COLLECTIONS.transactions, id);
  const snap = await getDoc(ref).catch(() => null);
  const t = snap?.exists() ? (snap.data() as Transaction) : null;
  if (t?.feeTransactionId) await deleteDoc(doc(db, COLLECTIONS.transactions, t.feeTransactionId)).catch(() => {});
  await deleteLinkedFees(t?.linkedFeeTransactionIds);
  // Ex.: desfeita a baixa do semanal, o mensal que abatia esse recebimento
  // volta a cobrar o valor.
  if (t) await syncLinkedPayments(t.ownerId, id, null);
  await deleteDoc(ref);
}
