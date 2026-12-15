import { describe, expect, it } from "vitest";
import { MENU, menuCommand, menuMarkup, menuPlaceholder } from "./menu";

describe("botões fixos do chat privado", () => {
  it("cada botão vira o seu comando", () => {
    expect(MENU.flat().map((m) => [m.text, menuCommand(m.text)])).toEqual([
      ["📋 A pagar hoje", "/pagar hoje"],
      ["📅 A pagar amanhã", "/pagar amanhã"],
      ["📊 Resumo do dia", "/tudo"],
      ["❓ Ajuda", "/ajuda"],
    ]);
  });

  it("aceita o texto digitado sem emoji, sem acento ou em maiúsculas", () => {
    expect(menuCommand("a pagar amanha")).toBe("/pagar amanhã");
    expect(menuCommand("  AJUDA ")).toBe("/ajuda");
    expect(menuCommand("Resumo do dia!")).toBe("/tudo");
    expect(menuCommand("📋A pagar hoje")).toBe("/pagar hoje");
  });

  it("o resto não é botão (vai para o robô como pedido)", () => {
    expect(menuCommand("Casa pago")).toBeNull();
    expect(menuCommand("contas a pagar hoje feito")).toBeNull();
    expect(menuCommand("a pagar hoje feito")).toBeNull();
    expect(menuCommand("")).toBeNull();
  });

  it("teclado no formato da Bot API: fixo e compacto", () => {
    expect(menuMarkup("Ex.: Casa pago")).toEqual({
      keyboard: [
        [{ text: "📋 A pagar hoje" }, { text: "📅 A pagar amanhã" }],
        [{ text: "📊 Resumo do dia" }, { text: "❓ Ajuda" }],
      ],
      is_persistent: true,
      resize_keyboard: true,
      input_field_placeholder: "Ex.: Casa pago",
    });
  });

  it("dica do campo: com o primeiro centro, sem passar de 64 caracteres", () => {
    expect(menuPlaceholder(["Casa", "Obra"])).toBe("Ex.: Casa pago · 35,90 almoço");
    const long = "Centro de distribuição da região metropolitana";
    expect(menuPlaceholder([long])).toBe(`Ex.: ${long} pago`);
    const huge = "x".repeat(80);
    expect(menuPlaceholder([huge])).toBe("Ex.: contas a pagar hoje feito · 35,90 almoço");
    expect(menuPlaceholder([])).toBe("Ex.: contas a pagar hoje feito · 35,90 almoço");
    for (const c of [["Casa"], [long], [huge], []]) expect(menuPlaceholder(c).length).toBeLessThanOrEqual(64);
  });
});
