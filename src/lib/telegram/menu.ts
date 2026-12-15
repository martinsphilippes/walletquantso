// WalletQuantso — botões fixos do chat privado com o robô.
//
// No Telegram, o "teclado de respostas" fica embaixo do campo de texto e
// continua lá entre uma mensagem e outra. Tocar num botão manda o texto dele
// como se a pessoa tivesse digitado; aqui cada texto vira um comando que o
// robô já entende (📋 A pagar hoje → /pagar hoje).
//
// Só vai para o chat privado vinculado: num grupo, o teclado apareceria para
// todo mundo.

export interface MenuItem {
  /** O que aparece no botão (e chega como mensagem quando é tocado). */
  text: string;
  /** O comando equivalente. */
  command: string;
}

export const MENU: MenuItem[][] = [
  [
    { text: "📋 A pagar hoje", command: "/pagar hoje" },
    { text: "📅 A pagar amanhã", command: "/pagar amanhã" },
  ],
  [
    { text: "📊 Resumo do dia", command: "/tudo" },
    { text: "❓ Ajuda", command: "/ajuda" },
  ],
];

/** "📅 A pagar amanhã" → "a pagar amanha": sem emoji, acento nem maiúscula. */
function key(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const BY_KEY = new Map(MENU.flat().map((m) => [key(m.text), m.command]));

/**
 * O comando de um botão fixo; null se o texto não for um deles. Aceita o
 * texto digitado sem o emoji ou sem acento ("a pagar amanha").
 */
export function menuCommand(text: string): string | null {
  return BY_KEY.get(key(text)) ?? null;
}

/** Limite do Telegram para a dica do campo de texto. */
const PLACEHOLDER_MAX = 64;

/**
 * Dica que aparece no campo de texto vazio, com um centro de custo do dono
 * quando houver ("Ex.: Casa pago · 35,90 almoço").
 */
export function menuPlaceholder(centers: string[]): string {
  const c = centers[0];
  const options = c ? [`Ex.: ${c} pago · 35,90 almoço`, `Ex.: ${c} pago`] : [];
  options.push("Ex.: contas a pagar hoje feito · 35,90 almoço");
  return options.find((o) => o.length <= PLACEHOLDER_MAX)!;
}

/** O teclado fixo no formato da Bot API (ReplyKeyboardMarkup). */
export function menuMarkup(placeholder: string) {
  return {
    keyboard: MENU.map((row) => row.map((m) => ({ text: m.text }))),
    is_persistent: true,
    resize_keyboard: true,
    input_field_placeholder: placeholder,
  };
}
