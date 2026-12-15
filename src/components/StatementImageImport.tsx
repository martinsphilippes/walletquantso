"use client";

// Lançar de imagem: o usuário escolhe (ou cola) prints do extrato do banco; o
// texto é lido no próprio aparelho (nada vai para servidor) e cada lançamento
// do print vira uma linha para conferir — data, descrição exatamente como está
// escrita, valor. Os marcados são lançados, cada um individualmente, com a
// classificação escolhida (tipo, conta, centro de custo, categoria e sub).
// Dá para lançar em etapas: marca alguns, classifica, lança; depois os outros
// com outra classificação. Cada lançamento em lote pode ser desfeito.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { brl } from "@/lib/br/money";
import { todayBr } from "@/lib/br/date";
import { isIsoDate } from "@/lib/br/calendar";
import { maskBrAmount, parseBrCurrency } from "@/lib/br/parse";
import { effectiveCostCenterId } from "@/lib/categories/tree";
import { createOcrWorker, type OcrWorker } from "@/lib/ocr/tesseract";
import { readStatementImage } from "@/lib/statement-ocr/read-image";
import type { ParsedStatement } from "@/lib/statement-ocr/parse";
import { buildRows, flagRows, type ReviewRow, type RowFlag } from "@/lib/statement-ocr/review";
import { commitStatementImport, revertImport } from "@/services/import";
import { DatePicker } from "@/components/DatePicker";
import { SelectBox } from "@/components/SelectBox";
import { accountCard } from "@/components/TransactionForm";
import type { Account, Category, CostCenter, Transaction, TransactionType } from "@/types";

const TYPE_LABELS: Record<TransactionType, string> = {
  income: "Receita",
  expense: "Despesa",
  transfer: "Transferência",
};

/** Última conta usada para lançar de imagem (o extrato costuma ser da mesma). */
const ACCOUNT_KEY = "wq.print.account";

interface Shot {
  name: string;
  url: string;
  state: "reading" | "ok" | "error";
  count: number;
}

interface Line {
  row: ReviewRow;
  date: string;
  description: string;
  amountText: string;
  /** O usuário mexeu no valor: o aviso "confira" sai. */
  amountEdited: boolean;
  checked: boolean;
  /** Lote em que foi lançado (para desfazer); null = ainda não lançado. */
  batchId: string | null;
}

interface Props {
  ownerId: string;
  accounts: Account[];
  categories: Category[];
  costCenters: CostCenter[];
  /** Lançamentos já gravados: para marcar o que já foi lançado. */
  existing: Transaction[];
  /** Depois de lançar ou desfazer (recarregar a lista). */
  onChanged: () => void;
  onClose: () => void;
}

const amountOf = (l: Line) => parseBrCurrency(l.amountText) ?? 0;
const toText = (n: number) =>
  n.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function StatementImageImport({
  ownerId,
  accounts,
  categories,
  costCenters,
  existing,
  onChanged,
  onClose,
}: Props) {
  const [shots, setShots] = useState<Shot[]>([]);
  const [parsed, setParsed] = useState<ParsedStatement[]>([]);
  const [lines, setLines] = useState<Line[]>([]);
  const [reading, setReading] = useState(false);
  const [readMsg, setReadMsg] = useState("");
  const [zoom, setZoom] = useState<number | null>(null);

  const [type, setType] = useState<TransactionType>("expense");
  const [accountId, setAccountId] = useState("");
  const [transferAccountId, setTransferAccountId] = useState("");
  const [costCenterId, setCostCenterId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [subcategoryId, setSubcategoryId] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ batchId: string; text: string } | null>(null);

  useEffect(() => {
    const saved = localStorage.getItem(ACCOUNT_KEY);
    if (saved && accounts.some((a) => a.id === saved)) setAccountId(saved);
  }, [accounts]);

  // Libera as miniaturas ao fechar.
  const urls = useRef<string[]>([]);
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  const rowsNow = useCallback(
    (ls: Line[]): ReviewRow[] =>
      ls.map((l) => ({ ...l.row, date: l.date, description: l.description, amount: amountOf(l) })),
    [],
  );
  const flags = useMemo(
    () =>
      flagRows(
        rowsNow(lines),
        existing,
        new Set(lines.filter((l) => l.batchId).map((l) => l.row.key)),
      ),
    [lines, existing, rowsNow],
  );

  // ── Leitura dos prints ────────────────────────────────────────────────────

  async function addFiles(files: File[]) {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (images.length === 0) {
      setReadMsg("Escolha imagens: prints do extrato do banco.");
      return;
    }
    if (reading) return;
    setReading(true);
    setError("");
    const start = shots.length;
    const added: Shot[] = images.map((f, i) => {
      const url = URL.createObjectURL(f);
      urls.current.push(url);
      const pasted = !f.name || /^image\.\w+$/i.test(f.name);
      return { name: pasted ? `print colado ${start + i + 1}` : f.name, url, state: "reading", count: 0 };
    });
    let allShots = [...shots, ...added];
    setShots(allShots);
    const allParsed = [...parsed];
    let worker: OcrWorker | null = null;
    let failed = false;
    try {
      setReadMsg("Carregando o leitor de texto (a primeira vez demora um pouco)…");
      worker = await createOcrWorker();
      for (let i = 0; i < images.length; i++) {
        setReadMsg(`Lendo ${images.length > 1 ? `print ${i + 1} de ${images.length}` : "o print"}…`);
        let result: ParsedStatement = { entries: [], lastDate: null };
        let ok = true;
        try {
          result = await readStatementImage(worker, images[i], todayBr());
        } catch {
          ok = false;
        }
        allParsed.push(result);
        allShots = allShots.map((s, j) =>
          j === start + i ? { ...s, state: ok ? "ok" : "error", count: result.entries.length } : s,
        );
        setShots(allShots);
      }
    } catch (err) {
      // O leitor não carregou (ex.: sem internet na primeira vez).
      failed = true;
      setReadMsg(`Não foi possível carregar o leitor de texto: ${err instanceof Error ? err.message : String(err)}`);
      allShots = allShots.map((s) => (s.state === "reading" ? { ...s, state: "error" } : s));
      setShots(allShots);
      while (allParsed.length < allShots.length) allParsed.push({ entries: [], lastDate: null });
    } finally {
      await worker?.terminate().catch(() => {});
      setReading(false);
    }
    setParsed(allParsed);
    if (failed) return;

    const newRows = buildRows(allParsed).filter((r) => r.image >= start);
    setLines((prev) => {
      const fresh: Line[] = newRows.map((row) => ({
        row,
        date: row.date,
        description: row.description,
        amountText: toText(row.amount),
        amountEdited: false,
        checked: false,
        batchId: null,
      }));
      const all = [...prev, ...fresh];
      // Marcados por padrão: os novos que não são repetidos nem já lançados.
      // Linha antiga que agora ficou repetida (o print novo a mostra inteira)
      // é desmarcada.
      const f = flagRows(rowsNow(all), existing, new Set(all.filter((l) => l.batchId).map((l) => l.row.key)));
      const skip = (l: Line) => {
        const k = f.get(l.row.key)?.kind;
        return k === "repeat" || k === "posted";
      };
      return all.map((l, i) =>
        l.batchId
          ? l
          : i >= prev.length
            ? { ...l, checked: !skip(l) && isIsoDate(l.date) }
            : skip(l)
              ? { ...l, checked: false }
              : l,
      );
    });
    if (newRows.length > 0) {
      // Tipo sugerido pela maioria: extrato só de entradas já vem como Receita.
      const ins = newRows.filter((r) => r.direction === "in").length;
      const outs = newRows.filter((r) => r.direction === "out").length;
      if (start === 0) setType(ins > outs ? "income" : "expense");
      setReadMsg("");
    } else {
      setReadMsg(
        "Nenhum lançamento encontrado. O print precisa mostrar a lista do extrato com os valores (R$).",
      );
    }
  }

  // Colar print (⌘V) com o painel aberto.
  const addRef = useRef(addFiles);
  useEffect(() => {
    addRef.current = addFiles;
  });
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith("image/"));
      if (files.length === 0) return;
      e.preventDefault();
      void addRef.current(files);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, []);

  function restart() {
    urls.current.forEach((u) => URL.revokeObjectURL(u));
    urls.current = [];
    setShots([]);
    setParsed([]);
    setLines([]);
    setReadMsg("");
    setError("");
    setDone(null);
    setZoom(null);
  }

  // ── Linhas ────────────────────────────────────────────────────────────────

  const patch = (key: string, p: Partial<Line>) =>
    setLines((prev) => prev.map((l) => (l.row.key === key ? { ...l, ...p } : l)));
  const open = lines.filter((l) => !l.batchId);
  const checked = open.filter((l) => l.checked);
  // Os atalhos de marcar pulam o repetido e o já lançado (dá para marcar um
  // a um, se for o caso).
  const isSkip = (l: Line) => {
    const k = flags.get(l.row.key)?.kind;
    return k === "repeat" || k === "posted";
  };
  const markWhere = (pred: (l: Line) => boolean) =>
    setLines((prev) => prev.map((l) => (l.batchId ? l : { ...l, checked: pred(l) && !isSkip(l) })));
  const total = checked.reduce((s, l) => s + amountOf(l), 0);
  const conflicting = checked.filter(
    (l) =>
      (type === "expense" && l.row.direction === "in") ||
      (type === "income" && l.row.direction === "out"),
  ).length;
  const toConfirm = checked.filter((l) => !l.row.amountSure && !l.amountEdited).length;

  // ── Classificação (mesmas regras do formulário de lançamento) ─────────────

  const catById = useMemo(
    () => new Map(categories.filter((c) => c.id).map((c) => [c.id as string, c])),
    [categories],
  );
  const mainCategories = categories.filter(
    (c) => !c.parentId && c.kind === type && (!costCenterId || (c.costCenterId ?? "") === costCenterId),
  );
  const subOptions = categoryId ? categories.filter((c) => c.parentId === categoryId) : [];

  function pickType(t: TransactionType) {
    setType(t);
    // Categoria é de um tipo só: trocar o tipo desfaz a escolha.
    if (categoryId && catById.get(categoryId)?.kind !== t) {
      setCategoryId("");
      setSubcategoryId("");
    }
  }
  function pickCenter(id: string) {
    setCostCenterId(id);
    if (id && categoryId && effectiveCostCenterId(catById.get(categoryId), catById) !== id) {
      setCategoryId("");
      setSubcategoryId("");
    }
  }
  function pickCategory(id: string) {
    setCategoryId(id);
    setSubcategoryId("");
    if (!costCenterId) {
      const cc = effectiveCostCenterId(id ? catById.get(id) : undefined, catById);
      if (cc) setCostCenterId(cc);
    }
  }
  function pickAccount(id: string) {
    setAccountId(id);
    try {
      localStorage.setItem(ACCOUNT_KEY, id);
    } catch {
      /* modo privado: só não lembra */
    }
  }

  // ── Lançar e desfazer ─────────────────────────────────────────────────────

  async function launch() {
    setError("");
    setDone(null);
    if (checked.length === 0) return setError("Marque as linhas que vão ser lançadas.");
    if (!accountId) return setError("Escolha a conta.");
    if (type === "transfer") {
      if (!transferAccountId) return setError("Escolha a conta de destino.");
      if (transferAccountId === accountId)
        return setError("A conta de destino deve ser diferente da origem.");
    }
    const noDate = checked.filter((l) => !isIsoDate(l.date)).length;
    if (noDate > 0) return setError(`Preencha a data de ${noDate} linha(s) marcada(s).`);
    const noAmount = checked.filter((l) => !(amountOf(l) > 0)).length;
    if (noAmount > 0) return setError(`Informe o valor de ${noAmount} linha(s) marcada(s).`);

    const names = [...new Set(checked.map((l) => shots[l.row.image]?.name).filter(Boolean))];
    const account = accounts.find((a) => a.id === accountId)?.name ?? "";
    setBusy(true);
    try {
      const { batchId, imported } = await commitStatementImport({
        ownerId,
        sourceName: `Print do extrato: ${names.join(", ")}`,
        lines: checked.map((l) => ({
          date: l.date,
          description: l.description.trim(),
          amount: amountOf(l),
          notes: `${l.row.label ? `${l.row.label} — ` : ""}lido de print do extrato`,
        })),
        classification: {
          type,
          accountId,
          transferAccountId: type === "transfer" ? transferAccountId : null,
          categoryId: type === "transfer" ? null : (subcategoryId || categoryId) || null,
          costCenterId: costCenterId || null,
        },
      });
      const keys = new Set(checked.map((l) => l.row.key));
      setLines((prev) =>
        prev.map((l) => (keys.has(l.row.key) ? { ...l, batchId, checked: false } : l)),
      );
      setDone({
        batchId,
        text: `✅ ${imported} lançamento(s) criado(s) como ${TYPE_LABELS[type]} em ${account}.`,
      });
      onChanged();
    } catch (err) {
      setError(`Falha ao lançar: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function undo(batchId: string) {
    setBusy(true);
    setError("");
    try {
      const { transactions: n } = await revertImport(ownerId, batchId);
      setLines((prev) => prev.map((l) => (l.batchId === batchId ? { ...l, batchId: null } : l)));
      setDone(null);
      setError("");
      setReadMsg(`Desfeito: ${n} lançamento(s) removido(s). As linhas voltaram para a lista.`);
      onChanged();
    } catch (err) {
      setError(`Falha ao desfazer: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  // ── Tela ──────────────────────────────────────────────────────────────────

  const accountName = accounts.find((a) => a.id === accountId)?.name;

  return (
    <div className="panel" style={{ background: "var(--bg)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", flexWrap: "wrap" }}>
        <strong style={{ flex: 1 }}>📷 Lançar de imagem (print do extrato)</strong>
        {shots.length > 0 && (
          <button type="button" className="btn-ghost" onClick={restart} disabled={reading || busy}>
            Começar de novo
          </button>
        )}
        <button type="button" style={{ background: "var(--border)" }} onClick={onClose} disabled={busy}>
          Fechar
        </button>
      </div>

      <label htmlFor="print-file" style={{ display: "block", marginTop: "0.75rem" }}>
        Prints do extrato — escolha um ou mais (na ordem do extrato), ou cole com ⌘V
      </label>
      <input
        id="print-file"
        type="file"
        accept="image/*"
        multiple
        disabled={reading}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          void addFiles(files);
        }}
        style={{ display: "block", marginTop: "0.5rem" }}
      />
      <p className="muted" style={{ fontSize: "0.78rem", margin: "0.35rem 0 0" }}>
        A leitura é feita no próprio aparelho; a imagem não é enviada nem guardada.
      </p>
      {readMsg && (
        <p className={reading ? "muted" : "badge warn"} style={{ marginTop: "0.6rem" }}>
          {readMsg}
        </p>
      )}

      {shots.length > 0 && (
        <div style={{ display: "flex", gap: "0.6rem", flexWrap: "wrap", marginTop: "0.75rem" }}>
          {shots.map((s, i) => (
            <button
              key={s.url}
              type="button"
              onClick={() => setZoom(zoom === i ? null : i)}
              title="Ver o print"
              style={{
                display: "flex",
                gap: "0.5rem",
                alignItems: "center",
                padding: "0.3rem 0.6rem 0.3rem 0.3rem",
                fontWeight: 500,
                border: zoom === i ? "2px solid var(--accent)" : "1px solid var(--border)",
              }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={s.url} alt="" style={{ height: 48, width: "auto", borderRadius: 4 }} />
              <span style={{ fontSize: "0.8rem", textAlign: "left" }}>
                Print {i + 1}
                <br />
                <span className="muted">
                  {s.state === "reading"
                    ? "lendo…"
                    : s.state === "error"
                      ? "não deu para ler"
                      : `${s.count} lançamento(s)`}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
      {zoom != null && shots[zoom] && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={shots[zoom].url}
          alt={`Print ${zoom + 1}`}
          onClick={() => setZoom(null)}
          style={{
            display: "block",
            maxWidth: "100%",
            maxHeight: "70vh",
            marginTop: "0.75rem",
            borderRadius: 8,
            border: "1px solid var(--border)",
            cursor: "zoom-out",
          }}
        />
      )}

      {lines.length > 0 && (
        <>
          <div
            style={{ display: "flex", gap: "0.4rem", alignItems: "center", flexWrap: "wrap", margin: "1rem 0 0.4rem" }}
          >
            <span className="muted" style={{ fontSize: "0.85rem" }}>
              Marcar:
            </span>
            <button type="button" className="btn-ghost" style={small} onClick={() => markWhere(() => true)}>
              Todos
            </button>
            <button type="button" className="btn-ghost" style={small} onClick={() => markWhere(() => false)}>
              Nenhum
            </button>
            {lines.some((l) => l.row.direction === "out") && (
              <button type="button" className="btn-ghost" style={small} onClick={() => markWhere((l) => l.row.direction === "out")}>
                Só saídas
              </button>
            )}
            {lines.some((l) => l.row.direction === "in") && (
              <button type="button" className="btn-ghost" style={small} onClick={() => markWhere((l) => l.row.direction === "in")}>
                Só entradas
              </button>
            )}
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th style={{ width: 28 }}></th>
                  <th style={{ width: 150 }}>Data</th>
                  <th>Descrição (como está no print)</th>
                  <th style={{ width: 130, textAlign: "right" }}>Valor</th>
                  <th style={{ width: 190 }}>Situação</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <LineRow
                    key={l.row.key}
                    line={l}
                    n={i + 1}
                    flag={flags.get(l.row.key)}
                    multiImage={shots.length > 1}
                    onChange={(p) => patch(l.row.key, p)}
                  />
                ))}
              </tbody>
            </table>
          </div>

          {open.length > 0 && (
            <div className="panel" style={{ margin: "1rem 0 0", padding: "0.9rem" }}>
              <div className="muted" style={{ fontSize: "0.85rem", marginBottom: "0.5rem" }}>
                Classificação dos marcados — lance em etapas se cada grupo tiver uma diferente.
              </div>
              <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap" }}>
                <label style={col}>
                  <span className="muted">Tipo</span>
                  <SelectBox value={type} onChange={(e) => pickType(e.target.value as TransactionType)}>
                    <option value="expense">Despesa</option>
                    <option value="income">Receita</option>
                    <option value="transfer">Transferência</option>
                  </SelectBox>
                </label>
                {costCenters.length > 0 && (
                  <label style={col}>
                    <span className="muted">Centro de custo</span>
                    <SelectBox value={costCenterId} onChange={(e) => pickCenter(e.target.value)}>
                      <option value="">— nenhum —</option>
                      {costCenters.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </SelectBox>
                  </label>
                )}
                {type !== "transfer" && (
                  <label style={col}>
                    <span className="muted">Categoria</span>
                    <SelectBox value={categoryId} onChange={(e) => pickCategory(e.target.value)}>
                      <option value="">— nenhuma —</option>
                      {mainCategories.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </SelectBox>
                  </label>
                )}
                {type !== "transfer" && subOptions.length > 0 && (
                  <label style={col}>
                    <span className="muted">Subcategoria</span>
                    <SelectBox value={subcategoryId} onChange={(e) => setSubcategoryId(e.target.value)}>
                      <option value="">— nenhuma —</option>
                      {subOptions.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </SelectBox>
                  </label>
                )}
              </div>
              <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", marginTop: "0.75rem" }}>
                <div style={{ ...col, flex: "1 1 260px" }}>
                  <span className="muted">{type === "transfer" ? "Conta de origem" : "Conta"}</span>
                  <AccountCards accounts={accounts} value={accountId} onPick={pickAccount} />
                </div>
                {type === "transfer" && (
                  <div style={{ ...col, flex: "1 1 260px" }}>
                    <span className="muted">Conta de destino</span>
                    <AccountCards accounts={accounts} value={transferAccountId} onPick={setTransferAccountId} />
                  </div>
                )}
              </div>

              {(conflicting > 0 || toConfirm > 0) && (
                <p style={{ margin: "0.75rem 0 0", display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
                  {conflicting > 0 && (
                    <span className="badge warn">
                      ⚠ {conflicting} marcado(s) {type === "expense" ? "são entradas" : "são saídas"} no
                      extrato e vão como {TYPE_LABELS[type]}
                    </span>
                  )}
                  {toConfirm > 0 && (
                    <span className="badge warn">⚠ {toConfirm} valor(es) para conferir com o print</span>
                  )}
                </p>
              )}
              {error && (
                <p className="badge err" style={{ marginTop: "0.75rem" }}>
                  {error}
                </p>
              )}
              <p style={{ margin: "0.9rem 0 0", display: "flex", gap: "0.75rem", alignItems: "center", flexWrap: "wrap" }}>
                <button type="button" className="btn-primary" disabled={busy || reading || checked.length === 0} onClick={launch}>
                  {busy
                    ? "Lançando…"
                    : `Lançar ${checked.length} marcado(s) como ${TYPE_LABELS[type]}${accountName ? ` em ${accountName}` : ""}`}
                </button>
                {checked.length > 0 && <span className="muted">Total: {brl(total)}</span>}
              </p>
            </div>
          )}
          {done && (
            <p style={{ marginTop: "0.75rem", display: "flex", gap: "0.6rem", alignItems: "center", flexWrap: "wrap" }}>
              <span className="badge ok">{done.text}</span>
              <button type="button" className="btn-ghost" disabled={busy} onClick={() => undo(done.batchId)}>
                Desfazer
              </button>
            </p>
          )}
          {open.length === 0 && !done && error && (
            <p className="badge err" style={{ marginTop: "0.75rem" }}>
              {error}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function LineRow({
  line: l,
  n,
  flag,
  multiImage,
  onChange,
}: {
  line: Line;
  n: number;
  flag: RowFlag | undefined;
  multiImage: boolean;
  onChange: (p: Partial<Line>) => void;
}) {
  const launched = !!l.batchId;
  // Repetido ou já lançado e desmarcado: não vai entrar — fica apagado e sem
  // o aviso de conferir o valor.
  const skipped = !launched && !l.checked && (flag?.kind === "repeat" || flag?.kind === "posted");
  const unsure = !l.row.amountSure && !l.amountEdited && !skipped;
  return (
    <tr style={launched || skipped ? { opacity: 0.55 } : undefined}>
      <td>
        <input
          type="checkbox"
          checked={l.checked}
          disabled={launched}
          onChange={(e) => onChange({ checked: e.target.checked })}
          aria-label={`Marcar linha ${n}`}
        />
      </td>
      <td>
        {launched ? (
          l.date.split("-").reverse().join("/")
        ) : (
          <DatePicker
            value={l.date}
            onChange={(date) => onChange({ date })}
            allowEmpty
            placeholder="dd/mm/aaaa"
            ariaLabel={`Data da linha ${n}`}
          />
        )}
      </td>
      <td>
        {l.row.label && (
          <div className="muted" style={{ fontSize: "0.72rem", marginBottom: 2 }}>
            {l.row.label}
            {multiImage && ` · print ${l.row.image + 1}`}
          </div>
        )}
        {launched ? (
          l.description
        ) : (
          <input
            value={l.description}
            onChange={(e) => onChange({ description: e.target.value })}
            aria-label={`Descrição da linha ${n}`}
            style={{ width: "100%", minWidth: 180 }}
          />
        )}
      </td>
      <td style={{ textAlign: "right" }}>
        {launched ? (
          brl(amountOf(l))
        ) : (
          <input
            value={l.amountText}
            onChange={(e) => onChange({ amountText: maskBrAmount(e.target.value), amountEdited: true })}
            inputMode="numeric"
            aria-label={`Valor da linha ${n}`}
            title={unsure ? "A leitura deste valor ficou incerta: confira com o print." : undefined}
            style={{
              width: "100%",
              textAlign: "right",
              ...(unsure ? { borderColor: "var(--warn)", background: "var(--warn-dim)" } : {}),
            }}
          />
        )}
        {l.row.direction && (
          <div className="muted" style={{ fontSize: "0.72rem", marginTop: 2 }}>
            {l.row.direction === "in" ? "entrada" : "saída"}
          </div>
        )}
      </td>
      <td>
        <Situation line={l} flag={flag} unsure={unsure} onConfirm={() => onChange({ amountEdited: true })} />
      </td>
    </tr>
  );
}

function Situation({
  line: l,
  flag,
  unsure,
  onConfirm,
}: {
  line: Line;
  flag: RowFlag | undefined;
  unsure: boolean;
  onConfirm: () => void;
}) {
  const items: React.ReactNode[] = [];
  if (l.batchId) items.push(<span key="ok" className="badge ok">✓ Lançado</span>);
  else {
    if (flag?.kind === "posted")
      items.push(
        <span key="p" className="badge warn" title={flag.description}>
          Já lançado
        </span>,
      );
    if (flag?.kind === "repeat")
      items.push(
        <span key="r" className="badge neutral" title="O mesmo lançamento aparece em outro print">
          Repetido do print {flag.image + 1}
        </span>,
      );
    if (flag?.kind === "similar")
      items.push(
        <span key="s" className="badge warn" title="Mesma data e valor já lançados com outra descrição">
          Parecido: {flag.description}
        </span>,
      );
    if (!isIsoDate(l.date)) items.push(<span key="d" className="badge err">Sem data</span>);
    else if (l.row.dateGuessed && l.date === l.row.date)
      items.push(
        <span key="g" className="muted" style={{ fontSize: "0.72rem" }}>
          data do print anterior
        </span>,
      );
    if (unsure)
      items.push(
        <button
          key="v"
          type="button"
          className="badge warn"
          onClick={onConfirm}
          title="A leitura deste valor ficou incerta. Confira com o print e toque aqui se estiver certo."
          style={{ border: 0, cursor: "pointer" }}
        >
          Confira o valor ✓
        </button>,
      );
  }
  return <div style={{ display: "flex", gap: "0.3rem", flexWrap: "wrap" }}>{items}</div>;
}

function AccountCards({
  accounts,
  value,
  onPick,
}: {
  accounts: Account[];
  value: string;
  onPick: (id: string) => void;
}) {
  return (
    <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap" }}>
      {accounts.map((a) => (
        <button
          key={a.id}
          type="button"
          onClick={() => onPick(a.id!)}
          aria-pressed={value === a.id}
          style={accountCard(value === a.id)}
        >
          {a.name}
        </button>
      ))}
    </div>
  );
}

const col: React.CSSProperties = { display: "flex", flexDirection: "column", gap: "0.2rem", flex: "1 1 160px" };
const small: React.CSSProperties = { padding: "0.3rem 0.75rem", fontSize: "0.85rem" };
