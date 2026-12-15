"use client";

// Posição das listas e do calendário que abrem junto de um campo: caixas de
// escolha (SelectBox), datas (DatePicker) e filtros de coluna (MultiSelect).
//
// Por que presa à página, e não em posição fixa na janela: no iPad, no app da
// tela de início com teclado físico, o iPadOS 26 às vezes age como se o
// teclado da tela estivesse aberto (sem ele aparecer) e desloca a parte da
// página que aparece em relação à janela. Aí tudo o que é fixo na janela sai
// do lugar (a barra de cima some da tela) e o calendário abria centenas de
// pixels acima do campo. Presa à página (position: absolute no <body>), a
// lista fica onde o campo está e rola junto com ele, sem depender da janela.
//
// O campo é medido contra o canto da própria página (o <html>): se o Safari
// errar as medidas com o teclado "aberto", o erro vale igual para os dois e
// se cancela. A parte à vista só decide o lado (abaixo ou acima) e a altura.
//
// Com a lista aberta, a posição é conferida a cada quadro de animação: ela
// acompanha o campo quando a página ou uma tabela com rolagem rolam, quando
// algo acima dele muda de tamanho e quando a tela gira.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  placePopover,
  samePlace,
  type Box,
  type PlaceOptions,
  type PopoverPlace,
} from "@/lib/ui/popover";

/** Retângulo do elemento na página (px a partir do canto dela); null se escondido. */
function pageRect(el: Element): Box | null {
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return null;
  const origin = document.documentElement.getBoundingClientRect();
  return { left: r.left - origin.left, top: r.top - origin.top, width: r.width, height: r.height };
}

/**
 * Parte da página que está à vista. A altura é a da tela inteira, sem
 * descontar teclado: as caixas do app não abrem o teclado da tela (inputMode
 * "none"), e o iPad às vezes desconta um teclado que nem aparece.
 *
 * O topo fica de fora: a barra de cima (presa no topo) e, no app da tela de
 * início do iPhone/iPad, a faixa que o sistema borra e onde o toque não chega.
 * O CSS publica essa altura em scroll-padding-top do <html> (globals.css).
 */
function visiblePage(): Box {
  const vv = window.visualViewport;
  const scale = vv?.scale || 1;
  const top = vv ? vv.pageTop : window.scrollY;
  const height = document.documentElement.clientHeight / scale;
  const reserved = Math.min(
    parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0,
    height / 2,
  );
  return {
    left: vv ? vv.pageLeft : window.scrollX,
    top: top + reserved,
    width: vv ? vv.width : window.innerWidth,
    height: height - reserved,
  };
}

/** Estilo da lista aberta na posição calculada (o portal vai no <body>). */
export function popoverStyle(p: PopoverPlace): React.CSSProperties {
  return {
    position: "absolute",
    left: p.left,
    top: p.top,
    width: p.width,
    maxHeight: p.maxHeight,
    transform: p.above ? "translateY(-100%)" : undefined,
  };
}

/**
 * `place()` mede e posiciona na hora de abrir (false se o campo está
 * escondido: não abre). Com `open`, a lista segue o campo; se o campo some
 * da tela (escondido), chama `onLost`.
 */
export function usePopover(
  open: boolean,
  anchorRef: React.RefObject<HTMLElement | null>,
  options: PlaceOptions | ((anchor: Box) => PlaceOptions),
  onLost: () => void,
) {
  const [pos, setPos] = useState<PopoverPlace | null>(null);
  /** Lado escolhido ao abrir (mantido enquanto a lista está aberta). */
  const side = useRef<"above" | "below" | undefined>(undefined);
  const latest = useRef({ options, onLost });
  useEffect(() => {
    latest.current = { options, onLost };
  });

  const measure = useCallback(
    (keepSide: boolean): PopoverPlace | null => {
      const el = anchorRef.current;
      const anchor = el ? pageRect(el) : null;
      if (!anchor) return null;
      const opts = latest.current.options;
      const base = typeof opts === "function" ? opts(anchor) : opts;
      return placePopover(anchor, visiblePage(), keepSide && side.current ? { ...base, side: side.current } : base);
    },
    [anchorRef],
  );

  const place = useCallback((): boolean => {
    const next = measure(false);
    if (!next) return false;
    side.current = next.above ? "above" : "below";
    setPos(next);
    return true;
  }, [measure]);

  useEffect(() => {
    if (!open) return;
    let frame = 0;
    const tick = () => {
      const next = measure(true);
      if (!next) {
        latest.current.onLost();
        return;
      }
      side.current = next.above ? "above" : "below";
      setPos((prev) => (samePlace(prev, next) ? prev : next));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    // A tela girou ou mudou de tamanho: escolhe o lado de novo.
    const rechoose = () => {
      side.current = undefined;
    };
    window.addEventListener("resize", rechoose);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", rechoose);
    };
  }, [open, measure]);

  return { pos, place };
}
