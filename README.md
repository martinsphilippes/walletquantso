# WalletQuantso

Sistema **particular** de gestão financeira pessoal, inspirado na organização e
facilidade de uso do Meu Dinheiro Web, porém com identidade e código próprios.
Permite controlar contas a pagar e a receber, conciliar movimentos, acompanhar
fluxo de caixa e visualizar tudo em dashboards e relatórios.

> ⚠️ **Aviso:** este sistema armazena **dados financeiros particulares**
> (contas, valores, lançamentos). Mantenha o repositório privado, não compartilhe
> credenciais e proteja o acesso à sua conta.

## Principais funcionalidades

- Contas a pagar e a receber (com vencimentos, pagamento/recebimento parcial).
- Lançamentos de receitas, despesas e transferências.
- Edição em massa dos lançamentos selecionados: data, conta (banco), categoria
  e centro de custo. A troca de conta deixa cada lançamento como se tivesse
  sido feito direto na nova conta. A taxa da conta e os gastos vinculados são
  refeitos, a baixa do título passa a mostrar a nova conta, e o que estava
  conciliado volta a pendente. Ficam onde estão as transferências, as taxas
  automáticas e os movimentos que vieram do extrato do banco. A barra mostra
  antes quantos vão e quantos ficam, e por quê.
- Conciliação manual de lançamentos com movimentos.
- Organização por conta financeira, categoria/subcategoria e centro de custo.
- Dashboards com saldo, receitas, despesas, resultado e vencimentos.
- Relatórios e gráficos (por categoria, por mês, evolução de saldo).
- Importação de planilhas (CSV/XLS/XLSX) calibrada ao layout do Meu Dinheiro,
  com pré-visualização, deduplicação, auditoria e desfazer.
- Exportação em CSV e impressão/PDF.
- Autenticação por usuário e isolamento de dados via regras do Firestore.

## Tecnologias utilizadas

- **Next.js** (App Router) + **React** + **TypeScript**
- **Firebase**: Authentication, Cloud Firestore, Storage
- **SheetJS (xlsx)** e **PapaParse** para leitura de planilhas
- **Vitest** para testes unitários

## Instalação

```bash
npm install
```

## Execução local

```bash
cp .env.example .env.local   # preencha os valores do seu projeto Firebase
npm run dev                  # http://localhost:3000
npm test                     # testes unitários
npm run build                # build de produção
```

## Variáveis de ambiente necessárias

Defina em `.env.local` (local) ou nas configurações do provedor de hospedagem —
**apenas os nomes abaixo; nunca versione os valores** (veja `.env.example`):

- `NEXT_PUBLIC_FIREBASE_API_KEY`
- `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`
- `NEXT_PUBLIC_FIREBASE_PROJECT_ID`
- `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET`
- `NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID`
- `NEXT_PUBLIC_FIREBASE_APP_ID`
- `NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID` (opcional)

## Implantação na Vercel (passo a passo)

O app é um projeto **Next.js** padrão, então a Vercel reconhece e configura tudo
automaticamente. Basta seguir os passos abaixo.

### 1. Entrar na Vercel
Acesse [vercel.com](https://vercel.com) e faça login com a conta do **GitHub**
dona deste repositório.

### 2. Importar o projeto
- Clique em **“Add New… → Project”**.
- Procure o repositório **`walletquantso`** e clique em **“Import”**.
- Deixe **Framework**, **Build Command** e **Output** no automático — a Vercel
  detecta Next.js sozinha.

### 3. Adicionar as variáveis do Firebase
Ainda na tela de importação, abra **“Environment Variables”** e adicione uma a
uma as variáveis listadas em [Variáveis de ambiente necessárias](#variáveis-de-ambiente-necessárias).
Todos os valores ficam no **Firebase Console → ⚙️ Configurações do projeto →
Seus apps → “Configuração do SDK”** — é só copiar e colar.

### 4. Publicar
Clique em **“Deploy”**. Em 1–2 minutos o app fica no ar em um endereço como
`walletquantso.vercel.app`.

### 5. Liberar o domínio no Firebase (para o login funcionar)
No **Firebase Console → Authentication → Settings → Authorized domains**,
adicione o domínio que a Vercel gerou (ex.: `walletquantso.vercel.app`).
Habilite também os provedores de login (E-mail/senha e Google) em
*Authentication → Sign-in method*.

### 6. Publicar as regras e os índices do Firestore (pelo Console — sem terminal)
Estes arquivos vão para o **Firebase**, não para a Vercel. Dá para publicar tudo
direto no navegador, sem instalar o Firebase CLI:

**Regras (`firestore.rules`):**
1. Firebase Console → **Firestore Database → aba Rules**.
2. Apague o conteúdo atual e **cole o texto do arquivo `firestore.rules`** deste
   repositório.
3. Clique em **Publish**.

**Índices (`firestore.indexes.json`):**
- Jeito mais fácil: **use o app normalmente**. Quando uma consulta precisar de um
  índice composto, o Firebase mostra no console do navegador um link
  **“Create index”** — clique nele e confirme; o índice é criado sozinho.
- Alternativa manual: Firebase Console → **Firestore Database → aba Indexes →
  Add index**, recriando cada índice conforme o `firestore.indexes.json`.

> Se preferir o terminal (Firebase CLI), os scripts `npm run deploy:rules` e
> `npm run deploy:indexes` continuam disponíveis — mas não são necessários.

### Deploys automáticos
Depois de conectado, **todo commit enviado ao `main` publica automaticamente**
uma nova versão na Vercel — não é preciso repetir os passos acima.

## Integração com o banco Cora (Sincronizar Cora)

A tela **“Sincronizar Cora”** busca as movimentações da sua conta Cora e cria os
lançamentos automaticamente (com deduplicação — rodar de novo no mesmo período
não duplica). A API do Cora exige **mTLS** (certificado + chave), por isso a
chamada acontece no servidor (rota `app/api/cora/statement`), nunca no navegador.

Passo a passo:

1. **No Cora** (portal do desenvolvedor → Integrações / Integração direta):
   gere o **Client ID**, o **certificado** (`.pem`) e a **chave privada**
   (`.key`) com permissão de consulta de extrato (escopo `account`).
2. **Na Vercel** (Project → Settings → Environment Variables), cadastre:
   `CORA_CLIENT_ID`, `CORA_CERT` (cole o conteúdo do `certificate.pem`),
   `CORA_KEY` (cole o conteúdo do `private-key.key`) e `FIREBASE_PROJECT_ID`
   (o mesmo do Firebase). Opcionais: `CORA_BASE_URL`, `CORA_SCOPE` e
   `CORA_ALLOWED_EMAIL` (trava a integração ao seu e-mail). Veja `.env.example`.
   (Se preferir, dá para usar `CORA_CERT_BASE64`/`CORA_KEY_BASE64` em base64.)
3. **Faça um novo deploy** para as variáveis entrarem em vigor.
4. No app, abra **Sincronizar Cora**, escolha a **conta** de destino e o
   **período**, clique em **Buscar no Cora** e depois em **Importar**.

Segurança: o certificado/chave ficam só no servidor (Vercel), nunca no
repositório nem no navegador; você nunca usa a senha do internet banking.

### Sincronização automática (opcional)

Para a Wallet importar sozinha, de tempos em tempos, sem abrir a tela:

1. **Firebase** → Configurações do projeto → **Contas de serviço** → **Gerar nova
   chave privada**. Cadastre o JSON (em uma linha) na Vercel como
   `FIREBASE_SERVICE_ACCOUNT` (permite a gravação server-side).
2. Defina `CRON_SECRET` na Vercel (um valor aleatório longo) — protege o
   agendador.
3. O agendamento já está em `vercel.json` (diário, 09:00 UTC = 06:00 de
   Brasília — o plano gratuito da Vercel permite crons no máximo 1x/dia).
   Faça um novo deploy.
4. Na tela **Sincronizar Cora**, escolha a conta e marque **“Ativar
   sincronização automática”**. A partir daí o cron busca as novas
   movimentações e cria os lançamentos, sem duplicar.

## Robô do Telegram (relatórios, baixas e lançamentos)

O robô manda todo dia as contas a pagar, os gastos do mês e o resultado por
centro de custo — e, no **chat privado** de quem vinculou, também **dá baixa
em títulos** e **lança despesas e receitas** a partir de uma frase.

Configuração (uma vez): crie o robô no **@BotFather**, cadastre na Vercel
`TELEGRAM_BOT_TOKEN` e `TELEGRAM_WEBHOOK_SECRET` (além de
`FIREBASE_SERVICE_ACCOUNT` e `CRON_SECRET`, os mesmos do Cora), faça um novo
deploy e, no app, abra **Configurações › Telegram › Vincular meu Telegram**.

O que escrever no chat:

| Você escreve | O robô prepara |
| --- | --- |
| `Padaria Central pago` | baixa das contas do **centro de custo** Padaria Central que vencem hoje — os mesmos grupos do `/pagar` |
| `Fulano pago` | baixa do título com esse nome (descrição, contato ou nº do documento; aceita só o começo do nome e erro de digitação) — marca o que vence hoje, se houver |
| `Padaria Central pago ontem` · `Fulano pago 200` | com outra data de pagamento ou valor parcial |
| `Padaria Central atrasadas pagas` | baixa das vencidas do centro |
| `contas a pagar hoje feito` · só `feito` | baixa de todos os títulos que vencem hoje |
| `contas a pagar 20/12 pago` · `contas atrasadas pagas` | baixa dos títulos de outro vencimento, ou dos atrasados |
| `Fulano recebido` | baixa de conta a receber |
| `35,90 almoço nubank` · `/gasto 35,90 almoço` | despesa nova |
| `recebi 1.200 cliente João` · `/receita 1200 cliente` | receita nova |

Várias linhas numa mensagem (ou separadas por ` / `) viram vários pedidos.
O nome é procurado primeiro nos **centros de custo** e depois nos títulos.
Ficam marcados os do dia (o dito na frase ou hoje); sem nenhum nesse dia, os
do último dia antes dele. No `/pagar <data>`, cada centro de custo ganha um
botão de baixa próprio.

**Data sem ano.** Vale o ano corrente, menos perto da virada: em dezembro,
`05/01` é o janeiro que vem; em janeiro, `31/12` é o dezembro que acabou de
passar (até 90 dias de distância). Com o ano escrito, vale o escrito.

**Vencimento e dia trabalhado.** O `/pagar <data>` lista pelo **vencimento**.
Os títulos dos motoristas trabalhados naquela data que vencem em outra vêm
logo depois, em mensagem própria (🚚), com o vencimento de cada um. Eles ficam
fora do total do dia e dos botões de baixa em grupo; no chat privado, cada
linha tem o seu `/baixa_…`.

**Botões de relatório fiéis ao relatório.** O botão "✅ Padaria Central (9) ·
R$ 7.947,00" dá baixa exatamente naqueles 9 títulos: ao mandar o relatório, o
servidor guarda a lista de cada botão (`telegramReports`), e o botão leva só o
número do relatório. Se algo mudou até o toque, o resumo avisa no topo
("Mudou desde o relatório das 09:06") e separa: título gerado depois no mesmo
centro e vencimento (🆕) e título com valor, vencimento ou centro alterado
(✏️) vêm **desmarcados** — incluir é um toque consciente; o que já foi quitado
ou excluído fica de fora. Os botões valem por 7 dias; o de um relatório antigo
pede (ou manda) o relatório atualizado em vez de dar baixa às cegas.

No chat privado ficam **botões fixos** embaixo do campo de texto:
**📋 A pagar hoje**, **📅 A pagar amanhã**, **📊 Resumo do dia** (o `/tudo`) e
**❓ Ajuda** — tocar num deles é o mesmo que mandar o comando. Com o
`/pagar hoje` e o botão de cada centro, a baixa sai em três toques, sem
digitar. Os botões aparecem no vínculo e a cada `/ajuda`. Os exemplos do
`/ajuda` (e a dica no campo de texto) usam os **centros de custo do próprio
dono**, lidos na hora — nada fica fixo no código.

**Baixa por linha.** No chat privado, cada linha dos relatórios `/contas`,
`/pagar` e `/receber` termina com um link `/baixa_<código>`: tocar nele abre
o resumo da baixa só daquele título. O código sai de um hash do id do título
(nada é guardado, e um relatório antigo continua apontando para o título
certo). Para conta antiga que foi paga em dia e só não tinha sido registrada,
o botão **📅 Data** do resumo oferece **No vencimento (dd/mm)**. Em grupo, os
relatórios saem sem os links.

**Recebimentos por cliente.** `/recebimentos Padaria Sol dezembro` mostra tudo
o que o cliente pagou no período, pela **data em que o dinheiro entrou** (os
lançamentos de receita, não os vencimentos): total, quantidade, separado em
**Semanais**, **Mensais** e **Outros** (pela descrição do lançamento, do título
ou pela categoria), a comparação com o período anterior e o que **ainda está em
aberto** desse cliente no período. Períodos: `dezembro`, `dez/2026`,
`mês passado`, `semana`, `semana passada`, `2026`, `ano passado`, `ontem`,
`01/12 a 15/12`; sem período, o mês atual ou, se nada entrou nele ainda, o
passado, com aviso. Período que ainda corre (o mês de
hoje) é comparado com o mesmo trecho do anterior. A lista oficial é a da tela
**Clientes**. Cada cliente é achado, nesta ordem, pelo **contato** ligado ao
lançamento (ou ao título de que ele é baixa); pela **categoria** do cliente,
quando é só dele (marcado com ≡); e pelo **nome na descrição**, para pegar o
Pix do extrato sem contato (marcado com ≈). Cada recebimento conta uma vez, e
o que tem o contato de outro cliente nunca entra. Dá para pedir pelo nome do
cliente ou pelo da categoria dele, e também por um contato ou uma categoria de
receita que não esteja na tela. Nome parcial que casa com mais de um cliente
(`/recebimentos Marta`) mostra botões para escolher (em grupo, pede o nome
completo); nome que não é de ninguém recebe a lista dos clientes. Sem cliente
(`/recebimentos dezembro`), vem o ranking de quem mais
pagou. Ano inteiro mostra um total por mês em cada grupo. Só leitura.

Como funciona, e por quê:

- **Nada é gravado direto.** Cada pedido vira um resumo com botões (conta,
  data, categoria, quais títulos). Só o toque em **Confirmar** grava; o resumo
  vira o comprovante, com **Desfazer**.
- **Mesmas regras das telas.** A baixa cria o lançamento e registra o
  pagamento no título; conta com taxa (ex.: Depix) e gastos vinculados
  (ex.: L-BTC) geram os mesmos lançamentos à parte. Os registros são montados
  pelas mesmas funções (`src/lib/ledger/records.ts`).
- **Sem duplicar.** Toque duplo ou reenvio do Telegram não grava duas vezes;
  título pago pelo app entre o resumo e a confirmação é pulado. Um gasto com o
  nome de um título em aberto oferece "é a baixa do título" em vez de lançar
  em dobro.
- **Aprende.** A conta e a categoria do último lançamento com a mesma
  descrição já vêm preenchidas.
- **Quem pode gravar.** Só o chat privado vinculado. Grupo vinculado continua
  recebendo relatórios, mas não lança nem dá baixa.
- **Rastro.** Toda gravação e todo desfazer vão para a auditoria (`auditLog`)
  com `via: "telegram"`.

O robô guarda os resumos em `telegramDrafts`, os botões de baixa dos
relatórios em `telegramReports` (apagados pelo agendamento diário depois de 7
dias) e as classificações aprendidas em `telegramMemory`, só pelo servidor
(Admin SDK) — as regras do Firestore negam
o acesso do navegador a essas coleções e **não precisam ser republicadas**.

## Estrutura principal das pastas

```
app/                 Rotas (App Router): dashboard, lançamentos, contas a
                     pagar/receber, conciliação, fluxo de caixa, contas,
                     cartões, categorias, centros de custo, relatórios,
                     importação, auditoria, configurações.
src/components/      Componentes de UI (shell/menu, formulários, gráficos).
src/lib/             Lógica pura e testada (parsing BR, importação,
                     reconciliação, relatórios, exportação, saldos).
src/services/        Acesso ao Firebase (auth, firestore, import, etc.).
src/types/           Modelo de domínio (TypeScript).
public/              Ativos estáticos (logomarca).
firestore.rules      Regras de segurança (isolamento por usuário).
firestore.indexes.json  Índices compostos das consultas.
```
