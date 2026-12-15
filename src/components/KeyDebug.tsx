"use client";

// Teste do teclado: um quadro pequeno no canto da tela que mostra o que o app
// recebe do teclado, cada tecla e para onde o foco vai. Liga e desliga tocando
// na versão, no rodapé do menu lateral. Serve para ver, no próprio aparelho de
// quem usa, o que acontece quando o TAB ou outra tecla não faz o esperado.
//
// Não pega foco nem toque (só o botão Fechar), para não mudar o que está
// sendo testado. Lembra se está ligado no próprio aparelho.
//
// Mostra também as medidas da tela: altura da janela, quanto dela está à
// vista e quanto está reservado para o teclado da tela. No iPad com teclado
// físico, no app da tela de início, o iPadOS 26 às vezes reserva espaço para
// um teclado que nem aparece: a página sobe sozinha ao digitar e sobra uma
// área vazia embaixo. Se a página rolar sozinha logo depois de uma tecla, o
// quadro anota quanto.

import { useEffect, useState } from "react";
import { isAppleTouch } from "@/lib/ui/device";
import { innerScrollOn, scroller } from "@/lib/ui/inner-scroll";

const STORE = "wq.keydebug";
/** Evento que liga e desliga o quadro (disparado pela versão no menu). */
export const KEY_DEBUG_TOGGLE = "wq:keydebug";
const MAX_LINES = 12;

function describe(el: EventTarget | Element | null): string {
  if (!(el instanceof HTMLElement) || el === document.body) return "nenhum campo";
  const label =
    el.closest("label")?.querySelector("span")?.textContent?.trim() ||
    el.getAttribute("aria-label") ||
    (el instanceof HTMLInputElement ? el.placeholder : "") ||
    el.textContent?.trim().slice(0, 24) ||
    "";
  const kind =
    el.dataset.picker !== undefined
      ? "caixa"
      : el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
        ? "campo"
        : el instanceof HTMLSelectElement
          ? "lista do sistema"
          : el instanceof HTMLButtonElement
            ? "botão"
            : el.tagName.toLowerCase();
  return label ? `${kind} "${label}"` : kind;
}

function browserName(): string {
  const ua = navigator.userAgent;
  if (/CriOS/.test(ua)) return "Chrome";
  if (/FxiOS/.test(ua)) return "Firefox";
  if (/EdgiOS/.test(ua)) return "Edge";
  if ((navigator as Navigator & { standalone?: boolean }).standalone) return "app da tela de início";
  if (/Safari/.test(ua)) return "Safari";
  return "navegador";
}

const clock = () => new Date().toLocaleTimeString("pt-BR");

/**
 * Onde a parte à vista começa no conteúdo (px). Com a rolagem interna, soma
 * quanto a coluna principal rolou: a tela "andar" pode vir de qualquer um.
 */
const pageTop = () =>
  (window.visualViewport?.pageTop ?? window.scrollY) + (innerScrollOn() ? (scroller()?.scrollTop ?? 0) : 0);

/** Medidas da tela agora, em uma linha. */
function screenInfo(): string {
  const vv = window.visualViewport;
  const full = document.documentElement.clientHeight;
  // Espaço livre acima dos botões da barra de cima (barra de status + faixa
  // borrada do app da tela de início): mostra se a folga do topo pegou.
  const bar = document.querySelector<HTMLElement>(".topbar");
  const top = bar ? ` · topo ${Math.round(parseFloat(getComputedStyle(bar).paddingTop) || 0)} px` : "";
  const mode = innerScrollOn() ? " · rolagem interna" : "";
  if (!vv) return `janela ${full} px · rolagem ${Math.round(pageTop())}${top}${mode}`;
  const shown = Math.round(vv.height * vv.scale);
  const reserved = full - shown;
  return (
    `janela ${full} px · à vista ${shown} px · deslocada ${Math.round(vv.offsetTop)} px · rolagem ${Math.round(pageTop())}` +
    top +
    mode +
    (reserved > 120 ? ` · reservado p/ teclado ${reserved} px` : "")
  );
}

export function KeyDebug() {
  const [on, setOn] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [focus, setFocus] = useState("");
  const [info, setInfo] = useState("");
  const [screen, setScreen] = useState("");
  // Canto de baixo da parte à vista: o quadro fica ali mesmo quando o iPad
  // desloca o que é fixo na janela (o defeito que ele mede). Continua em
  // posição fixa, para não aumentar a página; só compensa o deslocamento.
  const [spot, setSpot] = useState<{ left: number; bottom: number } | null>(null);

  useEffect(() => {
    try {
      setOn(localStorage.getItem(STORE) === "1");
    } catch {
      /* sem armazenamento: começa desligado */
    }
    const toggle = () =>
      setOn((was) => {
        const next = !was;
        try {
          localStorage.setItem(STORE, next ? "1" : "0");
        } catch {
          /* só não lembra */
        }
        return next;
      });
    window.addEventListener(KEY_DEBUG_TOGGLE, toggle);
    return () => window.removeEventListener(KEY_DEBUG_TOGGLE, toggle);
  }, []);

  useEffect(() => {
    if (!on) return;
    setLines([]);
    setInfo(
      `Versão ${process.env.NEXT_PUBLIC_BUILD_SHA ?? "dev"} · ${browserName()} · ${
        isAppleTouch() ? "iPad/iPhone" : "computador"
      } · toque ${navigator.maxTouchPoints}`,
    );
    const push = (s: string) => setLines((prev) => [`${clock()}  ${s}`, ...prev].slice(0, MAX_LINES));
    // Tecla de digitar (letra, número, apagar): a página não deveria rolar
    // por causa dela. O TAB e as setas rolam de propósito (o foco anda).
    let typed = { at: 0, name: "", top: 0 };
    let settle = 0;
    const onKey = (e: KeyboardEvent) => {
      const where = describe(e.target);
      const mods = `${e.shiftKey ? "Shift+" : ""}${e.altKey ? "Alt+" : ""}${e.ctrlKey ? "Ctrl+" : ""}${e.metaKey ? "Cmd+" : ""}`;
      const name = e.key === " " ? "Espaço" : e.key;
      if (e.key.length === 1 || e.key === "Backspace" || e.key === "Delete") {
        typed = { at: Date.now(), name, top: pageTop() };
      }
      // Lido depois que o app tratou a tecla.
      setTimeout(() => push(`tecla ${mods}${name} em ${where}${e.defaultPrevented ? " · o app tratou" : ""}`), 0);
    };
    const onFocusIn = (e: FocusEvent) => push(`foco foi para ${describe(e.target)}`);
    const placeBox = () => {
      const v = window.visualViewport;
      setSpot(v ? { left: Math.round(v.offsetLeft), bottom: Math.round(v.offsetTop + v.height) } : null);
    };
    placeBox();
    // A página rolou até 1 s depois de uma tecla de digitar: anota quanto,
    // quando ela parar.
    const onMove = () => {
      placeBox();
      if (!typed.at || Date.now() - typed.at > 1000) return;
      window.clearTimeout(settle);
      settle = window.setTimeout(() => {
        const moved = Math.round(pageTop() - typed.top);
        if (Math.abs(moved) >= 30) {
          push(`a página rolou sozinha ${Math.abs(moved)} px para ${moved > 0 ? "baixo" : "cima"} depois da tecla ${typed.name}`);
        }
        typed = { at: 0, name: "", top: 0 };
      }, 250);
    };
    const vv = window.visualViewport;
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocusIn, true);
    // Captura: pega também a rolagem da coluna principal (rolagem interna).
    document.addEventListener("scroll", onMove, true);
    vv?.addEventListener("scroll", onMove);
    vv?.addEventListener("resize", onMove);
    const tick = window.setInterval(() => {
      setFocus(describe(document.activeElement));
      setScreen(screenInfo());
      placeBox();
    }, 400);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("scroll", onMove, true);
      vv?.removeEventListener("scroll", onMove);
      vv?.removeEventListener("resize", onMove);
      window.clearInterval(tick);
      window.clearTimeout(settle);
    };
  }, [on]);

  if (!on) return null;
  return (
    <div
      className="key-debug"
      role="status"
      style={
        spot
          ? {
              left: `calc(${spot.left}px + max(8px, env(safe-area-inset-left, 0px)))`,
              top: `calc(${spot.bottom}px - 8px - env(safe-area-inset-bottom, 0px))`,
              bottom: "auto",
              transform: "translateY(-100%)",
            }
          : undefined
      }
    >
      <div className="key-debug-head">
        <strong>Teste do teclado</strong>
        <button
          type="button"
          tabIndex={-1}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => window.dispatchEvent(new Event(KEY_DEBUG_TOGGLE))}
        >
          Fechar
        </button>
      </div>
      <div className="muted">{info}</div>
      <div>Foco agora: {focus || "nenhum campo"}</div>
      {screen && <div>Tela: {screen}</div>}
      {lines.length === 0 ? (
        <div className="muted">Toque num campo e aperte TAB para ver o que acontece.</div>
      ) : (
        lines.map((l, i) => <div key={i}>{l}</div>)
      )}
    </div>
  );
}
