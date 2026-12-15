// Onde abre uma lista ou o calendário junto de um campo (lógica pura).
//
// Tudo em coordenadas da página: px a partir do canto de cima da página, não
// da janela. A lista fica presa à página (position: absolute no <body>) e
// rola junto com ela; quem mede o campo e a parte à vista é usePopover.ts.
//
// A lista abre abaixo do campo quando cabe inteira ali ou quando ali há mais
// espaço que acima; senão, acima. Depois de aberta, ela mantém o lado (não
// pula de baixo para cima enquanto a página rola), só ajusta a altura.

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PopoverPlace {
  left: number;
  /**
   * Abrindo abaixo do campo: onde fica o topo da lista. Abrindo acima: onde
   * fica a base da lista (ela sobe a partir dali com translateY(-100%), então
   * encosta no campo seja qual for a altura real dela).
   */
  top: number;
  above: boolean;
  width: number;
  maxHeight: number;
}

export interface PlaceOptions {
  /** Largura da lista (diminui se a parte à vista for mais estreita). */
  width: number;
  /** Altura que a lista gostaria de ter (inteira, sem rolar por dentro). */
  wanted: number;
  /** Altura mínima: com menos espaço, a lista rola por dentro. */
  minHeight: number;
  /** Espaço entre o campo e a lista. */
  gap?: number;
  /** Folga até a borda da parte à vista. */
  margin?: number;
  /** Lado já escolhido (a lista aberta não troca de lado ao rolar). */
  side?: "above" | "below";
}

/** Posição da lista junto do campo `anchor`, com a página à vista em `view`. */
export function placePopover(anchor: Box, view: Box, o: PlaceOptions): PopoverPlace {
  const gap = o.gap ?? 4;
  const margin = o.margin ?? 8;
  const width = Math.max(0, Math.min(o.width, view.width - 2 * margin));
  const minLeft = view.left + margin;
  const maxLeft = view.left + view.width - margin - width;
  const left = Math.max(minLeft, Math.min(anchor.left, maxLeft));

  const anchorBottom = anchor.top + anchor.height;
  const roomBelow = view.top + view.height - anchorBottom - gap - margin;
  const roomAbove = anchor.top - view.top - gap - margin;
  const side = o.side ?? (roomBelow >= o.wanted || roomBelow >= roomAbove ? "below" : "above");
  const room = side === "below" ? roomBelow : roomAbove;
  const minHeight = Math.min(o.minHeight, o.wanted);
  const maxHeight = Math.max(minHeight, Math.min(o.wanted, room));

  return side === "below"
    ? { left, top: anchorBottom + gap, above: false, width, maxHeight }
    : { left, top: anchor.top - gap, above: true, width, maxHeight };
}

/** Mesma posição (diferença menor que meio pixel): evita redesenhar à toa. */
export function samePlace(a: PopoverPlace | null, b: PopoverPlace | null): boolean {
  if (!a || !b) return a === b;
  const near = (x: number, y: number) => Math.abs(x - y) < 0.5;
  return (
    a.above === b.above &&
    near(a.left, b.left) &&
    near(a.top, b.top) &&
    near(a.width, b.width) &&
    near(a.maxHeight, b.maxHeight)
  );
}
