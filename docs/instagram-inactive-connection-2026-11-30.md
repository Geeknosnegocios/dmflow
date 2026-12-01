# Conexão Instagram com automações desligadas

## Escopo aprovado

Geek aprovou em 30/11, conforme repasse de Geek Instagram: cadastrar os dois callbacks, corrigir e publicar as guardas, conectar somente @andrey.geek desligada. Troca de env, webhook, teste de DM e filas requerem outro OK. Este deploy não inicia consentimento nem altera registros de conta/fila.

## Guardas

- Callback valida sessão, state, perfil profissional e username solicitado. Consulta id e user_id do próprio token; confere propriedade nos dois espaços de identidade e recusa colisões. Grava somente com active=false e só informa sucesso após persistência confirmada.
- Nenhuma inscrição automática de webhook ou transferência de regras/filas. GET subscribe exige conta do usuário e apenas consulta; POST recusa ativação.
- Settings e cabeçalho usam a mesma seleção de conta pertencente ao usuário. A conta desconsiderada é excluída. Ações validam propriedade e não ativam conta desligada.
- Teste manual de regra bloqueia DM em conta desligada. Follow-ups exigem conta e regra ativas e o mesmo account_id; pendências incompatíveis não são consumidas nem impedem buscar as seguintes.

## Próxima aprovação: variáveis Production no projeto Vercel dmflow

1. META_IG_APP_ID = 2244869129392110, ID do produto Instagram do app Meta BM VERIFICADA 1 (app pai 1361213898801312).
2. NEXT_PUBLIC_META_IG_APP_ID = 2244869129392110, para manter o fallback consistente. O servidor prioriza META_IG_APP_ID.
3. META_IG_APP_SECRET = Instagram App Secret do mesmo produto, obtido na configuração da API com login do Instagram. Não usar secret de outro app ou copiar token da Composio.

Os três nomes existem atualmente somente para Production. Seus valores não foram descriptografados. A incompatibilidade do ID efetivo é inferência do teste do Geek Instagram: client_id 2244869129392110 abre consentimento; 962801626704273 falha e o start de produção também falha. O ID efetivo do runtime ainda não foi capturado.

Após o OK, o secret deve entrar diretamente no campo sensível META_IG_APP_SECRET em Vercel → projeto dmflow → Settings → Environment Variables → Production, pela sessão segura do usuário. Alternativa: formulário seguro OpenBot com chave salva fora do workspace e uso via entrada padrão, sem valor em chat, argumentos, logs ou commit. Não pedir o secret agora. Depois de atualizar o conjunto, fazer novo deploy aprovado, pois variáveis só passam ao runtime da nova implantação.

Não mudar SUPABASE, CRON_SECRET, webhook verify_token ou outras envs. O código usa as envs META_IG apenas no start/callback. Webhook verifica assinatura pelo app_secret armazenado em cada conta; trocar env não migra nem modifica essas linhas. Renovação de tokens usa credenciais por conta. Publicadores usam tokens e identidade das contas existentes; este deploy não altera Edge Functions nem filas. Nenhum consumidor externo ao repositório foi auditado.

## Conexão e conferência posterior

Somente após guardas publicadas e conjunto de env aprovado/configurado: Geek Instagram pode concluir o consentimento de @andrey.geek. Conferir identidade pelo token e banco active=false, Settings/cabeçalho consistentes, zero regras/filas transferidas. A conta não fica conectada apenas com este deploy. Não executar cron, teste de DM, subscribe ou publicadores para validar.

Os callbacks permitidos são https://dmflow.vercel.app/auth/instagram/callback e https://dmflow.geekacademy.site/auth/instagram/callback. Usar início e callback no mesmo domínio para preservar sessão/state. O escopo content_publish fica fora desta etapa; publicar requer aprovação separada.

Rollback do site não desfaz consentimento Meta nem persistência no banco. Não fazer merge de branches históricas apenas para implantar estas guardas; a fonte foi baseada no deployment CLI existente para preservar funcionalidades anteriores.

## Validação

127 testes locais aprovados, incluindo falha reproduzida e corrigida para IDs distintos/propriedade canônica; TypeScript aprovado; build Next.js aprovado. Detector Impeccable nos dois arquivos de UI retornou zero achados. FKs followups→accounts e followups→rules confirmadas por SELECT em produção, sem escrita. Consulta PostgREST autenticada e conexão real dependem da etapa posterior; não foram simuladas com credenciais de produção.
