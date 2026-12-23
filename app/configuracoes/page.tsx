"use client";
import { PanelHead } from "@/components/PanelHead";

// WalletQuantso — Configurações: notificações pelo Telegram.
//
// O dono vincula o próprio Telegram ao robô (link t.me com código de uma
// vez) e passa a receber, todo dia de manhã, as contas a pagar em aberto
// agrupadas por conta financeira — e, no chat privado, a dar baixa em
// títulos e lançar despesas/receitas escrevendo. Tudo passa pelo servidor
// (/api/telegram), que guarda a vinculação com o Admin SDK.

import { useCallback, useEffect, useState } from "react";
import { LoginGate } from "@/components/LoginGate";
import { useAuth } from "@/services/auth-context";
import { innerScrollOn, setInnerScroll } from "@/lib/ui/inner-scroll";
import { KEY_DEBUG_TOGGLE } from "@/components/KeyDebug";

interface TelegramState {
  configured: string | null;
  botUsername: string | null;
  linked: boolean;
  chatName: string | null;
  enabled: boolean;
  linkCode: string | null;
  linkUrl: string | null;
  lastSentAt: number | null;
  lastError: string | null;
}

export default function Page() {
  return (
    <>
      <h1>Configurações</h1>
      <LoginGate>
        <TelegramPanel />
        <InnerScrollPanel />
      </LoginGate>
    </>
  );
}

function TelegramPanel() {
  const { user, restricted } = useAuth();
  const [st, setSt] = useState<TelegramState | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  const call = useCallback(
    async (action?: string) => {
      if (!user) return;
      const idToken = await user.getIdToken();
      const res = await fetch("/api/telegram/settings", {
        method: action ? "POST" : "GET",
        headers: { authorization: `Bearer ${idToken}`, "content-type": "application/json" },
        body: action ? JSON.stringify({ action }) : undefined,
      });
      const json = (await res.json()) as TelegramState & { error?: string; messages?: number };
      if (!res.ok) throw new Error(json.error || "Falha ao falar com o servidor.");
      setSt(json);
      return json;
    },
    [user],
  );

  useEffect(() => {
    call().catch((err) => setMsg(`❌ ${(err as Error).message}`));
  }, [call]);

  async function run(action: string, okText: (r: TelegramState & { messages?: number }) => string) {
    setBusy(true);
    setMsg("");
    try {
      const r = await call(action);
      if (r) setMsg(okText(r));
    } catch (err) {
      setMsg(`❌ ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  if (restricted) {
    return <p className="muted">Configurações disponíveis só para o dono da conta.</p>;
  }

  const when = (t: number | null) =>
    t ? new Date(t).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }) : "—";

  return (
    <div className="panel">
      <PanelHead id="telegram" title="Notificações no Telegram" />
      <p className="muted" style={{ marginTop: 0 }}>
        Todo dia às <strong>7h</strong> o robô manda três mensagens: as <strong>contas a pagar em aberto,
        agrupadas por conta</strong> (atrasadas em vermelho, vencendo hoje em amarelo), os{" "}
        <strong>gastos do mês até hoje, por categoria</strong> (com subcategorias e percentual) e o{" "}
        <strong>resultado do mês por centro de custo</strong> (receitas, despesas e saldo de cada um). No
        Telegram, mande <code>/tudo</code> para receber os três a qualquer hora, ou <code>/contas</code>,{" "}
        <code>/gastos</code> e <code>/centros</code> para um só. <code>/centro nome</code> (ex.:{" "}
        <code>/centro Ituiutaba</code>) detalha as receitas e despesas de um centro por categoria.{" "}
        <code>/pagar data</code> e <code>/receber data</code> (ex.: <code>/pagar 25/09</code>,{" "}
        <code>/receber sexta</code>, <code>/pagar 21/09 a 25/09</code>) listam os títulos que vencem naquele
        dia ou período.
      </p>
      <p className="muted" style={{ marginTop: 0 }}>
        <strong>Dar baixa e lançar pelo Telegram:</strong> no chat privado com o robô, escreva do seu jeito — o
        nome de um centro de custo e <code>pago</code> (as contas dele que vencem hoje, como nos grupos do{" "}
        <code>/pagar</code>), <code>contas a pagar hoje feito</code>, <code>contas a pagar 20/12 pago</code> ou,
        para um lançamento novo, <code>35,90 almoço nubank</code>. O
        robô responde com um <strong>resumo</strong>: você confere, ajusta conta, data e categoria pelos botões e
        toca em <strong>Confirmar</strong> — nada é gravado antes disso, e depois ainda dá para{" "}
        <strong>Desfazer</strong>. Os relatórios de contas a pagar chegam com botões de{" "}
        <strong>Dar baixa</strong> — no <code>/pagar</code>, um por centro de custo. Cada botão dá baixa
        exatamente nos títulos que aquele relatório mostrou: o que mudou depois (conta nova, valor ou
        vencimento alterado) aparece avisado e desmarcado no resumo. Embaixo do campo de texto
        ficam botões fixos (<em>A pagar hoje</em>, <em>A pagar amanhã</em>, <em>Resumo do dia</em> e{" "}
        <em>Ajuda</em>), e o <code>/ajuda</code> mostra exemplos com os seus próprios centros de custo. Nos
        relatórios, cada linha termina com um link <code>/baixa_…</code> que dá baixa só naquela conta. Só quem
        vinculou, no chat privado, consegue gravar.
      </p>

      {!st ? (
        <p className="muted">Carregando…</p>
      ) : st.configured ? (
        <p className="badge warn" style={{ display: "inline-block" }}>
          ⚠ {st.configured}
        </p>
      ) : (
        <>
          <p>
            Status:{" "}
            {st.linked ? (
              <span style={{ color: "var(--ok)", fontWeight: 600 }}>
                ✅ vinculado{st.chatName ? ` (${st.chatName})` : ""} · envio diário{" "}
                {st.enabled ? "ligado" : "desligado"}
              </span>
            ) : (
              <span className="muted">ainda não vinculado</span>
            )}
          </p>

          {!st.linked && (
            <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "center" }}>
              {st.linkUrl ? (
                <>
                  <a
                    className="btn-primary"
                    href={st.linkUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{ display: "inline-block", textDecoration: "none", padding: "0.5rem 0.9rem", borderRadius: 8 }}
                  >
                    Abrir o Telegram e vincular
                  </a>
                  <span className="muted" style={{ fontSize: "0.85rem" }}>
                    No Telegram, toque em <strong>Iniciar</strong>. Depois volte aqui e toque em Atualizar.
                  </span>
                  <button style={{ background: "var(--border)" }} disabled={busy} onClick={() => run("", () => "Atualizado.")}>
                    Atualizar
                  </button>
                </>
              ) : (
                <button className="btn-primary" disabled={busy} onClick={() => run("link", () => "Agora toque em \"Abrir o Telegram e vincular\".")}>
                  Vincular meu Telegram
                </button>
              )}
            </div>
          )}

          {st.linked && (
            <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "center" }}>
              <button
                className="btn-primary"
                disabled={busy}
                onClick={() => run("send", (r) => `✅ Enviado (${r.messages ?? 1} mensagem(ns)). Confira no Telegram.`)}
              >
                Enviar agora
              </button>
              <button
                style={{ background: "var(--border)" }}
                disabled={busy}
                onClick={() =>
                  run(st.enabled ? "disable" : "enable", (r) => (r.enabled ? "✅ Envio diário ligado." : "Envio diário desligado."))
                }
              >
                {st.enabled ? "Desligar envio diário" : "Ligar envio diário"}
              </button>
              <button
                style={{ background: "var(--err)" }}
                disabled={busy}
                onClick={() => {
                  if (confirm("Desvincular o Telegram? Os envios param até vincular de novo.")) {
                    void run("unlink", () => "Desvinculado.");
                  }
                }}
              >
                Desvincular
              </button>
            </div>
          )}

          <p className="muted" style={{ fontSize: "0.82rem", marginBottom: 0 }}>
            Último envio: {when(st.lastSentAt)}
            {st.lastError ? ` · último erro: ${st.lastError}` : ""}
            {st.botUsername ? ` · robô: @${st.botUsername}` : ""}
          </p>
        </>
      )}

      {msg && (
        <p style={{ marginBottom: 0 }}>
          <span className={`badge ${msg.startsWith("❌") ? "err" : "ok"}`}>{msg}</span>
        </p>
      )}
    </div>
  );
}

/**
 * Teste para a tela que sobe sozinha ao digitar no iPad (app da tela de
 * início com teclado físico): liga a rolagem interna só neste aparelho.
 */
function InnerScrollPanel() {
  const [on, setOn] = useState(false);
  useEffect(() => setOn(innerScrollOn()), []);
  return (
    <div className="panel">
      <PanelHead id="rolagem-interna" title="iPad: tela que se mexe ao digitar (teste)" />
      <p className="muted" style={{ marginTop: 0 }}>
        No app da tela de início do iPad com teclado físico, o iPadOS às vezes sobe a tela sozinho
        enquanto você digita. Este modo de teste faz o app rolar <strong>dentro da própria área</strong>,
        em vez de rolar a página inteira — um contorno relatado para esse defeito. Vale{" "}
        <strong>só para este aparelho</strong>; se piorar, é só desligar.
      </p>
      <label style={{ display: "flex", gap: "0.6rem", alignItems: "center", fontWeight: 600 }}>
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => {
            setInnerScroll(e.target.checked);
            setOn(e.target.checked);
          }}
        />
        Rolar dentro do app (modo de teste)
      </label>
      <p className="muted" style={{ fontSize: "0.82rem", marginBottom: 0 }}>
        Nesse modo, tocar na barra de status do iPad não volta mais ao topo. Para medir, ligue o{" "}
        <button
          type="button"
          className="btn-ghost"
          style={{ padding: "0.1rem 0.5rem", fontSize: "0.82rem" }}
          onClick={() => window.dispatchEvent(new Event(KEY_DEBUG_TOGGLE))}
        >
          Teste do teclado
        </button>{" "}
        e digite num campo: ele mostra &quot;rolagem interna&quot; e anota se a tela andar sozinha.
      </p>
    </div>
  );
}
