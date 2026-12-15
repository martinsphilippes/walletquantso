import { describe, it, expect } from "vitest";
import { placePopover, samePlace, type Box } from "./popover";

// Página com 1210 x 834 à vista (iPad deitado), rolada 2000 px para baixo.
const view: Box = { left: 0, top: 2000, width: 1210, height: 834 };
const field = (top: number, left = 560): Box => ({ left, top, width: 220, height: 30 });
const calendar = { width: 312, wanted: 420, minHeight: 240 };

describe("placePopover", () => {
  it("abre abaixo do campo, encostado nele, quando cabe", () => {
    const p = placePopover(field(2100), view, calendar);
    expect(p.above).toBe(false);
    expect(p.top).toBe(2100 + 30 + 4);
    expect(p.left).toBe(560);
    expect(p.maxHeight).toBe(420);
  });

  it("abre acima quando embaixo não cabe e em cima há mais espaço", () => {
    // Campo na parte de baixo da tela (como o da data no painel Pagar).
    const p = placePopover(field(2557), view, calendar);
    expect(p.above).toBe(true);
    // A base da lista fica logo acima do campo, não no alto da página.
    expect(p.top).toBe(2557 - 4);
    expect(p.maxHeight).toBe(420);
  });

  it("com pouco espaço dos dois lados, fica com o maior e rola por dentro", () => {
    const short: Box = { left: 0, top: 0, width: 1210, height: 500 };
    const p = placePopover(field(200), short, calendar);
    // Abaixo: 500 - 230 - 4 - 8 = 258; acima: 200 - 4 - 8 = 188.
    expect(p.above).toBe(false);
    expect(p.maxHeight).toBe(258);
  });

  it("nunca fica menor que a altura mínima", () => {
    const tiny: Box = { left: 0, top: 0, width: 1210, height: 300 };
    const p = placePopover(field(130), tiny, calendar);
    expect(p.maxHeight).toBe(240);
  });

  it("campo abaixo da parte à vista: abre acima, ainda junto do campo", () => {
    const p = placePopover(field(3200), view, calendar);
    expect(p.above).toBe(true);
    expect(p.top).toBe(3196);
  });

  it("não passa da borda direita nem da esquerda", () => {
    expect(placePopover(field(2100, 1100), view, calendar).left).toBe(1210 - 8 - 312);
    expect(placePopover(field(2100, -40), view, calendar).left).toBe(8);
  });

  it("em tela estreita, a lista encolhe para caber", () => {
    const phone: Box = { left: 0, top: 0, width: 300, height: 600 };
    const p = placePopover(field(100, 0), phone, calendar);
    expect(p.width).toBe(284);
    expect(p.left).toBe(8);
  });

  it("aberta, mantém o lado escolhido mesmo que o outro fique melhor", () => {
    const p = placePopover(field(2100), view, { ...calendar, side: "above" });
    expect(p.above).toBe(true);
    expect(p.top).toBe(2096);
    // Acima só há 2100 - 2000 - 12 = 88 px: usa a altura mínima e rola.
    expect(p.maxHeight).toBe(240);
  });

  it("lista curta não ganha altura mínima maior do que precisa", () => {
    const p = placePopover(field(2780), view, { width: 200, wanted: 84, minHeight: 120 });
    expect(p.maxHeight).toBe(84);
  });
});

describe("samePlace", () => {
  it("ignora diferenças menores que meio pixel", () => {
    const a = placePopover(field(2100), view, calendar);
    expect(samePlace(a, { ...a, top: a.top + 0.3 })).toBe(true);
    expect(samePlace(a, { ...a, top: a.top + 2 })).toBe(false);
    expect(samePlace(a, { ...a, above: true })).toBe(false);
    expect(samePlace(null, null)).toBe(true);
    expect(samePlace(a, null)).toBe(false);
  });
});
