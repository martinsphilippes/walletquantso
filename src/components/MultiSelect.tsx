"use client";

// Seleção múltipla compacta: um botão ("Todos", o nome escolhido ou "3
// selecionados") que abre uma lista com caixas de marcar. Usada nos filtros
// de coluna das tabelas e no filtro de contas de Lançamentos.
//
// A lista abre num portal preso à página, junto do botão (usePopover): não é
// cortada nem cria rolagem dentro das tabelas com rolagem horizontal, rola
// junto com o botão, não sai do lugar quando o iPad desloca a tela (teclado)
// e um toque nela não aciona o <label> que envolve o filtro.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { popoverStyle, usePopover } from "@/components/usePopover";

export interface MultiOption {
  value: string;
  label: string;
}

export function MultiSelect({
  options,
  selected,
  onChange,
  allLabel = "Todos",
  style,
}: {
  options: MultiOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  /** Texto do botão sem nada marcado (= sem filtro). */
  allLabel?: string;
  style?: React.CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Barra de botões (~50 px) mais um item (~37 px) por opção, até 360 px.
  const wanted = Math.min(360, 52 + Math.max(1, options.length) * 37);
  const { pos, place } = usePopover(
    open,
    btnRef,
    { width: 260, wanted, minHeight: 160 },
    () => setOpen(false),
  );

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      setOpen(false);
    };
    // Tab segue para o próximo campo e fecha a lista. Esc fecha só a lista:
    // ouvido antes dos outros (captura) e marcado como já usado, para a
    // janela sobreposta em volta não fechar junto.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        if (!panelRef.current?.contains(document.activeElement)) setOpen(false);
        return;
      }
      if (e.key !== "Escape") return;
      e.preventDefault();
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const chosen = new Set(selected);
  const label =
    selected.length === 0
      ? allLabel
      : selected.length === 1
        ? (options.find((o) => o.value === selected[0])?.label ?? selected[0])
        : `${selected.length} selecionados`;

  const toggle = (v: string) => {
    const next = chosen.has(v) ? selected.filter((x) => x !== v) : [...selected, v];
    onChange(next);
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => {
          if (open) setOpen(false);
          else if (place()) setOpen(true);
        }}
        title={selected.length > 1 ? selected.map((v) => options.find((o) => o.value === v)?.label ?? v).join(", ") : undefined}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.35rem",
          width: "100%",
          minWidth: 0,
          padding: "0.2rem 0.35rem",
          borderRadius: 5,
          border: `1px solid ${selected.length > 0 ? "var(--focus)" : "var(--border)"}`,
          background: "var(--bg)",
          color: "var(--text)",
          font: "inherit",
          fontSize: "0.74rem",
          fontWeight: selected.length > 0 ? 600 : 400,
          textAlign: "left",
          cursor: "pointer",
          ...style,
        }}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
        <span aria-hidden style={{ opacity: 0.6, fontSize: "0.7em" }}>▾</span>
      </button>
      {open && pos && typeof document !== "undefined" && createPortal(
        <div
          ref={panelRef}
          role="listbox"
          aria-multiselectable
          style={{
            ...popoverStyle(pos),
            overflowY: "auto",
            zIndex: 1000,
            background: "var(--surface)",
            color: "var(--text)",
            border: "1px solid var(--border)",
            borderRadius: 10,
            boxShadow: "0 8px 24px rgba(0,0,0,0.35)",
            padding: "0.35rem",
            fontSize: "0.9rem",
            fontWeight: 400,
            textAlign: "left",
          }}
        >
          <div style={{ display: "flex", gap: "0.4rem", padding: "0.2rem 0.25rem 0.4rem", borderBottom: "1px solid var(--border)", marginBottom: "0.25rem" }}>
            <button
              type="button"
              onClick={() => onChange([])}
              style={{ background: "var(--border)", padding: "0.25rem 0.6rem", fontSize: "0.8rem" }}
            >
              Todos
            </button>
            <button
              type="button"
              onClick={() => onChange(options.map((o) => o.value))}
              style={{ background: "var(--border)", padding: "0.25rem 0.6rem", fontSize: "0.8rem" }}
            >
              Marcar todos
            </button>
            <button
              type="button"
              className="btn-primary"
              onClick={() => setOpen(false)}
              style={{ marginLeft: "auto", padding: "0.25rem 0.6rem", fontSize: "0.8rem" }}
            >
              OK
            </button>
          </div>
          {options.length === 0 && <div className="muted" style={{ padding: "0.5rem" }}>Nada para filtrar.</div>}
          {options.map((o) => (
            <label
              key={o.value}
              role="option"
              aria-selected={chosen.has(o.value)}
              style={{
                display: "flex",
                alignItems: "center",
                gap: "0.55rem",
                padding: "0.45rem 0.5rem",
                borderRadius: 6,
                cursor: "pointer",
                background: chosen.has(o.value) ? "var(--border)" : "transparent",
              }}
            >
              <input
                type="checkbox"
                checked={chosen.has(o.value)}
                onChange={() => toggle(o.value)}
                style={{ width: 18, height: 18, margin: 0, flex: "none" }}
              />
              <span>{o.label}</span>
            </label>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}
