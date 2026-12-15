// Rolagem interna — modo de teste para o iPad, ligado em Configurações.
//
// No app da tela de início do iPad com teclado físico, o iPadOS 26 às vezes
// age como se o teclado da tela estivesse aberto e sobe a página sozinho ao
// digitar. Neste modo a página fica parada (o <body> preso à janela) e quem
// rola é a coluna principal do app (.main-col), com a barra de cima presa no
// topo dela — um contorno relatado para esse defeito, ainda sem confirmação.
// Vale só para o aparelho em que foi ligado (guardado no próprio aparelho).
//
// O CSS do modo está em globals.css (html.inner-scroll). Só vale nas telas
// com o menu lateral; a tela Rápido continua rolando a página.

export const INNER_SCROLL_KEY = "wq.innerScroll";
const CLASS = "inner-scroll";

/** Script do <head>: liga o modo antes de a tela aparecer (sem pular). */
export const INNER_SCROLL_BOOT = `try{if(localStorage.getItem(${JSON.stringify(INNER_SCROLL_KEY)})==="1")document.documentElement.classList.add(${JSON.stringify(CLASS)})}catch(e){}`;

export function innerScrollOn(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains(CLASS);
}

/** Quem rola a tela agora: a coluna principal (modo ligado) ou a página. */
export function scroller(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const main = innerScrollOn() ? document.querySelector<HTMLElement>(".main-col") : null;
  return main ?? (document.scrollingElement as HTMLElement | null);
}

/** Liga ou desliga, mantendo o ponto da tela em que se estava. */
export function setInnerScroll(on: boolean): void {
  const y = scroller()?.scrollTop ?? 0;
  try {
    if (on) localStorage.setItem(INNER_SCROLL_KEY, "1");
    else localStorage.removeItem(INNER_SCROLL_KEY);
  } catch {
    /* modo privado: vale só até fechar o app */
  }
  document.documentElement.classList.toggle(CLASS, on);
  const el = scroller();
  if (el) el.scrollTop = y;
}

/** Volta ao topo da tela, em qualquer um dos modos. */
export function scrollToTop(smooth = true): void {
  scroller()?.scrollTo({ top: 0, behavior: smooth ? "smooth" : "auto" });
}
