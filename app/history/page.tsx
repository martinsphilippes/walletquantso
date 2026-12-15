"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import { loadErrorMessage } from "@/lib/errors";
import { LoginGate } from "@/components/LoginGate";
import { useAuth } from "@/services/auth-context";
import { listImportBatches } from "@/services/firestore";
import { previewRevert, revertImport, type RevertReport } from "@/services/import";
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
      setAsking(null);
      setMsg(reportText(r));
      await load();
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
            {cf.filtered.map((b) => (
              <Fragment key={b.id}>
                <tr>
                  <td>{new Date(b.createdAt).toLocaleString("pt-BR")}</td>
                  <td>{b.sourceFileName}</td>
                  <td>
                    <StatusBadge status={b.status} />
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
                            <strong>Desfazer “{b.sourceFileName}”?</strong>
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
                              {busyId === b.id ? "Desfazendo…" : "Confirmar: desfazer"}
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
            ))}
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
