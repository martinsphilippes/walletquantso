import { describe, it, expect } from "vitest";
import { parseLine, splitLines } from "./parse";

// Terça-feira, 15/12/2026.
const TODAY = "2026-12-15";
const p = (s: string) => parseLine(s, TODAY);

describe("parseLine — baixa de um título pelo nome", () => {
  it("nome + pago", () => {
    const r = p("Rita chaves pago");
    expect(r.verb).toBe("paid");
    expect(r.bulk).toBeNull();
    expect(r.text).toBe("Rita chaves");
    expect(r.amount).toBeNull();
    expect(r.date).toBeNull();
  });

  it("verbo na frente, com artigo", () => {
    const r = p("paguei a Piaccere Pizzaria");
    expect(r.verb).toBe("paid");
    expect(r.text).toBe("Piaccere Pizzaria");
  });

  it("auxiliar colado no verbo some: 'foi pago', 'já paguei'", () => {
    expect(p("Rita Chaves foi pago").text).toBe("Rita Chaves");
    expect(p("já paguei Rita Chaves").text).toBe("Rita Chaves");
  });

  it("data do pagamento", () => {
    expect(p("Rita chaves pago ontem").date).toBe("2026-12-14");
    expect(p("Rita chaves pago anteontem").date).toBe("2026-12-13");
    expect(p("Rita chaves pago 12/12").date).toBe("2026-12-12");
    expect(p("Rita chaves pago dia 10").date).toBe("2026-12-10");
    expect(p("Rita chaves pago ontem").text).toBe("Rita chaves");
  });

  it("valor parcial", () => {
    const r = p("Rita chaves pago 200");
    expect(r.amount).toBe(200);
    expect(r.text).toBe("Rita chaves");
    expect(r.textWithAmount).toBe("Rita chaves 200");
  });

  it("recebido vira baixa de conta a receber", () => {
    const r = p("Qpaozinho recebido");
    expect(r.verb).toBe("received");
    expect(r.type).toBe("income");
    expect(r.text).toBe("Qpaozinho");
  });

  it("pontuação no fim não atrapalha", () => {
    expect(p("Rita chaves pago.").text).toBe("Rita chaves");
    expect(p("Rita chaves, pago!").text).toBe("Rita chaves");
  });
});

describe("parseLine — baixa em lote por vencimento", () => {
  it("contas a pagar hoje feito", () => {
    const r = p("Contas a pagar hoje feito");
    expect(r.verb).toBe("paid");
    expect(r.bulk).toEqual({ billKind: "payable", range: { start: TODAY, end: TODAY } });
  });

  it("sem data vale hoje", () => {
    expect(p("contas a pagar pago").bulk).toEqual({ billKind: "payable", range: { start: TODAY, end: TODAY } });
    expect(p("paguei tudo").bulk).toEqual({ billKind: "payable", range: { start: TODAY, end: TODAY } });
  });

  it("outra data e intervalo", () => {
    expect(p("contas a pagar 20/12 pago").bulk?.range).toEqual({ start: "2026-12-20", end: "2026-12-20" });
    expect(p("contas a pagar amanhã pagas").bulk?.range).toEqual({ start: "2026-12-16", end: "2026-12-16" });
    expect(p("contas a pagar 21/12 a 25/12 pago").bulk?.range).toEqual({ start: "2026-12-21", end: "2026-12-25" });
    expect(p("contas a pagar dia 20 pago").bulk?.range).toEqual({ start: "2026-12-20", end: "2026-12-20" });
  });

  it("jeitos de falar", () => {
    const today = { start: TODAY, end: TODAY };
    expect(p("contas de hoje pagas").bulk?.range).toEqual(today);
    expect(p("paguei as contas de hoje").bulk?.range).toEqual(today);
    expect(p("tudo de hoje pago").bulk?.range).toEqual(today);
    expect(p("hoje pago").bulk?.range).toEqual(today);
    expect(p("pagar hoje feito").bulk?.range).toEqual(today);
  });

  it("atrasadas", () => {
    expect(p("contas atrasadas pagas").bulk).toEqual({ billKind: "payable", range: "overdue" });
    expect(p("contas em atraso pagas").bulk).toEqual({ billKind: "payable", range: "overdue" });
  });

  it("a receber", () => {
    expect(p("contas a receber hoje recebido").bulk).toEqual({
      billKind: "receivable",
      range: { start: TODAY, end: TODAY },
    });
    expect(p("hoje recebido").bulk?.billKind).toBe("receivable");
  });

  it("sem verbo é só consulta (lista)", () => {
    const r = p("contas a pagar hoje");
    expect(r.verb).toBeNull();
    expect(r.bulk?.range).toEqual({ start: TODAY, end: TODAY });
  });

  it("'conta de luz paga' NÃO é lote: é o título da luz", () => {
    const r = p("conta de luz paga");
    expect(r.bulk).toBeNull();
    expect(r.text).toBe("conta de luz");
  });

  it("um número solto com verbo não vira dia do mês", () => {
    const r = p("35 pago");
    expect(r.bulk).toBeNull();
    expect(r.amount).toBe(35);
  });
});

describe("parseLine — lançamento novo", () => {
  it("valor na frente", () => {
    const r = p("35,90 almoço nubank");
    expect(r.verb).toBeNull();
    expect(r.amount).toBe(35.9);
    expect(r.text).toBe("almoço nubank");
    expect(r.type).toBeNull();
  });

  it("valor no fim", () => {
    const r = p("almoço 35");
    expect(r.amount).toBe(35);
    expect(r.text).toBe("almoço");
  });

  it("formatos de dinheiro", () => {
    expect(p("R$ 1.234,56 aluguel").amount).toBe(1234.56);
    expect(p("r$35 lanche").amount).toBe(35);
    expect(p("35.90 lanche").amount).toBe(35.9);
    expect(p("1.200 cliente").amount).toBe(1200);
    expect(p("lanche 35 reais").amount).toBe(35);
    expect(p("lanche 35 reais").text).toBe("lanche");
  });

  it("número que faz parte do nome: prefere o que tem centavos, depois o do começo, depois o do fim", () => {
    expect(p("uber 99 25,50")).toMatchObject({ amount: 25.5, text: "uber 99" });
    expect(p("25 uber 99")).toMatchObject({ amount: 25, text: "uber 99" });
    expect(p("uber 99 25")).toMatchObject({ amount: 25, text: "uber 99" });
  });

  it("tipo pela frase", () => {
    expect(p("gastei 35 de almoço")).toMatchObject({ type: "expense", amount: 35, text: "almoço" });
    expect(p("receita 1200 cliente João")).toMatchObject({ type: "income", amount: 1200, text: "cliente João" });
    expect(p("+500 venda")).toMatchObject({ type: "income", amount: 500, text: "venda" });
    expect(p("paguei 35 almoço")).toMatchObject({ verb: "paid", type: "expense", amount: 35, text: "almoço" });
    expect(p("recebi 1.200 cliente João")).toMatchObject({ verb: "received", type: "income", amount: 1200 });
  });

  it("data do lançamento", () => {
    expect(p("35 almoço ontem")).toMatchObject({ amount: 35, text: "almoço", date: "2026-12-14" });
    expect(p("12/12 mercado 80,00")).toMatchObject({ amount: 80, text: "mercado", date: "2026-12-12" });
  });

  it("só texto, sem valor nem verbo", () => {
    expect(p("oi tudo bem")).toMatchObject({ verb: null, amount: null, bulk: null });
  });
});

describe("splitLines", () => {
  it("separa por linha, ponto e vírgula e ' / '", () => {
    expect(splitLines("Rita chaves pago / Piaccere Pizzaria pago")).toEqual([
      "Rita chaves pago",
      "Piaccere Pizzaria pago",
    ]);
    expect(splitLines("a pago\nb pago; c pago")).toEqual(["a pago", "b pago", "c pago"]);
  });

  it("não quebra datas", () => {
    expect(splitLines("contas a pagar 20/12 pago")).toEqual(["contas a pagar 20/12 pago"]);
  });

  it("limita a quantidade de linhas", () => {
    expect(splitLines(Array.from({ length: 30 }, (_, i) => `x${i} pago`).join("\n"))).toHaveLength(10);
  });
});
