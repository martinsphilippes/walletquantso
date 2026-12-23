// WalletQuantso — envio diário das contas a pagar pelo Telegram (Vercel Cron).
//
// GET /api/telegram/cron — protegido por CRON_SECRET (Authorization: Bearer).

import { NextResponse } from "next/server";
import { cleanupReports, runDailyPayables } from "@/server/telegram";
import { cleanupDrafts } from "@/server/telegram-bot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return (req.headers.get("authorization") || "") === `Bearer ${secret}`;
}

async function handle(req: Request) {
  if (!authorized(req)) {
    return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  }
  try {
    const outcome = await runDailyPayables();
    // Resumos antigos do robô (confirmados ou não) e os botões de relatórios
    // antigos não precisam ficar guardados.
    const draftsRemoved = await cleanupDrafts().catch(() => 0);
    const reportsRemoved = await cleanupReports().catch(() => 0);
    return NextResponse.json({ ok: true, ...outcome, draftsRemoved, reportsRemoved });
  } catch (err) {
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 500 });
  }
}

export const GET = handle;
export const POST = handle;
