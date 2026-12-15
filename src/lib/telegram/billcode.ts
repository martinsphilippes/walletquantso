// WalletQuantso — link de baixa de um título, no fim de cada linha dos
// relatórios do Telegram ("… · R$ 150,00 · /baixa_k3f9a2").
//
// O Telegram transforma "/palavra" numa mensagem em comando tocável: o toque
// manda o comando ao robô, que abre o resumo da baixa daquele título só.
//
// O código sai de um hash do id do título: não depende do formato do id, não
// precisa ser guardado em lugar nenhum e é sempre o mesmo para o mesmo título
// — um relatório antigo continua apontando para o título certo.

/** Tamanho do código: 36^6 ≈ 2 bilhões de valores. */
const LEN = 6;
const SPACE = 36 ** LEN;

/** Código curto (6 caracteres, 0-9 e a-z) de um título. */
export function billCode(id: string): string {
  // FNV-1a de 32 bits.
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h % SPACE).toString(36).padStart(LEN, "0");
}

/** O comando tocável de um título: "/baixa_k3f9a2". */
export const settleLink = (id: string): string => `/baixa_${billCode(id)}`;

/** O código de um comando "/baixa_<código>" (com ou sem "@robô"); null se não for um. */
export function parseSettleLink(cmd: string): string | null {
  const m = /^\/baixa_([a-z0-9]{6})(?:@\w+)?$/i.exec(cmd.trim());
  return m ? m[1].toLowerCase() : null;
}
