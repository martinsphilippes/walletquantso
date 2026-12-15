// WalletQuantso — webhook do robô do Telegram.
//
// POST /api/telegram/webhook — o Telegram chama aqui a cada mensagem enviada
// ao robô e a cada toque em botão. Validado pelo cabeçalho
// X-Telegram-Bot-Api-Secret-Token (o mesmo TELEGRAM_WEBHOOK_SECRET passado no
// setWebhook).
//
// Comandos:
//   /start <código>  — vincula este chat ao dono que gerou o código no app.
//   /contas          — manda agora as contas a pagar por conta.
//   /gastos          — manda agora os gastos do mês por categoria.
//   /centros         — manda agora o resultado do mês por centro de custo.
//   /tudo            — manda os três de uma vez.
//   /centro <nome>   — detalha um centro de custo por categoria (ex.: /centro Ituiutaba).
//   /pagar <data>    — contas a pagar que vencem no dia/intervalo (ex.: /pagar 25/09).
//   /receber <data>  — contas a receber que vencem no dia/intervalo (ex.: /receber sexta).
//   /gasto <texto>   — lança uma despesa (ex.: /gasto 35,90 almoço).
//   /receita <texto> — lança uma receita (ex.: /receita 1200 cliente João).
//   /ajuda           — lista de comandos e exemplos.
//
// Texto livre (sem "/"), só no chat PRIVADO vinculado:
//   "Rita Chaves pago", "contas a pagar hoje feito", "35,90 almoço nubank"…
//   vira um resumo com botões; nada é gravado antes do toque em Confirmar.

import { NextResponse } from "next/server";
import {
  answerCallback,
  ensureWebhook,
  helpText,
  linkByCode,
  ownerByChat,
  saveSettings,
  sendCostCenterDetail,
  sendDayBills,
  sendMessage,
  sendReports,
  type TelegramSettings,
} from "@/server/telegram";
import { handleCallback, handleText, isRequest } from "@/server/telegram-bot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface Chat {
  id: number | string;
  type?: string;
  first_name?: string;
  username?: string;
  title?: string;
}

interface Update {
  message?: { text?: string; chat: Chat; from?: { id: number | string } };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number | string };
    message?: { message_id: number; chat: Chat };
  };
}

const NOT_LINKED = "Este chat ainda não está vinculado. Use Configurações › Telegram no app.";
const PRIVATE_ONLY =
  "Lançamentos e baixas só funcionam no <b>chat privado</b> com o robô, de quem fez o vínculo. Aqui continuam valendo as consultas (/contas, /pagar…).";

const FAILED = "Algo deu errado do lado do servidor. Tente de novo em instantes.";

/**
 * Só grava quem está no chat privado vinculado: num chat privado o id do
 * chat é o id da própria pessoa, então ninguém mais consegue escrever nele.
 * Grupo vinculado continua recebendo relatórios, mas não lança nem dá baixa.
 */
function canWrite(s: TelegramSettings, chat: Chat, fromId: number | string | undefined): boolean {
  return chat.type === "private" && fromId != null && String(fromId) === s.chatId;
}

export async function POST(req: Request) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret || req.headers.get("x-telegram-bot-api-secret-token") !== secret) {
    return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  }
  // Sempre responde 200 ao Telegram (senão ele reenvia sem parar).
  // Se algo falhar no meio, a pessoa é avisada em vez de ficar sem resposta.
  let warn: (() => Promise<unknown>) | null = null;
  try {
    const update = (await req.json()) as Update;

    // ── Toque em botão ─────────────────────────────────────────────────────
    const cq = update.callback_query;
    if (cq) {
      warn = () => answerCallback(cq.id, FAILED, true);
      const chat = cq.message?.chat;
      const s = chat ? await ownerByChat(String(chat.id)) : null;
      if (!chat || !s || !cq.data) {
        await answerCallback(cq.id, "Este chat não está vinculado.", true);
      } else if (!canWrite(s, chat, cq.from.id)) {
        await answerCallback(cq.id, "Baixas e lançamentos só no chat privado com o robô.", true);
      } else {
        await handleCallback(s, { id: cq.id, data: cq.data });
      }
      return NextResponse.json({ ok: true });
    }

    const msg = update.message;
    if (!msg?.text) return NextResponse.json({ ok: true });
    const chatId = String(msg.chat.id);
    const chatName = msg.chat.title || msg.chat.first_name || msg.chat.username || null;
    const text = msg.text.trim();
    warn = () => sendMessage(chatId, FAILED);

    const isPrivate = msg.chat.type === "private";

    // ── Texto livre: baixa ou lançamento ───────────────────────────────────
    if (!text.startsWith("/")) {
      // Em grupo o robô não se mete na conversa: só explica quando alguém
      // tenta dar baixa ou lançar por ali.
      if (!isPrivate) {
        if (isRequest(text) && (await ownerByChat(chatId))) await sendMessage(chatId, PRIVATE_ONLY);
        return NextResponse.json({ ok: true });
      }
      const s = await ownerByChat(chatId);
      // Chat privado sem vínculo: quem tenta lançar fica sabendo o que falta.
      if (!s) await sendMessage(chatId, isRequest(text) ? NOT_LINKED : helpText(false));
      else if (!canWrite(s, msg.chat, msg.from?.id)) await sendMessage(chatId, PRIVATE_ONLY);
      else await handleText(s, text);
      return NextResponse.json({ ok: true });
    }

    const cmd = text.split(/\s+/, 1)[0];
    const arg = text.slice(cmd.length).trim();
    const is = (name: string) => new RegExp(`^/${name}(@\\w+)?$`, "i").test(cmd);

    if (cmd.startsWith("/start")) {
      if (!arg) {
        await sendMessage(
          chatId,
          "Olá! Para vincular, abra o WalletQuantso em <b>Configurações › Telegram</b> e toque em <b>Vincular meu Telegram</b>.",
        );
      } else {
        const owner = await linkByCode(arg, chatId, chatName);
        if (owner) {
          await ensureWebhook().catch(() => {});
          await sendMessage(
            chatId,
            "✅ Vinculado! Todo dia de manhã você recebe as contas a pagar por conta, os gastos do mês por categoria e o resultado por centro de custo. Comandos: /contas, /gastos, /centros ou /tudo (os três)." +
              (isPrivate
                ? "\n\nPara dar baixa, é só escrever: <code>Rita Chaves pago</code> ou <code>contas a pagar hoje feito</code>. Para lançar: <code>35,90 almoço</code>. Mande /ajuda para ver tudo."
                : "\n\nPara dar baixa e lançar pelo Telegram, vincule o seu chat <b>privado</b> com o robô: grupo só recebe os relatórios."),
          );
          try {
            await sendReports(owner, "all");
          } catch {
            /* o dono vê o erro na tela de Configurações */
          }
        } else {
          await sendMessage(chatId, "Código inválido ou já usado. Gere um novo em Configurações › Telegram.");
        }
      }
      return NextResponse.json({ ok: true });
    }

    const s = await ownerByChat(chatId);
    // Um comando encerra a pergunta que o robô tinha deixado em aberto.
    if (s?.awaiting) await saveSettings(s.ownerId, { awaiting: null });

    const entryType = is("gasto") || is("despesa") ? "expense" : is("receita") ? "income" : null;
    if (entryType) {
      if (!s) await sendMessage(chatId, NOT_LINKED);
      else if (!canWrite(s, msg.chat, msg.from?.id)) await sendMessage(chatId, PRIVATE_ONLY);
      else if (!arg) {
        await sendMessage(
          chatId,
          entryType === "expense"
            ? "Escreva o valor e a descrição: <code>/gasto 35,90 almoço nubank</code>"
            : "Escreva o valor e a descrição: <code>/receita 1200 cliente João</code>",
        );
      } else await handleText(s, arg, entryType);
      return NextResponse.json({ ok: true });
    }

    const dayKind = is("pagar") ? "payable" : is("receber") ? "receivable" : null;
    if (dayKind) {
      if (!s) await sendMessage(chatId, NOT_LINKED);
      else await sendDayBills(s.ownerId, dayKind, arg);
      return NextResponse.json({ ok: true });
    }

    // /centro <nome> antes de /centros (prefixo em comum).
    if (is("centro")) {
      if (!s) await sendMessage(chatId, NOT_LINKED);
      else await sendCostCenterDetail(s.ownerId, arg);
      return NextResponse.json({ ok: true });
    }

    const kinds: Record<string, "payables" | "expenses" | "costcenters" | "all"> = {
      "/contas": "payables",
      "/gastos": "expenses",
      "/centros": "costcenters",
      "/tudo": "all",
    };
    const kind = Object.keys(kinds).find((k) => cmd.startsWith(k));
    if (kind) {
      if (!s) await sendMessage(chatId, NOT_LINKED);
      else await sendReports(s.ownerId, kinds[kind]);
      return NextResponse.json({ ok: true });
    }

    await sendMessage(chatId, helpText(isPrivate));
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("telegram webhook:", (err as Error).message);
    await warn?.().catch(() => {});
    return NextResponse.json({ ok: true });
  }
}
