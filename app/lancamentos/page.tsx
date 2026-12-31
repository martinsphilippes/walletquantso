"use client";
import { PanelHead } from "@/components/PanelHead";

import { brl } from "@/lib/br/money";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadErrorMessage } from "@/lib/errors";
import { LoginGate } from "@/components/LoginGate";
import { useAuth } from "@/services/auth-context";
import { onListsChange } from "@/services/live-store";
import {
  listAccounts,
  listCategories,
  listContacts,
  listCostCenters,
  listTransactions,
} from "@/services/firestore";
import {
  createTransaction,
  updateTransaction,
  removeTransaction,
  bulkPatchTransactions,
  bulkSetTransactionDate,
  bulkSetTransactionAccount,
  type TransactionInput,
} from "@/services/transactions";
import { TransactionForm } from "@/components/TransactionForm";
import { StatementImageImport } from "@/components/StatementImageImport";
import { useColumnFilters, FilterRow, type ColFilterDef } from "@/components/ColumnFilter";
import { MultiSelect } from "@/components/MultiSelect";
import { computeFee, feeAccountFor, linkedChargesFor } from "@/lib/fees/fee";
import { useBulkSelect, SelectAllCheckbox, RowCheckbox, BulkBar } from "@/components/BulkSelect";
import { FilterField } from "@/components/FilterField";
import { todayBr, daysAgoBr, monthRangeBr } from "@/lib/br/date";
import { loadPeriod, savePreset, saveCustomPeriod } from "@/lib/period-presets";
import { effectiveCostCenterId } from "@/lib/categories/tree";
import { describeKept, keptCount, planAccountChange } from "@/lib/transactions/account-change";
import { DatePicker } from "@/components/DatePicker";
import { maskBrAmount, parseBrCurrency } from "@/lib/br/parse";
import { transactionsToCsv } from "@/lib/export/csv";
import { downloadText } from "@/lib/export/download";
import { filterTransactions, type DashboardFilters } from "@/lib/dashboard/filter";
import { computeOverview } from "@/lib/dashboard/overview";
import { computeCashBalances } from "@/lib/dashboard/cash";
import { listBills } from "@/services/bills";
import { OverviewCards, CashBalancesPanel } from "@/components/OverviewStats";
import type {
  Account,
  Bill,
  Category,
  Contact,
  CostCenter,
  Transaction,
  TransactionType,
} from "@/types";
import { SelectBox } from "@/components/SelectBox";

const TYPE_LABELS: Record<TransactionType, string> = {
  income: "Receita",
  expense: "Despesa",
  transfer: "Transferência",
};


/** Rótulo e campo da edição em massa: quebram de linha juntos, nunca separados. */
function BulkField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: "0.6rem" }}>
      <span>{label}</span>
      {children}
    </span>
  );
}

export default function LancamentosPage() {
  return (
    <>
      <h1>Lançamentos</h1>
      <LoginGate>
        <Lancamentos />
      </LoginGate>
    </>
  );
}

function Lancamentos() {
  const { user } = useAuth();
  const [txs, setTxs] = useState<Transaction[] | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [costCenters, setCostCenters] = useState<CostCenter[]>([]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  // Títulos em aberto entram nos indicadores do topo (a pagar/receber,
  // projetado, vencido, pendentes) e nos saldos de caixa — como no Dashboard.
  const [payables, setPayables] = useState<Bill[]>([]);
  const [receivables, setReceivables] = useState<Bill[]>([]);
  const [error, setError] = useState("");
  const [filters, setFilters] = useState<DashboardFilters>({});

  // A última escolha de período fica gravada e volta aplicada na próxima
  // visita ("Este mês" reabre no mês corrente; datas manuais voltam exatas).
  useEffect(() => {
    const p = loadPeriod("wq.lanc.period");
    if (p && (p.from || p.to)) {
      setFilters((prev) => ({ ...prev, from: p.from || undefined, to: p.to || undefined }));
    }
  }, []);
  const [form, setForm] = useState<
    | { mode: "new" }
    | { mode: "edit"; tx: Transaction }
    | { mode: "clone"; tx: Transaction }
    | null
  >(null);
  const [saving, setSaving] = useState(false);
  const [printOpen, setPrintOpen] = useState(false);

  const load = useCallback(async () => {
    if (!user) return;
    setError("");
    try {
      const [t, a, c, cc, ct, pay, rec] = await Promise.all([
        listTransactions(user.uid),
        listAccounts(user.uid),
        listCategories(user.uid),
        listCostCenters(user.uid),
        listContacts(user.uid),
        listBills(user.uid, "payable"),
        listBills(user.uid, "receivable"),
      ]);
      setTxs(t);
      setAccounts(a);
      setCategories(c);
      cc.sort((x, y) => x.name.localeCompare(y.name, "pt-BR"));
      ct.sort((x, y) => x.name.localeCompare(y.name, "pt-BR"));
      setCostCenters(cc);
      setContacts(ct);
      setPayables(pay);
      setReceivables(rec);
    } catch (err) {
      setError(`Falha ao carregar: ${loadErrorMessage(err)}`);
      setTxs([]);
    }
  }, [user]);

  useEffect(() => {
    load();
  }, [load]);

  // Recarrega sozinho quando os dados mudam em outro aparelho/tela.
  useEffect(() => onListsChange(() => { void load(); }), [load]);

  const accountName = useMemo(
    () => new Map(accounts.map((x) => [x.id!, x.name])),
    [accounts],
  );
  const categoryName = useMemo(
    () => new Map(categories.map((x) => [x.id!, x.name])),
    [categories],
  );
  const costCenterName = useMemo(
    () => new Map(costCenters.map((x) => [x.id!, x.name])),
    [costCenters],
  );
  const contactName = useMemo(
    () => new Map(contacts.map((x) => [x.id!, x.name])),
    [contacts],
  );
  const catById = useMemo(
    () => new Map(categories.filter((c) => c.id).map((c) => [c.id as string, c])),
    [categories],
  );
  // Hierarquia: categoria principal e subcategoria são campos separados.
  const mainCategories = useMemo(() => categories.filter((c) => !c.parentId), [categories]);
  const subsOf = (mainId: string) =>
    mainId ? categories.filter((c) => c.parentId === mainId) : [];
  // Com Tipo ativo, só categorias daquele tipo; com Centro ativo, só as dele.
  const filterMains = mainCategories.filter(
    (c) =>
      (!filters.type || c.kind === filters.type) &&
      (!filters.costCenterId || (c.costCenterId ?? "") === filters.costCenterId),
  );

  // Categoria selecionada no filtro: derivada dos filtros ativos (o exato em
  // `categoryId` quando é uma sub; o grupo inteiro em `categoryIds` quando é
  // uma principal — inclui as subs dela).
  const fCatMain = filters.categoryId
    ? (catById.get(filters.categoryId)?.parentId ?? "")
    : (filters.categoryIds?.[0] ?? "");
  const pickFilterCategory = (id: string) => {
    if (!id) {
      set({ categoryId: undefined, categoryIds: undefined });
      return;
    }
    const group = [id, ...categories.filter((c) => c.parentId === id).map((c) => c.id!)];
    set({ categoryId: undefined, categoryIds: group });
  };

  const filtered = useMemo(
    () => (txs ? filterTransactions(txs, filters) : []),
    [txs, filters],
  );
  // Indicadores do topo (os mesmos do Dashboard) no período do filtro desta
  // tela; saldos de caixa não dependem de período.
  const overview = useMemo(
    () =>
      computeOverview(accounts, txs ?? [], payables, receivables, undefined, {
        from: filters.from || undefined,
        to: filters.to || undefined,
      }),
    [accounts, txs, payables, receivables, filters.from, filters.to],
  );
  const cash = useMemo(
    () => computeCashBalances(accounts, txs ?? [], payables, receivables),
    [accounts, txs, payables, receivables],
  );
  // Para mostrar, embaixo do valor, a taxa e os gastos vinculados (ex.: L-BTC)
  // que o lançamento gerou — são lançamentos à parte, achados pelo id.
  const txById = useMemo(
    () => new Map((txs ?? []).filter((t) => t.id).map((t) => [t.id as string, t])),
    [txs],
  );
  const linkedOf = (t: Transaction): Transaction[] =>
    (t.linkedFeeTransactionIds ?? []).map((id) => txById.get(id)).filter((l): l is Transaction => !!l);

  const set = (patch: Partial<DashboardFilters>) =>
    setFilters((prev) => ({ ...prev, ...patch }));

  const nameOfAccount = (id?: string | null) => (id ? (accountName.get(id) ?? id) : "—");
  const nameOf = (m: Map<string, string>, id?: string | null) =>
    id ? (m.get(id) ?? "—") : "—";

  // Inline per-column filters, layered on top of the filter panel above.
  const colDefs: ColFilterDef<Transaction>[] = [
    { key: "select", type: "none" },
    { key: "date", value: (t) => t.date.split("-").reverse().join("/") },
    { key: "description", value: (t) => t.description },
    { key: "type", type: "select", value: (t) => TYPE_LABELS[t.type] },
    // Categoria mostra sempre a principal; a subcategoria tem coluna própria.
    {
      key: "category",
      type: "select",
      value: (t) => {
        const c = t.categoryId ? catById.get(t.categoryId) : undefined;
        return c ? (c.parentId ? (categoryName.get(c.parentId) ?? "—") : c.name) : "—";
      },
    },
    {
      key: "subcategory",
      type: "select",
      value: (t) => {
        const c = t.categoryId ? catById.get(t.categoryId) : undefined;
        return c?.parentId ? c.name : "";
      },
    },
    { key: "center", type: "select", value: (t) => nameOf(costCenterName, t.costCenterId) },
    { key: "contact", type: "select", value: (t) => nameOf(contactName, t.contactId) },
    {
      key: "account",
      type: "select",
      value: (t) =>
        t.type === "transfer"
          ? `${nameOfAccount(t.accountId)} → ${nameOfAccount(t.transferAccountId)}`
          : nameOfAccount(t.accountId),
    },
    { key: "amount", value: (t) => brl(t.amount), align: "right" },
    { key: "actions", type: "none" },
  ];
  const cf = useColumnFilters(filtered, colDefs);
  const sel = useBulkSelect(cf.filtered, (t) => t.id);

  async function handleBulkDelete() {
    if (!user || sel.count === 0) return;
    setError("");
    try {
      for (const id of sel.selectedIds) await removeTransaction(user.uid, id);
      sel.clear();
      await load();
    } catch (err) {
      setError(`Falha ao excluir: ${(err as Error).message}`);
    }
  }

  // ── Edição em massa (data, conta, categoria e centro) — inline na barra ──
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkDate, setBulkDate] = useState(""); // "" = não alterar
  const [bulkAccount, setBulkAccount] = useState("");
  const [bulkCat, setBulkCat] = useState("");
  const [bulkSub, setBulkSub] = useState("");
  const [bulkCenter, setBulkCenter] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkMsg, setBulkMsg] = useState("");
  // Nova seleção começando: a mensagem do "Aplicar" anterior sai de cena.
  const prevSelCount = useRef(0);
  useEffect(() => {
    if (prevSelCount.current === 0 && sel.count > 0) setBulkMsg("");
    prevSelCount.current = sel.count;
  }, [sel.count]);

  // Só oferece categorias dos tipos presentes na seleção (receita/despesa).
  const bulkKinds = useMemo(() => {
    const ids = new Set(sel.selectedIds);
    const s = new Set<TransactionType>();
    for (const t of txs ?? []) if (t.id && ids.has(t.id)) s.add(t.type);
    return s;
  }, [txs, sel.selectedIds]);
  const bulkMains = mainCategories.filter(
    (c) => bulkKinds.size === 0 || bulkKinds.has(c.kind),
  );

  // Contas que podem receber os lançamentos: as ativas, em ordem alfabética.
  const bulkAccounts = useMemo(
    () => accounts.filter((a) => !a.archived).sort((x, y) => x.name.localeCompare(y.name, "pt-BR")),
    [accounts],
  );
  // Prévia da troca de conta (antes de aplicar): quantos vão, quantos ficam e por quê.
  const bulkAccountPlan = useMemo(
    () => (bulkAccount ? planAccountChange(txs ?? [], sel.selectedIds, bulkAccount, accounts) : null),
    [bulkAccount, txs, sel.selectedIds, accounts],
  );
  const bulkAccountPreview = useMemo(() => {
    if (!bulkAccountPlan) return "";
    const n = bulkAccountPlan.moves.length;
    const kept = keptCount(bulkAccountPlan.kept);
    const unrec = bulkAccountPlan.moves.filter((m) => m.unreconcile).length;
    const fees = bulkAccountPlan.moves.filter((m) => m.drop.length > 0 || m.fee || m.linked.length > 0).length;
    const parts = [`${n} ${n === 1 ? "vai" : "vão"} para ${accountName.get(bulkAccount) ?? "a conta"}`];
    if (kept > 0) parts.push(`${kept === 1 ? "fica" : "ficam"} ${kept}: ${describeKept(bulkAccountPlan.kept)}`);
    if (unrec > 0) parts.push(unrec === 1 ? "1 conciliado volta a pendente" : `${unrec} conciliados voltam a pendente`);
    if (fees > 0) parts.push(`${fees} com a taxa da conta refeita`);
    return parts.join(" · ");
  }, [bulkAccountPlan, bulkAccount, accountName]);

  function resetBulk() {
    setBulkDate("");
    setBulkAccount("");
    setBulkCat("");
    setBulkSub("");
    setBulkCenter("");
  }

  async function applyBulkEdit() {
    if (!user || sel.count === 0) return;
    if (!bulkDate && !bulkAccount && !bulkCat && !bulkCenter) {
      setBulkMsg("Escolha a data, a conta, a categoria e/ou o centro de custo a aplicar.");
      return;
    }
    const ids = sel.selectedIds;
    const byId = new Map((txs ?? []).map((t) => [t.id!, t]));

    // Grava a subcategoria quando escolhida; senão a categoria principal.
    // Categoria tem tipo (receita/despesa): aplica só onde o tipo combina.
    const chosenCat = bulkSub || bulkCat;
    const catValue = chosenCat === "__clear__" ? null : chosenCat || undefined;
    let catIds = ids;
    let skipped = 0;
    if (bulkCat && catValue) {
      const cat = categories.find((c) => c.id === catValue);
      if (cat) {
        catIds = ids.filter((id) => byId.get(id)?.type === cat.kind);
        skipped = ids.length - catIds.length;
      }
    }
    const centerValue = bulkCenter === "__clear__" ? null : bulkCenter || undefined;

    if (!bulkDate && !bulkAccount && !bulkCenter && bulkCat && catIds.length === 0) {
      setBulkMsg("Nenhum dos selecionados é compatível com essa categoria (tipo diferente).");
      return;
    }
    // Só a conta foi escolhida e nenhum pode ir para ela: explica, sem gravar nada.
    if (bulkAccountPlan && bulkAccountPlan.moves.length === 0 && !bulkDate && !bulkCat && !bulkCenter) {
      setBulkMsg(`Nenhum dos selecionados muda de conta: ${describeKept(bulkAccountPlan.kept)}.`);
      return;
    }

    setBulkBusy(true);
    setBulkMsg("");
    setError("");
    try {
      // A data vale para todos os escolhidos, de qualquer tipo.
      const dated = bulkDate ? await bulkSetTransactionDate(user.uid, ids, bulkDate, txs ?? []) : null;
      if (bulkCenter) {
        await bulkPatchTransactions(user.uid, ids, { costCenterId: centerValue ?? null });
      }
      if (bulkCat && catIds.length > 0) {
        await bulkPatchTransactions(user.uid, catIds, { categoryId: catValue ?? null });
      }
      // A conta por último: ela pode apagar taxas antigas que estejam entre os
      // escolhidos, e as taxas novas saem com a data já nova (se mudou agora).
      const picked = new Set(ids);
      const current = bulkDate
        ? (txs ?? []).map((t) => (t.id && picked.has(t.id) ? { ...t, date: bulkDate } : t))
        : (txs ?? []);
      const moved = bulkAccount ? await bulkSetTransactionAccount(user.uid, ids, bulkAccount, current) : null;

      const parts: string[] = [];
      const others = !!bulkDate || !!bulkCenter || (!!bulkCat && catIds.length > 0);
      if (others) parts.push(`${bulkDate || bulkCenter ? ids.length : catIds.length} lançamento(s) atualizado(s).`);
      if (skipped > 0) parts.push(`Categoria não aplicada em ${skipped} por tipo incompatível.`);
      if (dated && dated.bills > 0) parts.push(`A data de pagamento mudou junto em ${dated.bills} título(s).`);
      // Nova data fora do período filtrado: avisa por que eles sumiram da lista.
      if (bulkDate && ((!!filters.from && bulkDate < filters.from) || (!!filters.to && bulkDate > filters.to))) {
        parts.push(`${bulkDate.split("-").reverse().join("/")} está fora do período filtrado: eles saíram da lista.`);
      }
      if (moved) {
        const name = accountName.get(bulkAccount) ?? "a nova conta";
        if (moved.moved > 0) {
          parts.push(`${moved.moved} lançamento(s) movido(s) para ${name}.`);
          if (keptCount(moved.kept) > 0) parts.push(`Ficaram onde estavam: ${describeKept(moved.kept)}.`);
        } else {
          parts.push(`Nenhum mudou de conta: ${describeKept(moved.kept)}.`);
        }
        if (moved.unreconciled > 0) {
          parts.push(
            moved.unreconciled === 1
              ? "1 estava conciliado e voltou a pendente na nova conta."
              : `${moved.unreconciled} estavam conciliados e voltaram a pendentes na nova conta.`,
          );
        }
        if (moved.feesRemoved + moved.feesCreated > 0) {
          parts.push(`Taxas das contas refeitas: ${moved.feesRemoved} apagada(s), ${moved.feesCreated} criada(s).`);
        }
        if (moved.bills > 0) parts.push(`A baixa de ${moved.bills} título(s) passou para ${name}.`);
        // Filtro de conta que não inclui a nova conta: avisa por que eles sumiram.
        const accFilter = filters.accountIds ?? (filters.accountId ? [filters.accountId] : []);
        if (moved.moved > 0 && accFilter.length > 0 && !accFilter.includes(bulkAccount)) {
          parts.push(`O filtro de conta não inclui ${name}: eles saíram da lista.`);
        }
      }
      setBulkMsg(`✅ ${parts.join(" ")}`);
      sel.clear();
      setBulkOpen(false);
      resetBulk();
      await load();
    } catch (err) {
      setBulkMsg(`❌ Falha ao aplicar: ${(err as Error).message}`);
    } finally {
      setBulkBusy(false);
    }
  }

  function exportCsv() {
    const csv = transactionsToCsv(cf.filtered, {
      account: (id) => (id ? (accountName.get(id) ?? id) : ""),
      category: (id) => (id ? (categoryName.get(id) ?? "") : ""),
      costCenter: (id) => (id ? (costCenterName.get(id) ?? "") : ""),
      contact: (id) => (id ? (contactName.get(id) ?? "") : ""),
    });
    downloadText("walletquantso-lancamentos.csv", csv);
  }

  async function handleSubmit(input: TransactionInput) {
    if (!user) return;
    setSaving(true);
    setError("");
    try {
      if (form?.mode === "edit") {
        await updateTransaction(user.uid, form.tx.id!, input);
        setForm(null);
      } else if (form?.mode === "clone") {
        // Clone: create a brand-new lançamento from the copied data and close.
        await createTransaction(user.uid, input);
        setForm(null);
      } else {
        // Quick-entry: keep the form open so several lançamentos can be added
        // in a row (the form itself keeps the selected fields fixed).
        await createTransaction(user.uid, input);
      }
      await load();
    } catch (err) {
      setError(`Falha ao salvar: ${(err as Error).message}`);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(tx: Transaction) {
    if (!user || !tx.id) return;
    if (!confirm(`Excluir o lançamento "${tx.description || tx.date}"?`)) return;
    setError("");
    try {
      await removeTransaction(user.uid, tx.id);
      await load();
    } catch (err) {
      setError(`Falha ao excluir: ${(err as Error).message}`);
    }
  }

  // Edição: a taxa existente vem junto (ou nenhuma); clone recalcula pela conta.
  const txToInput = (t: Transaction, mode: "edit" | "clone" = "clone"): Partial<TransactionInput> => ({
    ...(mode === "edit"
      ? { fee: t.feeTransactionId ? { accountId: "", amount: t.feeAmount ?? 0 } : null }
      : {}),
    date: t.date,
    amount: t.feeGross ?? t.amount,
    type: t.type,
    description: t.description,
    accountId: t.accountId,
    transferAccountId: t.transferAccountId,
    categoryId: t.categoryId,
    costCenterId: t.costCenterId,
    contactId: t.contactId,
    notes: t.notes,
  });

  // ── Edição na própria lista (faixa compacta, como no Contas a pagar) ─────
  interface EditDraft {
    date: string;
    description: string;
    type: TransactionType;
    amount: string;
    accountId: string;
    transferAccountId: string;
    costCenterId: string;
    categoryId: string;
    subcategoryId: string;
    contactId: string;
    notes: string;
  }
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);

  function draftFromTx(t: Transaction, clone = false): EditDraft {
    const cat = t.categoryId ? catById.get(t.categoryId) : undefined;
    // Clonar parte do valor lançado (bruto); a taxa é recalculada pela conta.
    const base = clone ? (t.feeGross ?? t.amount) : t.amount;
    return {
      date: t.date,
      description: t.description,
      type: t.type,
      amount: base.toLocaleString("pt-BR", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
      accountId: t.accountId ?? "",
      transferAccountId: t.transferAccountId ?? "",
      costCenterId: t.costCenterId ?? "",
      categoryId: cat ? (cat.parentId ?? cat.id!) : "",
      subcategoryId: cat?.parentId ? cat.id! : "",
      contactId: t.contactId ?? "",
      notes: t.notes ?? "",
    };
  }

  const editMains = (d: EditDraft) =>
    mainCategories.filter(
      (c) =>
        c.kind === d.type &&
        (!d.costCenterId || (c.costCenterId ?? "") === d.costCenterId),
    );

  async function saveInline() {
    if (!editDraft || !form || form.mode === "new") return;
    const value = parseBrCurrency(editDraft.amount);
    if (value == null || value <= 0) {
      setError("Informe um valor válido.");
      return;
    }
    if (!editDraft.accountId) {
      setError("Escolha a conta.");
      return;
    }
    const isTransfer = editDraft.type === "transfer";
    // Clone = lançamento novo: aplica a taxa da conta (ex.: Depix) pela
    // configuração. Edição mantém a taxa que o lançamento já tinha.
    let fee: TransactionInput["fee"] = undefined;
    if (form.mode === "clone") {
      const target = feeAccountFor(
        editDraft.type,
        editDraft.accountId,
        isTransfer ? editDraft.transferAccountId : null,
        accounts,
      );
      const amountFee = target?.account.fee ? computeFee(value, target.account.fee) : 0;
      fee = target && amountFee > 0 ? { accountId: target.account.id!, amount: amountFee } : null;
    }
    await handleSubmit({
      fee,
      date: editDraft.date,
      amount: value,
      type: editDraft.type,
      description: editDraft.description.trim(),
      accountId: editDraft.accountId,
      transferAccountId: isTransfer ? editDraft.transferAccountId || null : null,
      categoryId: isTransfer ? null : (editDraft.subcategoryId || editDraft.categoryId) || null,
      costCenterId: isTransfer ? null : editDraft.costCenterId || null,
      contactId: editDraft.contactId || null,
      notes: editDraft.notes,
    });
  }

  const activeFilterCount = Object.values(filters).filter((v) => v).length;

  if (txs === null) {
    return (
      <div className="panel">
        <p className="muted">Carregando…</p>
      </div>
    );
  }

  return (
    <>
      {error && <p className="badge err">{error}</p>}

      {/* Indicadores e saldos de caixa (os mesmos do Dashboard), no período do filtro */}
      <OverviewCards overview={overview} />
      {(filters.from || filters.to) && (
        <p className="muted" style={{ margin: "-0.25rem 0 0", fontSize: "0.82rem" }}>
          Receitas/despesas realizadas <strong>no período do filtro</strong>; a pagar/receber e
          pendentes que <strong>vencem no período</strong>; saldo atual <strong>até a data final</strong>.
        </p>
      )}
      <CashBalancesPanel cash={cash} panelId="lanc-saldos" />

      {form?.mode === "new" ? (
        <TransactionForm
          accounts={accounts}
          categories={categories}
          costCenters={costCenters}
          contacts={contacts}
          submitLabel="Adicionar lançamento"
          busy={saving}
          quickEntry
          onSubmit={handleSubmit}
          onCancel={() => setForm(null)}
        />
      ) : (
        <p style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap", alignItems: "center" }}>
          <button onClick={() => setForm({ mode: "new" })} disabled={accounts.length === 0}>
            + Novo lançamento
          </button>
          {!printOpen && (
            <button onClick={() => setPrintOpen(true)} disabled={accounts.length === 0}>
              📷 Lançar de imagem
            </button>
          )}
          {accounts.length === 0 && (
            <span className="muted"> — crie uma conta primeiro em “Contas financeiras”.</span>
          )}
        </p>
      )}
      {printOpen && user && (
        <StatementImageImport
          ownerId={user.uid}
          accounts={accounts}
          categories={categories}
          costCenters={costCenters}
          existing={txs ?? []}
          onChanged={() => void load()}
          onClose={() => setPrintOpen(false)}
        />
      )}

      <div className="panel">
        <PanelHead id="lanc-filtros" title="Filtros" />
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: "0.75rem" }}>
          {(() => {
            const presets: Array<{ label: string; preset: string; from: string; to: string }> = [
              { label: "Este mês", preset: "month0", ...monthRangeBr(0) },
              { label: "Mês passado", preset: "month-1", ...monthRangeBr(-1) },
              { label: "Próximo mês", preset: "month+1", ...monthRangeBr(1) },
              { label: "30 dias", preset: "days30", from: daysAgoBr(30), to: todayBr() },
              { label: "60 dias", preset: "days60", from: daysAgoBr(60), to: todayBr() },
              { label: "90 dias", preset: "days90", from: daysAgoBr(90), to: todayBr() },
            ];
            const chip = (active: boolean): React.CSSProperties => ({
              padding: "0.25rem 0.75rem",
              fontSize: "0.8rem",
              borderRadius: 999,
              border: "1px solid var(--border)",
              background: active ? "var(--accent)" : "transparent",
              color: active ? "var(--accent-ink)" : "var(--muted)",
              cursor: "pointer",
            });
            return (
              <>
                {presets.map((p) => {
                  const active = filters.from === p.from && filters.to === p.to;
                  return (
                    <button
                      key={p.label}
                      type="button"
                      style={chip(active)}
                      onClick={() => {
                        set({ from: p.from, to: p.to });
                        savePreset("wq.lanc.period", p.preset);
                      }}
                    >
                      {p.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  style={chip(!filters.from && !filters.to)}
                  onClick={() => {
                    set({ from: undefined, to: undefined });
                    savePreset("wq.lanc.period", "all");
                  }}
                >
                  Tudo
                </button>
              </>
            );
          })()}
        </div>
        <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "flex-end" }}>
          <FilterField label="Buscar descrição">
            <input
              placeholder="Ex.: aluguel, pix…"
              value={filters.text ?? ""}
              onChange={(e) => set({ text: e.target.value })}
              style={fieldStyle}
            />
          </FilterField>
          <FilterField label="Tipo">
            <SelectBox
              value={filters.type ?? ""}
              onChange={(e) =>
                // Trocar o tipo limpa a categoria (pode não valer para o novo tipo).
                set({
                  type: (e.target.value || "") as TransactionType | "",
                  categoryId: undefined,
                  categoryIds: undefined,
                })
              }
            >
              <option value="">Todos os tipos</option>
              <option value="income">Receita</option>
              <option value="expense">Despesa</option>
              <option value="transfer">Transferência</option>
            </SelectBox>
          </FilterField>
          <FilterField label="Contas">
            <MultiSelect
              options={accounts.map((a) => ({ value: a.id!, label: a.name }))}
              selected={filters.accountIds ?? (filters.accountId ? [filters.accountId] : [])}
              onChange={(ids) => set({ accountId: undefined, accountIds: ids.length ? ids : undefined })}
              allLabel="Todas as contas"
              style={{ fontSize: "inherit", padding: "0.5rem 0.6rem", borderRadius: 8, minWidth: 180 }}
            />
          </FilterField>
          {costCenters.length > 0 && (
            <FilterField label="Centro de custo">
              <SelectBox
                value={filters.costCenterId ?? ""}
                onChange={(e) =>
                  // Trocar o centro limpa a categoria (pode não ser dele).
                  set({
                    costCenterId: e.target.value || undefined,
                    categoryId: undefined,
                    categoryIds: undefined,
                  })
                }
              >
                <option value="">Todos os centros</option>
                {costCenters.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </SelectBox>
            </FilterField>
          )}
          <FilterField label="Categoria">
            <SelectBox
              value={fCatMain}
              onChange={(e) => pickFilterCategory(e.target.value)}
            >
              <option value="">Todas as categorias</option>
              {filterMains.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </SelectBox>
          </FilterField>
          {fCatMain && subsOf(fCatMain).length > 0 && (
            <FilterField label="Subcategoria">
              <SelectBox
                value={filters.categoryId ?? ""}
                onChange={(e) =>
                  e.target.value
                    ? set({ categoryId: e.target.value, categoryIds: undefined })
                    : pickFilterCategory(fCatMain)
                }
              >
                <option value="">Todas</option>
                {subsOf(fCatMain).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </SelectBox>
            </FilterField>
          )}
          {contacts.length > 0 && (
            <FilterField label="Contato">
              <SelectBox
                value={filters.contactId ?? ""}
                onChange={(e) => set({ contactId: e.target.value || undefined })}
              >
                <option value="">Todos os contatos</option>
                {contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </SelectBox>
            </FilterField>
          )}
          <FilterField label="Data inicial (de)">
            <DatePicker
              value={filters.from ?? ""}
              allowEmpty
              onChange={(iso) => {
                set({ from: iso || undefined });
                saveCustomPeriod("wq.lanc.period", iso, filters.to ?? "");
              }}
            />
          </FilterField>
          <FilterField label="Data final (até)">
            <DatePicker
              value={filters.to ?? ""}
              allowEmpty
              onChange={(iso) => {
                set({ to: iso || undefined });
                saveCustomPeriod("wq.lanc.period", filters.from ?? "", iso);
              }}
            />
          </FilterField>
          {activeFilterCount > 0 && (
            <button
              style={{ background: "var(--border)" }}
              onClick={() => {
                setFilters({});
                savePreset("wq.lanc.period", "all");
              }}
            >
              Limpar
            </button>
          )}
        </div>
        {filters.to && filters.to < todayBr() && (
          <p className="badge warn" style={{ display: "inline-block", marginTop: "0.6rem", marginBottom: 0 }}>
            ⚠ A data final está em {filters.to.split("-").reverse().join("/")}: lançamentos de hoje ficam fora da lista.{" "}
            <button
              type="button"
              onClick={() => {
                const to = todayBr();
                set({ to });
                saveCustomPeriod("wq.lanc.period", filters.from ?? "", to);
              }}
              style={{ background: "transparent", border: "none", color: "inherit", textDecoration: "underline", padding: 0, cursor: "pointer", font: "inherit", fontWeight: 700 }}
            >
              Mostrar até hoje
            </button>
          </p>
        )}
      </div>

      <div className="panel">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: "0.75rem",
          }}
        >
          <span style={{ display: "flex", gap: "0.75rem", alignItems: "center", flexWrap: "wrap" }}>
            <span className="muted">{cf.filtered.length} lançamento(s)</span>
          </span>
          <button
            style={{ background: "var(--border)" }}
            onClick={exportCsv}
            disabled={cf.filtered.length === 0}
          >
            Exportar CSV
          </button>
        </div>
        <BulkBar
          sel={sel}
          onDelete={handleBulkDelete}
          noun="lançamento"
          extra={
            !bulkOpen ? (
              <>
                <button
                  style={{ background: "var(--border)" }}
                  onClick={() => {
                    setBulkOpen(true);
                    resetBulk();
                    setBulkMsg("");
                  }}
                >
                  Editar data, conta, categoria e centro de custo
                </button>
                {bulkMsg && (
                  <span
                    className={`badge ${bulkMsg.startsWith("✅") ? "ok" : "warn"}`}
                    style={{ fontSize: "0.85rem" }}
                  >
                    {bulkMsg}
                  </span>
                )}
              </>
            ) : (
              <>
                <BulkField label="Data:">
                  <DatePicker
                    value={bulkDate}
                    onChange={setBulkDate}
                    allowEmpty
                    placeholder="— não alterar —"
                    ariaLabel="Nova data dos selecionados"
                  />
                </BulkField>
                <BulkField label="Conta:">
                  <SelectBox
                    value={bulkAccount}
                    onChange={(e) => setBulkAccount(e.target.value)}
                    aria-label="Nova conta (banco) dos selecionados"
                  >
                    <option value="">— não alterar —</option>
                    {bulkAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </SelectBox>
                </BulkField>
                <BulkField label="Centro de custo:">
                  <SelectBox
                    value={bulkCenter}
                    onChange={(e) => {
                      const id = e.target.value;
                      setBulkCenter(id);
                      // Trocar o centro invalida categoria/sub que não são dele.
                      if (id && id !== "__clear__" && bulkCat && bulkCat !== "__clear__") {
                        const cc = effectiveCostCenterId(catById.get(bulkCat), catById);
                        if (cc !== id) {
                          setBulkCat("");
                          setBulkSub("");
                        }
                      }
                    }}
                  >
                    <option value="">— não alterar —</option>
                    <option value="__clear__">— limpar (nenhum) —</option>
                    {costCenters.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </SelectBox>
                </BulkField>
                <BulkField label="Categoria:">
                  <SelectBox
                    value={bulkCat}
                    onChange={(e) => {
                      const id = e.target.value;
                      setBulkCat(id);
                      setBulkSub("");
                      // Sem centro escolhido, a categoria ainda sugere o dela.
                      if (!bulkCenter) {
                        const cc =
                          id && id !== "__clear__"
                            ? effectiveCostCenterId(catById.get(id), catById)
                            : null;
                        if (cc) setBulkCenter(cc);
                      }
                    }}
                  >
                    <option value="">— não alterar —</option>
                    <option value="__clear__">— limpar (nenhuma) —</option>
                    {bulkMains
                      .filter(
                        (c) =>
                          !bulkCenter ||
                          bulkCenter === "__clear__" ||
                          (c.costCenterId ?? "") === bulkCenter,
                      )
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name} ({TYPE_LABELS[c.kind]})
                        </option>
                      ))}
                  </SelectBox>
                </BulkField>
                {bulkCat && bulkCat !== "__clear__" && subsOf(bulkCat).length > 0 && (
                  <BulkField label="Subcategoria:">
                    <SelectBox value={bulkSub} onChange={(e) => setBulkSub(e.target.value)}>
                      <option value="">— nenhuma —</option>
                      {subsOf(bulkCat).map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </SelectBox>
                  </BulkField>
                )}
                <button disabled={bulkBusy} onClick={applyBulkEdit}>
                  {bulkBusy ? "Aplicando…" : `Aplicar a ${sel.count} selecionado(s)`}
                </button>
                <button
                  style={{ background: "var(--border)" }}
                  disabled={bulkBusy}
                  onClick={() => {
                    setBulkOpen(false);
                    resetBulk();
                    setBulkMsg("");
                  }}
                >
                  Cancelar
                </button>
                {bulkAccountPreview && (
                  <span className="muted" style={{ fontSize: "0.82rem", flexBasis: "100%" }}>
                    Troca de conta: {bulkAccountPreview}.
                  </span>
                )}
                {bulkMsg && (
                  <span
                    className={`badge ${bulkMsg.startsWith("✅") ? "ok" : "warn"}`}
                    style={{ fontSize: "0.85rem" }}
                  >
                    {bulkMsg}
                  </span>
                )}
              </>
            )
          }
        />
        {/* Resultado do último "Aplicar": a seleção é limpa e a barra de
            seleção some, então ele aparece aqui, na largura toda. */}
        {sel.count === 0 && bulkMsg && (
          <p style={{ marginBottom: "0.75rem" }}>
            <span className={`badge ${bulkMsg.startsWith("✅") ? "ok" : "warn"}`}>{bulkMsg}</span>
          </p>
        )}
        {filtered.length === 0 ? (
          <p className="muted">
            {txs.length === 0
              ? "Nenhum lançamento ainda. Crie o primeiro acima ou importe uma planilha."
              : "Nenhum lançamento encontrado com os filtros atuais."}
          </p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th style={{ width: 32 }}><SelectAllCheckbox sel={sel} /></th>
                  <th>Data</th>
                  <th>Descrição</th>
                  <th>Tipo</th>
                  <th>Categoria</th>
                  <th>Subcategoria</th>
                  <th>Centro</th>
                  <th>Contato</th>
                  <th>Conta</th>
                  <th style={{ textAlign: "right" }}>Valor</th>
                  <th></th>
                </tr>
                <FilterRow defs={colDefs} cf={cf} />
              </thead>
              <tbody>
                {cf.filtered.map((t) => (
                  <Fragment key={t.id}>
                  <tr>
                    <td><RowCheckbox sel={sel} id={t.id} /></td>
                    <td>{t.date.split("-").reverse().join("/")}</td>
                    <td>{t.description}</td>
                    <td>{TYPE_LABELS[t.type]}</td>
                    <td>
                      {(() => {
                        const c = t.categoryId ? catById.get(t.categoryId) : undefined;
                        if (!c) return "—";
                        return c.parentId ? (categoryName.get(c.parentId) ?? "—") : c.name;
                      })()}
                    </td>
                    <td>
                      {(() => {
                        const c = t.categoryId ? catById.get(t.categoryId) : undefined;
                        return c?.parentId ? c.name : "—";
                      })()}
                    </td>
                    <td>{nameOf(costCenterName, t.costCenterId)}</td>
                    <td>{nameOf(contactName, t.contactId)}</td>
                    <td>
                      {t.type === "transfer"
                        ? `${nameOfAccount(t.accountId)} → ${nameOfAccount(t.transferAccountId)}`
                        : nameOfAccount(t.accountId)}
                    </td>
                    <td
                      style={{
                        textAlign: "right",
                        whiteSpace: "nowrap",
                        color:
                          t.type === "income"
                            ? "var(--ok)"
                            : t.type === "expense"
                              ? "var(--err)"
                              : "var(--text)",
                      }}
                    >
                      {t.type === "expense" ? "-" : t.type === "income" ? "+" : ""}
                      {brl(t.amount)}
                      {(t.feeAmount ?? 0) > 0 && (
                        <div className="muted" style={{ fontSize: "0.72rem", fontWeight: 400 }}>
                          + taxa {brl(t.feeAmount!)}
                        </div>
                      )}
                      {linkedOf(t).map((l) => (
                        <div key={l.id} className="muted" style={{ fontSize: "0.72rem", fontWeight: 400 }}>
                          + {nameOfAccount(l.accountId)} {brl(l.amount)}
                        </div>
                      ))}
                    </td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <button
                        style={{ background: "var(--border)", padding: "0.3rem 0.6rem" }}
                        onClick={() => {
                          setForm({ mode: "edit", tx: t });
                          setEditDraft(draftFromTx(t));
                        }}
                      >
                        Editar
                      </button>{" "}
                      <button
                        style={{ background: "var(--border)", padding: "0.3rem 0.6rem" }}
                        onClick={() => {
                          setForm({ mode: "clone", tx: t });
                          setEditDraft(draftFromTx(t, true));
                        }}
                      >
                        Clonar
                      </button>{" "}
                      <button
                        style={{ background: "var(--err)", padding: "0.3rem 0.6rem" }}
                        onClick={() => handleDelete(t)}
                      >
                        Excluir
                      </button>
                    </td>
                  </tr>
                  {form && form.mode !== "new" && form.tx.id === t.id && editDraft && (
                    <tr>
                      <td colSpan={11} style={{ padding: "0.6rem 0.75rem", background: "var(--bg)" }}>
                        <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap", alignItems: "flex-end" }}>
                          <InlineField label="Data">
                            <DatePicker
                              value={editDraft.date}
                              onChange={(iso) => setEditDraft({ ...editDraft, date: iso })}
                            />
                          </InlineField>
                          <InlineField label="Descrição">
                            <input
                              value={editDraft.description}
                              onChange={(e) => setEditDraft({ ...editDraft, description: e.target.value })}
                              style={{ ...fieldStyle, minWidth: 180 }}
                            />
                          </InlineField>
                          <InlineField label="Tipo">
                            <SelectBox
                              value={editDraft.type}
                              onChange={(e) => {
                                const type = e.target.value as TransactionType;
                                // Trocar o tipo invalida a categoria (receita × despesa).
                                setEditDraft({ ...editDraft, type, categoryId: "", subcategoryId: "" });
                              }}
                            >
                              <option value="expense">Despesa</option>
                              <option value="income">Receita</option>
                              <option value="transfer">Transferência</option>
                            </SelectBox>
                          </InlineField>
                          <InlineField label="Valor (R$)">
                            <input
                              value={editDraft.amount}
                              onChange={(e) => setEditDraft({ ...editDraft, amount: maskBrAmount(e.target.value) })}
                              inputMode="numeric"
                              style={{ ...fieldStyle, width: 110, textAlign: "right" }}
                            />
                          </InlineField>
                          <InlineField label="Conta">
                            <SelectBox
                              value={editDraft.accountId}
                              onChange={(e) => setEditDraft({ ...editDraft, accountId: e.target.value })}
                            >
                              <option value="">—</option>
                              {accounts.map((a) => (
                                <option key={a.id} value={a.id}>{a.name}</option>
                              ))}
                            </SelectBox>
                          </InlineField>
                          {editDraft.type === "transfer" && (
                            <InlineField label="Para a conta">
                              <SelectBox
                                value={editDraft.transferAccountId}
                                onChange={(e) =>
                                  setEditDraft({ ...editDraft, transferAccountId: e.target.value })
                                }
                              >
                                <option value="">—</option>
                                {accounts
                                  .filter((a) => a.id !== editDraft.accountId)
                                  .map((a) => (
                                    <option key={a.id} value={a.id}>{a.name}</option>
                                  ))}
                              </SelectBox>
                            </InlineField>
                          )}
                          {editDraft.type !== "transfer" && (
                            <>
                              <InlineField label="Centro de custo">
                                <SelectBox
                                  value={editDraft.costCenterId}
                                  onChange={(e) => {
                                    const id = e.target.value;
                                    const keep =
                                      !id ||
                                      (effectiveCostCenterId(
                                        catById.get(editDraft.subcategoryId || editDraft.categoryId),
                                        catById,
                                      ) ?? "") === id;
                                    setEditDraft({
                                      ...editDraft,
                                      costCenterId: id,
                                      categoryId: keep ? editDraft.categoryId : "",
                                      subcategoryId: keep ? editDraft.subcategoryId : "",
                                    });
                                  }}
                                >
                                  <option value="">—</option>
                                  {costCenters.map((c) => (
                                    <option key={c.id} value={c.id}>{c.name}</option>
                                  ))}
                                </SelectBox>
                              </InlineField>
                              <InlineField label="Categoria">
                                <SelectBox
                                  value={editDraft.categoryId}
                                  onChange={(e) => {
                                    const id = e.target.value;
                                    setEditDraft({
                                      ...editDraft,
                                      categoryId: id,
                                      subcategoryId: "",
                                      costCenterId:
                                        editDraft.costCenterId ||
                                        (effectiveCostCenterId(catById.get(id), catById) ?? ""),
                                    });
                                  }}
                                >
                                  <option value="">—</option>
                                  {editMains(editDraft).map((c) => (
                                    <option key={c.id} value={c.id}>{c.name}</option>
                                  ))}
                                </SelectBox>
                              </InlineField>
                              {subsOf(editDraft.categoryId).length > 0 && (
                                <InlineField label="Subcategoria">
                                  <SelectBox
                                    value={editDraft.subcategoryId}
                                    onChange={(e) =>
                                      setEditDraft({ ...editDraft, subcategoryId: e.target.value })
                                    }
                                  >
                                    <option value="">— nenhuma —</option>
                                    {subsOf(editDraft.categoryId).map((c) => (
                                      <option key={c.id} value={c.id}>{c.name}</option>
                                    ))}
                                  </SelectBox>
                                </InlineField>
                              )}
                            </>
                          )}
                          <InlineField label="Contato">
                            <SelectBox
                              value={editDraft.contactId}
                              onChange={(e) => setEditDraft({ ...editDraft, contactId: e.target.value })}
                            >
                              <option value="">—</option>
                              {contacts.map((c) => (
                                <option key={c.id} value={c.id}>{c.name}</option>
                              ))}
                            </SelectBox>
                          </InlineField>
                          <InlineField label="Observações">
                            <input
                              value={editDraft.notes}
                              onChange={(e) => setEditDraft({ ...editDraft, notes: e.target.value })}
                              style={{ ...fieldStyle, minWidth: 140 }}
                            />
                          </InlineField>
                          {(() => {
                            // Taxa e gastos vinculados (ex.: L-BTC): na edição, os já
                            // lançados; na duplicação, os que serão calculados pela conta.
                            const parts: string[] = [];
                            if (form.mode === "edit") {
                              if ((form.tx.feeAmount ?? 0) > 0) parts.push(`Taxa ${brl(form.tx.feeAmount!)}`);
                              for (const l of linkedOf(form.tx)) parts.push(`${nameOfAccount(l.accountId)} ${brl(l.amount)}`);
                              return parts.length > 0 ? (
                                <span className="muted" style={{ fontSize: "0.78rem", alignSelf: "center" }}>
                                  Vinculados: {parts.join(" · ")} (lançamentos à parte — edite-os na lista)
                                </span>
                              ) : null;
                            }
                            if (form.mode !== "clone") return null;
                            const v = parseBrCurrency(editDraft.amount) ?? 0;
                            const tAcc = editDraft.type === "transfer" ? editDraft.transferAccountId : null;
                            const tg = feeAccountFor(editDraft.type, editDraft.accountId, tAcc, accounts);
                            const fv = tg?.account.fee ? computeFee(v, tg.account.fee) : 0;
                            if (tg && fv > 0) parts.push(`Taxa ${tg.account.name} ${brl(fv)}`);
                            for (const c of linkedChargesFor(editDraft.type, editDraft.accountId, tAcc, v, accounts))
                              parts.push(`${c.targetAccount?.name ?? "?"} ${brl(c.amount)}`);
                            return parts.length > 0 ? (
                              <span className="muted" style={{ fontSize: "0.78rem", alignSelf: "center" }}>
                                + {parts.join(" · ")} (lançados à parte)
                              </span>
                            ) : null;
                          })()}
                          <div>
                            <button disabled={saving} onClick={() => void saveInline()}>
                              {form.mode === "edit" ? "Salvar" : "Duplicar"}
                            </button>{" "}
                            <button
                              style={{ background: "var(--border)" }}
                              onClick={() => {
                                setForm(null);
                                setEditDraft(null);
                              }}
                            >
                              Cancelar
                            </button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

function InlineField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: "0.78rem" }}>
      <span className="muted">{label}</span>
      {children}
    </label>
  );
}

const fieldStyle: React.CSSProperties = {
  padding: "0.35rem 0.5rem",
  borderRadius: 6,
  border: "1px solid var(--border)",
  background: "var(--bg)",
  color: "var(--text)",
  font: "inherit",
};
