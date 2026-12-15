"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import { loadErrorMessage } from "@/lib/errors";
import { LoginGate } from "@/components/LoginGate";
import { useAuth } from "@/services/auth-context";
import { listImportBatches } from "@/services/firestore";
import { findRevertLeftovers, previewRevert, revertImport, type RevertReport } from "@/services/import";
import { onListsChange } from "@/services/live-store";
import type { RevertPlan } from "@/lib/import/revert-plan";
import { useColumnFilters, FilterRow, type ColFilterDef } from "@/components/ColumnFilter";
import type { ImportBatch } from "@/types";

const STATUS_TEXT: Record<ImportBatch["status"], string> = {
  preview: "Prévia",
  committed: "Gravado",
  reverted: "Desfeito",
};

export default function HistoryPage() {
  return (
    <>
      <h1>Histórico de importações</h1>
      <LoginGate>
        <History />
      </LoginGate>
    </>
  );
}

function History() {
  const { user } = useAuth();
  const [batches, setBatches] = useState<ImportBatch[] | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  // Confirmação na própria tela (a caixa do navegador falha no iPad), com o
  // que vai ser apagado calculado antes.
  const [asking, setAsking] = useState<{ id: string; plan: RevertPlan | null } | null>(null);
  // Lotes desfeitos que deixaram registros para trás (o desfazer antigo de
  // títulos só marcava o lote): o que sobrou de cada um.
  const [leftovers, setLeftovers] = useState<Record<string, RevertPlan>>({});

  const load = useCallback(async () => {
    if (!user) return;
    setError("");
    try {
      setBatches(await listImportBatches(user.uid));
    } catch (err) {
      setError(`Falha ao carregar: ${loadErrorMessage(err)}`);
      setBatches([]);
    }
  }, [user]);

  useEffect(() => {
    load();
  }, [load]);

  // Usa o cache vivo (não gasta leituras) e confere de novo quando os dados
  // mudam — inclusive logo depois de apagar as sobras.
  const checkLeftovers = useCallback(async () => {
    if (!user || !batches) return;
    const ids = batches.filter((b) => b.status === "reverted" && b.id).map((b) => b.id!);
    try {
      setLeftovers(await findRevertLeftovers(user.uid, ids));
    } catch {
      /* só informativo: sem a verificação a tela segue normal */
    }
  }, [user, batches]);
  useEffect(() => {
    void checkLeftovers();
  }, [checkLeftovers]);
  useEffect(() => onListsChange(() => void checkLeftovers()), [checkLeftovers]);

  async function askUndo(batch: ImportBatch) {
    if (!user || !batch.id) return;
    const id = batch.id;
    setError("");
    setMsg("");
    setAsking({ id, plan: null });
    try {
      const plan = await previewRevert(user.uid, id);
      setAsking((a) => (a?.id === id ? { id, plan } : a));
    } catch (err) {
      setAsking(null);
      setError(`Falha ao verificar a importação: ${(err as Error).message}`);
    }
  }

  async function undo(batch: ImportBatch) {
    if (!user || !batch.id) return;
    setBusyId(batch.id);
    setError("");
    try {
      const r = await revertImport(user.uid, batch.id);
      await load(); // a linha e o aviso mudam juntos
      setAsking(null);
      setMsg(reportText(r));
    } catch (err) {
      setError(`Falha ao desfazer: ${(err as Error).message}`);
    } finally {
      setBusyId(null);
    }
  }

  const defs: ColFilterDef<ImportBatch>[] = [
    { key: "date", value: (b) => new Date(b.createdAt).toLocaleString("pt-BR") },
    { key: "file", value: (b) => b.sourceFileName },
    { key: "status", type: "select", value: (b) => STATUS_TEXT[b.status] },
    { key: "imported", value: (b) => String(b.counts.imported), align: "right" },
    { key: "ignored", value: (b) => String(b.counts.ignored), align: "right" },
    { key: "actions", type: "none" },
  ];
  const cf = useColumnFilters(batches ?? [], defs);

  if (batches === null) {
    return (
      <div className="panel">
        <p className="muted">Carregando…</p>
      </div>
    );
  }

  return (
    <div className="panel">
      {error && <p className="badge err">{error}</p>}
      {msg && <p className="badge ok">{msg}</p>}
      {batches.length === 0 ? (
        <p className="muted">Nenhuma importação ainda.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Data</th>
              <th>Arquivo</th>
              <th>Status</th>
              <th>Gravados</th>
              <th>Ignorados</th>
              <th></th>
            </tr>
            <FilterRow defs={defs} cf={cf} />
          </thead>
          <tbody>
            {cf.filtered.map((b) => {
              const left = b.id ? leftovers[b.id] : undefined;
              return (
                <Fragment key={b.id}>
                  <tr>
                    <td>{new Date(b.createdAt).toLocaleString("pt-BR")}</td>
                    <td>{b.sourceFileName}</td>
                    <td>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "0.3rem" }}>
                        <StatusBadge status={b.status} />
                        {left && <span className="badge warn">{leftText(left)}</span>}
                      </div>
                    </td>
                    <td>{b.counts.imported}</td>
                    <td>{b.counts.ignored}</td>
                    <td>
                      {b.status === "committed" ? (
                        <button
                          style={{ background: "var(--err)" }}
                          disabled={busyId !== null || asking?.id === b.id}
                          onClick={() => askUndo(b)}
                        >
                          {busyId === b.id ? "Desfazendo…" : "Desfazer"}
                        </button>
                      ) : left ? (
                        <button
                          style={{ background: "var(--err)" }}
                          disabled={busyId !== null || asking?.id === b.id}
                          onClick={() => askUndo(b)}
                        >
                          {busyId === b.id ? "Apagando…" : "Apagar o que sobrou"}
                        </button>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                  {asking && asking.id === b.id && (
                    <tr>
                      <td colSpan={6} style={{ background: "var(--bg)" }}>
                        {!asking.plan ? (
                          <span className="muted">Verificando o que esta importação criou…</span>
                        ) : (
                          <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
                            <div>
                              <strong>
                                {b.status === "reverted" ? "Terminar de desfazer" : "Desfazer"} “{b.sourceFileName}”?
                              </strong>
                              {b.status === "reverted" && (
                                <div className="muted" style={{ fontSize: "0.85rem" }}>
                                  Ela já está marcada como desfeita, mas o que ela criou não foi apagado.
                                </div>
                              )}
                              <ul style={{ margin: "0.35rem 0 0", paddingLeft: "1.2rem" }}>
                                {planLines(asking.plan).map((t) => (
                                  <li key={t}>{t}</li>
                                ))}
                              </ul>
                            </div>
                            <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
                              <button
                                className="btn-danger"
                                disabled={busyId !== null}
                                onClick={() => undo(b)}
                              >
                                {busyId === b.id
                                  ? "Desfazendo…"
                                  : b.status === "reverted"
                                    ? "Confirmar: apagar o que sobrou"
                                    : "Confirmar: desfazer"}
                              </button>
                              <button
                                className="btn-ghost"
                                disabled={busyId !== null}
                                onClick={() => setAsking(null)}
                              >
                                Cancelar
                              </button>
                            </div>
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** O que desfazer vai fazer, em frases curtas. */
function planLines(p: RevertPlan): string[] {
  const out: string[] = [];
  if (p.deleteTransactions.length > 0) out.push(`Apaga ${p.deleteTransactions.length} lançamento(s).`);
  if (p.deleteBills.length > 0) out.push(`Apaga ${p.deleteBills.length} título(s) de contas a pagar/receber.`);
  if (p.unlinkTransactions.length > 0)
    out.push(
      `${p.unlinkTransactions.length} pagamento(s) já feito(s) nesses títulos continua(m) em Lançamentos, sem o título.`,
    );
  if (p.updateBills.length > 0)
    out.push(
      `${p.updateBills.length} título(s) que tinha(m) esses lançamentos como pagamento volta(m) a ficar em aberto.`,
    );
  if (out.length === 0)
    out.push("Não sobrou nada desta importação para apagar (já foi excluído); ela só será marcada como desfeita.");
  return out;
}

/** O que sobrou de um lote já desfeito, para o aviso ao lado do status. */
function leftText(p: RevertPlan): string {
  const parts = [
    p.deleteBills.length > 0 ? `${p.deleteBills.length} título(s)` : "",
    p.deleteTransactions.length > 0 ? `${p.deleteTransactions.length} lançamento(s)` : "",
  ].filter(Boolean);
  return `sobrou: ${parts.join(" e ")}`;
}

function reportText(r: RevertReport): string {
  const parts = [
    r.transactions > 0 ? `${r.transactions} lançamento(s)` : "",
    r.bills > 0 ? `${r.bills} título(s)` : "",
  ].filter(Boolean);
  let t = `✅ Importação desfeita${parts.length ? `: ${parts.join(" e ")} apagado(s)` : ""}.`;
  if (r.keptPayments > 0) t += ` ${r.keptPayments} pagamento(s) continua(m) em Lançamentos.`;
  if (r.reopenedBills > 0) t += ` ${r.reopenedBills} título(s) voltaram a ficar em aberto.`;
  return t;
}

function StatusBadge({ status }: { status: ImportBatch["status"] }) {
  const map: Record<ImportBatch["status"], { cls: string; label: string }> = {
    preview: { cls: "warn", label: "Prévia" },
    committed: { cls: "ok", label: "Gravado" },
    reverted: { cls: "err", label: "Desfeito" },
  };
  const { cls, label } = map[status];
  return <span className={`badge ${cls}`}>{label}</span>;
}
