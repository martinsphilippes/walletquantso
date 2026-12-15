// WalletQuantso — gravações pedidas pelo Telegram (server-only, Admin SDK).
//
// Espelha no servidor o que as telas fazem pelo navegador
// (services/transactions e services/bills), com as MESMAS regras:
//   • lançamento novo → taxa da conta (ex.: Depix) e gastos vinculados
//     (ex.: L-BTC) viram lançamentos à parte, ligados ao principal;
//   • baixa de título → cria o lançamento da baixa, registra o pagamento no
//     título (parcial ou quitando) e marca as corridas do motorista;
//   • desfazer → apaga o que foi criado e devolve o título ao que era.
//
// Diferença para o navegador: aqui cada gravação é ATÔMICA (lote/transação
// do Firestore) — ou grava tudo, ou nada. Os registros são montados pelas
// mesmas funções puras (lib/ledger/records), então o formato é idêntico.

import { getAdminDb } from "./firebase-admin";
import { computeFee, feeAccountFor, feeApplies, linkedChargesFor, mainAmount } from "@/lib/fees/fee";
import {
  buildBillPaymentTransaction,
  buildFeeRecord,
  buildLinkedFeeRecord,
  buildManualRecord,
  type ManualRecordInput,
} from "@/lib/ledger/records";
import { remaining } from "@/lib/bills/status";
import type { Account, AuditEntry, Bill, BillPayment, Transaction } from "@/types";

const round2 = (n: number) => Math.round(n * 100) / 100;
const TX = "transactions";
const BILLS = "bills";

/** Registro de auditoria (append-only) de uma ação vinda do Telegram. */
export async function audit(
  ownerId: string,
  action: AuditEntry["action"],
  details: Record<string, unknown>,
): Promise<void> {
  const entry: Omit<AuditEntry, "id"> = { ownerId, action, details: { via: "telegram", ...details }, at: Date.now() };
  await getAdminDb().collection("auditLog").add(entry);
}

// ── Lançamento novo ────────────────────────────────────────────────────────

export interface EntryOutcome {
  txId: string;
  /** Taxa da conta lançada junto (0 = sem taxa). */
  fee: number;
  /** Gastos gerados em outras contas por regras vinculadas. */
  linked: Array<{ accountId: string; amount: number }>;
}

/**
 * Cria uma despesa/receita com a taxa da conta e os gastos vinculados, tudo
 * num lote só. A taxa é a da configuração da conta (o mesmo cálculo que a
 * tela faz quando o usuário não mexe no campo).
 */
export async function createEntry(
  ownerId: string,
  input: ManualRecordInput,
  accounts: Account[],
  /**
   * Id fixo do lançamento (derivado do rascunho). Se a confirmação for
   * repetida — toque duplo, reentrega do Telegram, queda no meio — a segunda
   * gravação encontra o lançamento já criado e não duplica.
   */
  mainId: string,
): Promise<EntryOutcome> {
  const db = getAdminDb();
  const now = Date.now();
  const gross = Math.abs(input.amount);
  const mainRef = db.collection(TX).doc(mainId);
  const existing = await mainRef.get();
  if (existing.exists) {
    const t = existing.data() as Transaction;
    return { txId: mainId, fee: t.feeAmount ?? 0, linked: [] };
  }
  const record = buildManualRecord(ownerId, input, now);
  const batch = db.batch();

  let fee = 0;
  const target = feeAccountFor(input.type, input.accountId, input.transferAccountId ?? null, accounts);
  if (target?.account.fee) {
    fee = computeFee(gross, target.account.fee);
    if (fee > 0) {
      const feeRef = db.collection(TX).doc();
      batch.set(feeRef, buildFeeRecord(ownerId, target.account, fee, input.date, input.description, mainRef.id));
      record.amount = mainAmount(input.type, gross, fee, target.account.id === input.accountId);
      record.feeTransactionId = feeRef.id;
      record.feeAmount = round2(fee);
      record.feeGross = round2(gross);
    }
  }

  const linked: EntryOutcome["linked"] = [];
  const linkedIds: string[] = [];
  for (const ch of linkedChargesFor(input.type, input.accountId, input.transferAccountId ?? null, gross, accounts)) {
    const rec = buildLinkedFeeRecord(ownerId, mainRef.id, ch, input.date, input.description);
    if (!rec) continue;
    const ref = db.collection(TX).doc();
    batch.set(ref, rec);
    linkedIds.push(ref.id);
    linked.push({ accountId: rec.accountId, amount: rec.amount });
  }
  if (linkedIds.length > 0) record.linkedFeeTransactionIds = linkedIds;

  // create (e não set): se outra confirmação gravou neste meio-tempo, falha
  // inteira em vez de sobrescrever.
  batch.create(mainRef, record);
  batch.set(db.collection("auditLog").doc(), {
    ownerId,
    action: "manual_create",
    details: { via: "telegram", id: mainRef.id, description: input.description, amount: input.amount },
    at: now,
  } satisfies Omit<AuditEntry, "id">);
  await batch.commit();
  return { txId: mainRef.id, fee, linked };
}

/**
 * Baixas vinculadas (um lançamento que JÁ existia abatido num título) que
 * apontam para `txId` deixam de existir quando o lançamento é apagado: o
 * título volta a ter esse valor em aberto. `bills` = títulos do dono,
 * recém-lidos, só para saber quais conferir.
 */
async function detachLinkedPayments(ownerId: string, txId: string, bills: Bill[]): Promise<void> {
  const db = getAdminDb();
  const isThis = (p: BillPayment) => !!p.linked && p.transactionId === txId;
  for (const b of bills) {
    if (!b.id || !(b.payments ?? []).some(isThis)) continue;
    const ref = db.collection(BILLS).doc(b.id);
    const reopened = await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      if (!snap.exists) return false;
      const bill = snap.data() as Bill;
      const current = bill.payments ?? [];
      if (!current.some(isThis)) return false;
      const payments = current.filter((p) => !isThis(p));
      t.update(ref, { payments });
      const paidBefore = current.reduce((s, p) => s + (p.amount || 0), 0) + 0.005 >= bill.amount;
      const paidAfter = payments.reduce((s, p) => s + (p.amount || 0), 0) + 0.005 >= bill.amount;
      return paidBefore && !paidAfter;
    });
    if (reopened) await setRidesBillState(ownerId, b.id, "unpaid").catch(() => {});
  }
}

/** Apaga um lançamento com a taxa e os gastos vinculados que nasceram dele. */
async function deleteWithFees(ownerId: string, txId: string, bills: Bill[]): Promise<boolean> {
  const db = getAdminDb();
  const ref = db.collection(TX).doc(txId);
  const snap = await ref.get();
  if (!snap.exists) return false;
  const t = snap.data() as Transaction;
  if (t.ownerId !== ownerId) return false;
  const batch = db.batch();
  if (t.feeTransactionId) batch.delete(db.collection(TX).doc(t.feeTransactionId));
  for (const id of t.linkedFeeTransactionIds ?? []) batch.delete(db.collection(TX).doc(id));
  batch.delete(ref);
  await batch.commit();
  await detachLinkedPayments(ownerId, txId, bills);
  return true;
}

/** Desfaz um lançamento criado pelo Telegram. false = já não existia. */
export async function removeEntry(ownerId: string, txId: string, bills: Bill[]): Promise<boolean> {
  const done = await deleteWithFees(ownerId, txId, bills);
  if (done) await audit(ownerId, "manual_delete", { id: txId });
  return done;
}

// ── Baixa de título ────────────────────────────────────────────────────────

/** Título de motorista quitado/reaberto → reflete nos lançamentos de corrida. */
async function setRidesBillState(ownerId: string, billId: string, state: "paid" | "unpaid"): Promise<void> {
  const db = getAdminDb();
  const snap = await db.collection("rides").where("ownerId", "==", ownerId).where("billId", "==", billId).get();
  if (snap.empty) return;
  const batch = db.batch();
  for (const d of snap.docs) batch.update(d.ref, { paidAt: state === "paid" ? Date.now() : null });
  await batch.commit();
}

export interface SettleRequest {
  /** Data da baixa (ISO). */
  date: string;
  /** Valor digitado; null = o que estiver em aberto na hora de gravar. */
  amount: number | null;
  accountId: string;
  /** Fecha o título pelo total pago (true) ou mantém o resto em aberto. */
  settle: boolean;
}

export type SettleOutcome =
  | {
      status: "done";
      billId: string;
      description: string;
      paymentId: string;
      txId: string;
      amount: number;
      date: string;
      accountId: string;
      /** Ficou em aberto depois da baixa. */
      left: number;
      /** Valor do título antes e depois (quitar pode fechar por outro valor). */
      prevAmount: number;
      newAmount: number;
      fee: number;
    }
  | { status: "skipped"; billId: string; description: string; reason: string };

/**
 * Dá baixa num título: cria o lançamento e registra o pagamento no título
 * na MESMA transação, relendo o título na hora — se ele foi pago por outro
 * caminho entre o resumo e a confirmação, é pulado (nunca paga duas vezes).
 *
 * `key` identifica o pedido (o rascunho): o pagamento e o lançamento têm id
 * derivado dele. Se a confirmação se repetir — toque duplo, reentrega do
 * Telegram, queda do servidor no meio — a segunda vez reconhece a baixa já
 * feita em vez de pagar de novo (importa na baixa parcial, em que o título
 * continua em aberto e seria pago outra vez).
 */
export async function settleBill(
  ownerId: string,
  billId: string,
  req: SettleRequest,
  accounts: Account[],
  key: string,
): Promise<SettleOutcome> {
  const db = getAdminDb();
  const billRef = db.collection(BILLS).doc(billId);
  const txRef = db.collection(TX).doc(`tg${key}-${billId}`);
  const paymentId = `tg-${key}`;

  type Written = {
    record: Transaction;
    amount: number;
    date: string;
    accountId: string;
    description: string;
    prevAmount: number;
    newAmount: number;
    left: number;
    /** Já tinha sido gravada por uma confirmação anterior deste pedido. */
    repeated: boolean;
  };
  type Skipped = { skipped: string; description: string };

  const result = await db.runTransaction(async (t): Promise<Written | Skipped> => {
    const snap = await t.get(billRef);
    if (!snap.exists) return { skipped: "título excluído", description: "Título" };
    const bill = { ...(snap.data() as Bill), id: billId };
    if (bill.ownerId !== ownerId) return { skipped: "título de outro dono", description: "Título" };

    const prior = (bill.payments ?? []).find((p) => p.id === paymentId);
    if (prior) {
      const txSnap = await t.get(txRef);
      const record = txSnap.exists
        ? (txSnap.data() as Transaction)
        : buildBillPaymentTransaction(bill, prior);
      if (!txSnap.exists) t.set(txRef, record);
      return {
        record,
        amount: prior.amount,
        date: prior.date,
        accountId: prior.accountId ?? req.accountId,
        description: bill.description,
        // O valor original não é mais conhecido: o Desfazer só tira o pagamento.
        prevAmount: bill.amount,
        newAmount: bill.amount,
        left: remaining(bill),
        repeated: true,
      };
    }

    const open = remaining(bill);
    if (open <= 0) return { skipped: "já estava quitado", description: bill.description };

    const amount = round2(req.amount ?? open);
    if (!(amount > 0)) return { skipped: "valor inválido", description: bill.description };
    const payment: BillPayment = { id: paymentId, date: req.date, amount, accountId: req.accountId };
    const record = buildBillPaymentTransaction(bill, payment);
    t.set(txRef, record);

    const payments = [...(bill.payments ?? []), { ...payment, transactionId: txRef.id }];
    const totalPaid = payments.reduce((s, p) => s + (p.amount || 0), 0);
    // "Quitar": fecha o título pelo valor realmente pago (pode ser diferente
    // do original), igual à tela de contas a pagar.
    const newAmount = req.settle ? round2(totalPaid) : bill.amount;
    t.update(billRef, req.settle ? { payments, amount: newAmount } : { payments });
    return {
      record,
      amount,
      date: req.date,
      accountId: req.accountId,
      description: bill.description,
      prevAmount: bill.amount,
      newAmount,
      left: Math.max(0, round2(newAmount - totalPaid)),
      repeated: false,
    };
  });

  if ("skipped" in result) {
    return { status: "skipped", billId, description: result.description, reason: result.skipped };
  }

  // Taxa da conta e gastos vinculados: como na tela, a baixa vale mesmo que
  // esta parte falhe (a taxa pode ser lançada depois). Numa repetição, só
  // lança o que a primeira vez não chegou a lançar.
  let fee = result.record.feeAmount ?? 0;
  const feesDone = !!result.record.feeTransactionId || (result.record.linkedFeeTransactionIds ?? []).length > 0;
  if (!(result.repeated && feesDone)) {
    try {
      fee = await applyAccountFee(txRef.id, result.record, accounts);
    } catch {
      fee = 0;
    }
  }
  if (result.left <= 0) await setRidesBillState(ownerId, billId, "paid").catch(() => {});

  return {
    status: "done",
    billId,
    description: result.description,
    paymentId,
    txId: txRef.id,
    amount: result.amount,
    date: result.date,
    accountId: result.accountId,
    left: result.left,
    prevAmount: result.prevAmount,
    newAmount: result.newAmount,
    fee,
  };
}

/**
 * Taxa da conta num lançamento já criado (a baixa): gastos vinculados e,
 * se a conta cobra neste tipo de operação, o lançamento da taxa.
 */
async function applyAccountFee(mainId: string, main: Transaction, accounts: Account[]): Promise<number> {
  if (!main.accountId) return 0;
  const db = getAdminDb();
  const batch = db.batch();
  const patch: Partial<Transaction> = {};

  const linkedIds: string[] = [];
  for (const ch of linkedChargesFor(main.type, main.accountId, main.transferAccountId, main.amount, accounts)) {
    const rec = buildLinkedFeeRecord(main.ownerId, mainId, ch, main.date, main.description);
    if (!rec) continue;
    const ref = db.collection(TX).doc();
    batch.set(ref, rec);
    linkedIds.push(ref.id);
  }
  if (linkedIds.length > 0) patch.linkedFeeTransactionIds = linkedIds;

  let fee = 0;
  const account = accounts.find((a) => a.id === main.accountId);
  if (account?.fee && feeApplies(account.fee, main.type)) {
    fee = computeFee(main.amount, account.fee);
    if (fee > 0) {
      const feeRef = db.collection(TX).doc();
      batch.set(feeRef, buildFeeRecord(main.ownerId, account, fee, main.date, main.description, mainId));
      patch.feeTransactionId = feeRef.id;
      patch.feeAmount = fee;
      patch.feeGross = round2(main.amount);
    }
  }
  if (Object.keys(patch).length === 0) return 0;
  batch.update(db.collection(TX).doc(mainId), patch as Record<string, unknown>);
  await batch.commit();
  return fee;
}

/**
 * Desfaz uma baixa feita pelo Telegram: tira o pagamento do título, apaga o
 * lançamento (com taxa) e, se a baixa tinha fechado o título por outro
 * valor, devolve o valor original — desde que ninguém o tenha mudado depois.
 * false = o pagamento já não estava no título.
 */
export async function undoSettle(
  ownerId: string,
  done: Extract<SettleOutcome, { status: "done" }>,
  bills: Bill[],
): Promise<boolean> {
  const db = getAdminDb();
  const billRef = db.collection(BILLS).doc(done.billId);
  const state = await db.runTransaction(async (t) => {
    const snap = await t.get(billRef);
    if (!snap.exists) return null;
    const bill = snap.data() as Bill;
    if (bill.ownerId !== ownerId) return null;
    const current = bill.payments ?? [];
    if (!current.some((p) => p.id === done.paymentId)) return null;
    const payments = current.filter((p) => p.id !== done.paymentId);
    const restore = done.prevAmount !== done.newAmount && round2(bill.amount) === round2(done.newAmount);
    const amount = restore ? done.prevAmount : bill.amount;
    t.update(billRef, restore ? { payments, amount } : { payments });
    const totalPaid = payments.reduce((s, p) => s + (p.amount || 0), 0);
    return { reopened: totalPaid + 0.005 < amount };
  });
  // O lançamento da baixa sai mesmo que o título já tenha sido mexido.
  await deleteWithFees(ownerId, done.txId, bills);
  if (!state) return false;
  if (state.reopened) await setRidesBillState(ownerId, done.billId, "unpaid").catch(() => {});
  return true;
}
