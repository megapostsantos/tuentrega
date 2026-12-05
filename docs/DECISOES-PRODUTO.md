# TuEntrega — Decisões de produto (conversa de 16/10/2026)

Documento vivo. **Decidido** = dito pelo dono do produto. **Proposta** = sugestão a validar.

## Princípios
- O entregador é **da plataforma TuEntrega**, não da empresa. A empresa nunca controla login/senha dele.
- Empresas que trazem motoristas são **parceiras**: o motorista convidado fica **atrelado** a quem convidou.
- A plataforma agrega valor à empresa com gestão (financeiro, contas a pagar, ciclos de pagamento).

## Decidido
1. **Senha:** só o admin redefine. A empresa não pode (evita travar o acesso do motorista).
2. **Vínculo por convite:** quem convida fica atrelado a quem convidou.
3. **Liberação (revisada em 16/10):** enquanto a empresa tem ofertas e o motorista pode escolher aceitar ou não, o vínculo continua. Se a empresa ficar **7 a 14 dias sem publicar nenhuma oferta**, o motorista fica livre para ver ofertas de outras empresas (prazo exato a definir; a regra anterior de "15 dias sem o motorista fazer rota" fica como proposta complementar).
3b. **Remoção pela empresa:** a empresa pode tirar um motorista do seu quadro (ex.: após um incidente). Ele **não é banido da plataforma**, só deixa de carregar para aquela empresa e fica livre para as demais.
4. **Desvinculação paga:** o entregador pode pagar uma mensalidade para se desvincular e ver ofertas de todas as empresas.
   (Já existe no admin o campo de mensalidade do entregador, padrão R$ 15,00, e `trial_days`.)
5. **Blindagem anti-espionagem:** um dono de empresa não pode se cadastrar como motorista para ver o que concorrentes pagam.
6. **Gestão para a empresa:** financeiro, contas a pagar, definição do ciclo de pagamento (semanal, mensal etc.).
7. **Antecipação:** o motorista pode pedir antecipação de um valor a receber, com desconto; a empresa decide se paga.

8. **Parceria após trabalhar junto (16/10):** o motorista entra pelo app por conta própria e aceita ofertas públicas de uma empresa uma ou duas vezes. Se a empresa gostar, pode **propor o vínculo**. Se ele aceitar, a empresa passa a poder **alocar rotas direto** para ele (sem oferta pública) e a plataforma dá benefícios para ele querer ficar atrelado.

9. **Recusa de rota atribuída (17/10):** o entregador pode recusar sem penalidade **até as 18h do dia anterior** à rota; depois disso perde pontos (valor atual: -15, ajustável em `PENALIDADE_RECUSA_TARDIA`). Quem não responde em **2 horas** perde a atribuição (a rota volta ao mercado, sem penalidade). A empresa pode reofertar quando o entregador não aparece.
10. **Rastro e painel (17/10):** o mapa ao vivo desenha o trajeto percorrido; a empresa tem um painel geral com início, tempo em rota, ritmo, previsão de término e estado (em movimento, parado, sem sinal).
12. **Antecipação de pagamento (17/10, fase 1):** o ciclo de pagamento é configurável por empresa (padrão quinzenal). O entregador pede adiantamento do que tem a receber; a empresa define o desconto (ex.: 10%), o limite antecipável e o valor mínimo, aprova ou recusa, faz o PIX fora do app e marca como pago; o valor antecipado é abatido do pagamento do ciclo. A plataforma só **registra** (não movimenta dinheiro). O percentual é configurado só pela empresa; o entregador vê o desconto em reais e o valor líquido.
11. **Campanhas de incentivo (próxima fase):** prêmios e percentuais extras para quem termina rápido. Ver "Campanhas de incentivo" abaixo.

## Campanhas de incentivo (proposta, ainda não construída)
- **Quem cria:** a empresa (para os seus entregadores) e/ou a plataforma (campanhas gerais). Definir quem paga o bônus.
- **Regras possíveis:** terminar a rota antes de um horário (ex.: até 14h); bater uma meta de pacotes/hora; zero problemas; sequência de dias com rotas concluídas.
- **Prêmio:** percentual sobre o valor da rota (ex.: +5%) ou valor fixo; calculado no fechamento da rota e somado ao pagamento.
- **Dados necessários (já coletados):** início da rota (`iniciada_em`), fim (`closed_at`), entregues/problemas e trajeto.
- **Perguntas:** o bônus vale só para rota atribuída ou também ofertas do mercado? Tem teto por entregador? Como evitar que a pressa vire entrega ruim (exigir taxa mínima de sucesso)?

## Proposta (a validar)
**Dois tipos de vínculo**
- **De origem:** a empresa trouxe o motorista (convite por link). Vale a regra de liberação por inatividade da empresa.
- **De parceria:** o motorista chegou sozinho e aceitou a proposta depois de trabalhar com a empresa. Sugestão: **sem exclusividade** (ele continua vendo as demais ofertas), com benefícios, e ele pode sair quando quiser.
- Em ambos, a empresa pode alocar rotas direto; o motorista **recebe como convite e pode aceitar ou recusar** (prazo de resposta a definir, ex.: 4 horas).
- A empresa só pode propor parceria após **N rotas concluídas** com o motorista (padrão: 2), para evitar propostas em massa.
- Remoção pela empresa e liberação pelo admin valem para os dois tipos.
- Benefícios possíveis (escolher): alocação direta sem concorrência; prioridade de horas nas novas ofertas; rotas fixas recorrentes; selo "Parceiro de [empresa]"; taxa menor na antecipação; prioridade no pagamento.

**Blindagem**
- Segurança por perfil no banco **antes de tudo** (hoje qualquer usuário logado lê tudo, inclusive ofertas de concorrentes).
- 1 CPF = 1 conta; 1 CNPJ = 1 conta; cruzar CPF do responsável da empresa com CPF de motorista (bloquear coincidência); telefone e e-mail únicos.
- Aprovação manual do motorista pelo admin antes de ver ofertas (status pendente/aprovado/suspenso).
- Ocultar nome da empresa e endereço exato de coleta até o aceite; o link público da oferta passa a exigir login.
- Termos de uso proibindo uso indevido; registro de acessos; admin pode suspender.
- Origem do cadastro (`convidado_por`) imutável e auditável, para evitar contas falsas de entregador.

**Vínculo**
- Convite por link de uso único (a empresa nunca vê senha); o motorista cria a própria senha e aceita o vínculo.
- Contagem dos 15 dias começa no aceite e zera a cada rota concluída para a empresa; calculado na leitura (sem tarefa agendada).
- Um vínculo ativo por motorista; admin pode liberar/transferir.
- Exclusividade: enquanto vinculado, o motorista vê as ofertas da empresa e escolhe aceitar ou não (**decidido**: o vínculo se mantém enquanto a empresa publicar ofertas).
- Estados do vínculo: `ativo`, `liberado` (por inatividade da empresa, por mensalidade paga ou pelo admin) e `removido` (pela empresa; a empresa fica bloqueada para aquele motorista, com motivo interno e registro).
- Prazo de liberação configurável no admin (padrão sugerido: 14 dias), calculado pela data da última oferta publicada pela empresa.

**Financeiro da empresa**
- Ciclo de pagamento configurável por empresa; fechamento por ciclo; contas a pagar com vencimento.
- Pagamento marcado gera lançamento no financeiro automaticamente (hoje são telas separadas).

**Antecipação**
- Fase 1: marketplace simples. O motorista propõe um desconto, a empresa aceita ou recusa, o pagamento acontece fora do app e a plataforma registra.
- Fase 2 (financiar com dinheiro da plataforma, custódia ou split): é atividade regulada. Validar com advogado/contador e usar um provedor de pagamentos licenciado (Asaas, Mercado Pago, Pagar.me) antes de tocar em dinheiro.

## Ordem sugerida
0. Segurança por perfil.
1. Cadastro com aprovação e blindagem (CPF/CNPJ únicos, ocultação de identidade).
2. Convite por link + vínculo de 15 dias.
3. Botão do admin para redefinir senha.
4. Assinatura do motorista para desvincular (precisa de provedor de pagamentos).
5. Gestão financeira da empresa (ciclos, contas a pagar, integração com pagamentos).
6. Antecipação, fase 1.
7. "Esqueci minha senha" por e-mail (precisa de domínio e serviço de e-mail).

## Perguntas em aberto
- Parceria sem exclusividade? Quais benefícios entram primeiro?
- Prazo de liberação: 7 ou 14 dias sem a empresa publicar oferta?
- Se a empresa publica ofertas mas o motorista não aceita nenhuma por N dias, ele também é liberado?
- A empresa que removeu um motorista pode reconvidá-lo depois? Precisa de motivo obrigatório?
- A mensalidade desvincula de todas as empresas ou só do vínculo atual? Valor final?
- O ciclo de pagamento é definido pela empresa ou pela plataforma?
- Motorista novo precisa de aprovação manual do admin?
- Antecipação: quem fica com o desconto e há taxa para a plataforma?

## Insucesso, devolução e entregador sem app
- Insucesso: entregador informa o ID do pacote, o motivo e tira foto (local para fechado/ausente/recusado; pacote se avariado). A empresa vê as fotos em "Ocorrências" e na tela de devoluções.
- Fim da rota: 100% entregue encerra na hora. Com insucessos a rota fica "Aguardando devolução" até a empresa dar baixa nos pacotes devolvidos (ou encerrar como extraviado: -30 pts por pacote, máx. -60). Só então a rota vira "Concluída" e o valor (entregues × valor por pacote) fica disponível ao entregador.
- Entregador gerenciado (sem app): cadastrado pela empresa, visível só a ela; empresa opera a rota por ele ("Operar rota"), sem GPS. Exige comprovante de residência + RG/CNH (bucket privado `entregador-docs`, legível só por quem enviou e admin) e aceite LGPD.

## Equipe da empresa (funcionário / operador)
- O dono cadastra funcionários em **Equipe** (nome + e-mail). O funcionário ativa a conta pela aba **Convite** do login (e-mail + código) e define a senha.
- O funcionário opera o dia a dia: cria operações (colar zonas), aloca parceiros, acompanha rotas, encerra rotas pelo gestor, confere devoluções.
- **Não vê nem digita valores**: o servidor devolve valores nulos e usa o **valor padrão por pacote** definido pelo dono. Sem acesso a pagamentos, financeiro, antecipação nem PIX. Não apaga nada.
- Só o **dono** apaga: eliminar rota (inclusive "apagar de vez") e "Apagar histórico de testes" (Configurações). O admin tem a limpeza geral em /admin/limpeza.
- O "dispatcher" antigo continua sendo outro conceito: parceiro entregador que gerencia time próprio.

## Aprovação de cadastros e vínculo
- **Cadastro por conta própria** (empresa ou entregador) fica **pendente** e não acessa nada até a TuEntrega (admin da plataforma, não a empresa) aprovar em **Admin → Cadastros**. Quem já usava o sistema na data da mudança continua aprovado.
- **Convidados por uma empresa** (parceiro pré-cadastrado ou funcionário) **não passam pela aprovação**: a empresa responde por eles.
- **Vínculo:** o parceiro que ativa a conta pelo convite fica vinculado à empresa: vê só as ofertas (e previsões) dela, e as outras empresas não o enxergam nem alocam. A empresa libera com **Desvincular**. Cobrança para o parceiro se desvincular: pendente de definir.
- O admin pode recusar, bloquear e reverter decisões a qualquer momento.

## Quem vê a vaga (audiência)
- Ao publicar uma oferta, rota ou previsão a empresa escolhe: **Público** (todos os entregadores aprovados), **Meu clã** (parceiros do clã da empresa) ou **Equipe interna** (funcionários que também são entregadores).
- O **clã** = parceiros vinculados (entram sozinhos) + quem a empresa adicionar manualmente (botão "+ Clã" em Entregadores). Sair do clã tira o acesso às vagas dele.
- A regra vale no servidor: quem está fora da audiência não vê nem consegue se candidatar, mesmo forçando pelo navegador.

## Cargos da equipe (supervisor e funcionário) — 05/11/2026
- **Funcionário:** opera o dia a dia (bipa, conta, aloca, encerra rotas, confere devoluções). Sempre usa o valor padrão por pacote da empresa. Não vê valores, pagamentos nem PIX. Pode **sugerir** outro valor para uma rota (rascunho/aberta) ou vaga aberta (tabela `sugestoes_valor`, RPC `sugerir_valor`).
- **Supervisor:** tudo do funcionário + define valores, aprova/recusa sugestões (`decidir_sugestao_valor`) e dá baixa em pagamentos. Não mexe em dados da empresa, equipe nem exclusões.
- **Dono:** único que altera empresa, equipe/cargos e apaga registros.
- Implementação: `equipe_empresa.cargo`; contexto da sessão `{operador, equipe, autor}`; `isOperador` (funcionário), `isSupervisor`, `isEquipe` no `useAuth`.

## Pendências e perguntas em aberto (anotado em 05/11/2026)
- **Conta única entregador + supervisor:** hoje só uma conta NOVA criada em Equipe vira funcionário/supervisor (papel `operador`); uma conta de entregador existente não vira supervisor e o e-mail repetido é recusado. Proposta aguardando decisão do dono: botão para vincular uma conta existente a uma empresa como supervisor, com troca Gestão ⇄ Entregador. Perguntei como o teste foi feito (e-mail do entregador × e-mail novo; modo preso em Entregador por `tu_modo` no celular) e aguardo a resposta.
- E-mail (Resend): faltam `RESEND_API_KEY` (Secret) e `EMAIL_FROM` no Cloudflare.
- Trocar 3 segredos: senha do Neon, senha do admin, `BETTER_AUTH_SECRET`; revogar chave antiga da Anthropic.
- Ambiente de teste (staging): branch `staging`, branch Neon, segundo Worker — ver `docs/AMBIENTES.md`.
- Verificar em produção: `/api/db/setup` como admin; Cadastros mostra antigos como Aprovados e novo cadastro como Pendente.
- Ideias: filtro "quem atende este bairro" ao montar rota; modo admin somente leitura ao "ver como"; dono apagar parceiros também pelo painel de admin; aviso (notificação/WhatsApp) de sugestão de valor; ONBOARDING.md (nome do time, tarefa inicial, dicas); Vite 8/TanStack (npm audit crítico).
- Regra de layout: celular em cartões agrupados (sem rolagem lateral), computador em tabela.

## Planejador de rotas por CEP — 05/11/2026
- Inspirado no Spoke (antes Circuit). Empresa importa planilha (colar do Excel ou CSV) com código, CEP, endereço e número ao criar a operação (`entregas_pacotes.cep`). Sem endereço completo, só o CEP já basta.
- Entregador, na rota em andamento, toca em **Organizar rota**: o app localiza os CEPs (BrasilAPI → AwesomeAPI → ViaCEP+Nominatim, com cache), ordena as pendentes (vizinho mais próximo + 2-opt a partir da posição dele) e salva em lote (`salvar_ordem_rota`, `ordem_otimizada` ≥ 100000, `lat/lng`).
- Mostra distância e tempo estimados (25 km/h + 3 min por parada) e botões Waze, Google Maps e "próximas 9 no Maps". O destino enviado ao GPS é endereço + CEP (a coordenada do CEP é aproximada).
- Limites conhecidos: distância em linha reta (não por ruas), sem janelas de horário/prioridade, sem mapa na tela, XLSX direto não lido (usar colar/CSV), CEP não vira ponto exato do número.
- Ideias seguintes: mapa com a sequência, mover parada para primeira/última, janelas de horário, distância por ruas (OSRM), importação de CEP em operações já criadas.

## Revisão contra os "8 ataques comuns em apps feitos com IA" — 07/11/2026
1. **XSS:** nenhum `dangerouslySetInnerHTML`/`eval` no código; React escapa o texto. Cabeçalhos: nosniff, HSTS, X-Frame-Options, CSP parcial (object-src, base-uri, frame-ancestors, form-action). **Falta** CSP completo (scripts/estilos) — exige testar em produção (usar Report-Only primeiro).
2. **Rotas de API expostas:** todas as rotas /api exigem sessão, e admin para /api/admin e /api/db/setup. Link público de vaga (`getOfertaPublic`) só mostra vaga aberta, não privada e agora **só audiência pública** (vagas de equipe/funcionários não vazam).
3. **Chaves expostas:** segredos só no servidor (Cloudflare). `.env` com chaves antigas do Supabase estava versionado → removido do git e ignorado. **Ação do dono:** conferir/apagar o projeto Supabase antigo e trocar as 3 senhas pendentes.
4. **Banco aberto:** todo acesso passa por `/api/db/query` com políticas por papel (policies.ts); Neon só aceita a string de conexão do servidor.
5. **SQL injection:** consultas parametrizadas; nomes de tabela/coluna só do registro do schema; suíte `fuzz` (58 verificações).
6. **Sem limite de tentativas:** login/cadastro/recuperação com limite do Better Auth (memória por instância). Convite, registro e leitura por IA agora têm limite **no banco** (`limites_uso`), valendo entre instâncias. 
7. **Prompt injection:** leitura de zonas por imagem só extrai nome (80 caracteres)/paradas/pacotes numéricos, sem ferramentas nem acesso a dados; saída validada.
8. **Pacotes inventados:** 88 dependências, todas conhecidas, travadas por lockfile com hash; `npm audit` ainda mostra pendências (Vite 8/TanStack, `xlsx`).

## Filial como empresa apartada — Etapa 1 (02/12/2026)
- Decisões do dono: parceiros (entregadores) **compartilhados pela empresa toda**; funcionário e supervisor só veem as **unidades habilitadas** (matriz = filial nula; filiais aprovadas e ativas); feito em **2 etapas**.
- **Etapa 1 (feita):** operações, rotas, ofertas e alocações carregam `filial_id` (gatilho `tu_herdar_filial` copia da operação). Pacotes, candidaturas, recusas e ocorrências seguem a unidade da oferta. Habilitações em `equipe_empresa` (`todas_unidades`, `unidades`). Limite aplicado no servidor (leitura, alteração, exclusão, criação e funções RPC por id de rota/oferta/operação/pacote/candidatura). Quem é da equipe só vê o próprio cadastro na lista da equipe. Seletor de unidade (dono e quem tem 2+ unidades) em Pacotes, Painel e Rotas ao vivo.
- **Etapa 2 (feita em 02/12/2026):** `filial_id` em lançamentos, pagamentos a entregadores (um por parceiro **e** unidade), pagamentos de equipe, recorrências e sugestões de valor; recebimentos da origem seguem a unidade da operação. Financeiro, Pagamentos e Painel têm seletor de unidade; o Financeiro tem o quadro **Por filial** (matriz + filiais = total da empresa). Supervisor limitado a unidades vê, lança e paga só o dinheiro dessas unidades; configurações de pagamento da empresa, antecipações, extratos e comissões de despachante ficam só para o dono e quem tem todas as unidades. Pagamentos antigos herdam a unidade da primeira rota paga; lançamentos antigos ficam na matriz.

## Filial = empresa nova (grupo de empresas)
- Decisão do dono: a filial/unidade é um **cadastro de empresa novo e separado** (equipe, rotas, financeiro, pagamentos, antecipações, agenda, NEX, caixa próprios — o Mercado Livre paga no CNPJ de cada uma). O modelo antigo de "unidades dentro da mesma conta" (seletor Matriz/Filial, "Trabalha em", habilitações) foi **escondido** da interface; as colunas `filial_id` ficam no banco (dados antigos), sem uso novo.
- `empresas.grupo_dono_id` liga a empresa criada ao dono. RPC `criar_empresa_grupo` (só o dono, só a partir da principal), `meu_grupo`, `demonstrativo_grupo` (entradas/saídas/saldo/a receber/a pagar por empresa + total).
- A empresa do grupo não tem login próprio (e-mail técnico `...@grupo.tuentrega.local`). O dono troca de empresa pelo seletor no topo: o cliente manda o header `x-empresa` e o servidor só aceita se `empresas.grupo_dono_id` = quem está logado (`empresaAtuante`). Funcionários/supervisores continuam presos a uma empresa.
- Parceiros (entregadores) continuam compartilhados pela escolha anterior; cada empresa os vincula como quiser.
