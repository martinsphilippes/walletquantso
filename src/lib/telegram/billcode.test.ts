import { describe, expect, it } from "vitest";
import { billCode, parseSettleLink, settleLink } from "./billcode";

describe("link de baixa de um título (/baixa_<código>)", () => {
  it("o código tem 6 caracteres (0-9, a-z) e é sempre o mesmo para o mesmo título", () => {
    const c = billCode("aZ3kD9fQx1LmN0pQrS2t");
    expect(c).toMatch(/^[0-9a-z]{6}$/);
    expect(billCode("aZ3kD9fQx1LmN0pQrS2t")).toBe(c);
    expect(settleLink("aZ3kD9fQx1LmN0pQrS2t")).toBe(`/baixa_${c}`);
  });

  it("ids parecidos dão códigos diferentes (não depende do formato do id)", () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `ride-2026-12-${i}`);
    expect(new Set(ids.map(billCode)).size).toBe(ids.length);
    expect(billCode("a")).not.toBe(billCode("b"));
  });

  it("lê o comando como o Telegram manda: com ou sem @robô, em qualquer caixa", () => {
    expect(parseSettleLink("/baixa_k3f9a2")).toBe("k3f9a2");
    expect(parseSettleLink("/baixa_K3F9A2")).toBe("k3f9a2");
    expect(parseSettleLink("/baixa_k3f9a2@walletquantso_bot")).toBe("k3f9a2");
  });

  it("o resto não é link de baixa", () => {
    expect(parseSettleLink("/baixa_")).toBeNull();
    expect(parseSettleLink("/baixa_k3f9a")).toBeNull();
    expect(parseSettleLink("/baixa_k3f9a2x")).toBeNull();
    expect(parseSettleLink("/baixar_k3f9a2")).toBeNull();
    expect(parseSettleLink("/pagar")).toBeNull();
  });
});
