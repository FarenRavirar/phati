---
name: testes-e-validacao
description: Procedimento completo de testes do phati (par arquivo-teste, cobertura, pyright, comandos do Turborepo, verde antes da PR). Ler antes de escrever ou rodar teste, e antes de fechar qualquer tarefa. As regras pétreas de uma linha ficam no AGENTS.md §Testes.
---

# Testes e validação

Vale para toda linguagem e toda stack que o projeto adotar. A escolha do framework de teste é técnica; a existência do teste não é negociável.

- **Todo código novo ou alterado tem teste automatizado no mesmo trabalho.** Função, rota, regra de permissão, transformação de dado, hook.
- **Bug corrigido exige teste de regressão que falhe antes da correção e passe depois.** Rodar os dois estados e citar o resultado.
- **Teste que não pode falhar não conta.** Conferir que o teste detecta o defeito (remover a correção e ver falhar) antes de aceitá-lo.
- **Caminho infeliz é obrigatório.** Todo comportamento tem teste de ao menos um caso negativo ou de borda (entrada inválida, vazio, ausente, falha, acesso negado, valor hostil), além do feliz. Suíte só com caminho feliz reprova a tarefa.
- **Regras de domínio têm teste próprio:** só quem tem a permissão de aprovação cartográfica torna revisão vigente (caso negativo: Curador, Técnico e Usuário não tornam); revisão em análise não substitui a vigente; usuário sem permissão não acessa mapa, API, arquivo ou anexo (caso negativo obrigatório); ausente ≠ zero; estimativa não é rotulada como medição.
- **Controle de acesso exige teste negativo:** o acesso proibido precisa ser tentado e negado, por URL direta inclusive.
- Proibido `.skip`, `xfail`, teste comentado, mock que reproduz o código testado, ou apagar teste para passar. Teste quebrado se corrige ou se explica o bloqueio.
- Aceite que cita comando só fecha rodando o comando e mostrando a saída. "Testes passam" sem saída citada não é medição.
- Código gerado por IA é código não confiável até passar por teste e revisão: nome de pacote, função de biblioteca e API são conferidos na doc (a IA inventa nomes que não existem).
- Dado real de cliente não entra em teste nem em fixture; usar dado sintético.
- **Par arquivo–teste.** Todo arquivo de código novo ou alterado tem arquivo de teste irmão, pela convenção da linguagem: Python/Django `servidor/<app>/<modulo>.py` ↔ `servidor/<app>/testes/test_<modulo>.py`; JS/TS `<nome>.test.<ext>` ao lado. Isentos, por lista fixa: `__init__.py`, `migrations/`, `manage.py`, `apps.py`, `wsgi.py`, `asgi.py`. O par existir não prova o teste: teste vazio passa no par, por isso valem também a cobertura das linhas alteradas e a mutação manual abaixo.
- **Verificação mecânica, não de memória.** O hook de pré-commit (`.githooks/verificar-par-teste.js`, a criar na spec 001 com teste próprio) bloqueia commit que traga arquivo de código sem o par existente ou no mesmo commit; o CI repete a checagem quando existir. Cobertura das linhas alteradas: `pytest-cov` + `diff-cover` e checagem de tipos com `pyright` + `django-stubs` — pacotes novos, conferidos pela §Segurança com IA, prática 6, antes de instalar; piso e comando fixados na spec de infra. O diagnóstico do LSP (`pyright-lsp`) depois de cada edição continua obrigatório e não substitui nada disso.
- **Um comando só, pelo Turborepo.** Durante o trabalho, rode só o teste do arquivo alterado (ou do caso/afetado); a suíte completa roda uma vez, no fim total do trabalho, um comando por vez; na dúvida entre restrito e completo, perguntar ao mantenedor. Formas conferidas com `--dry-run=json`:
  - um pacote: `npm run testes:node -- --filter=@phati/estaticos` (troque a tarefa e o pacote);
  - só o afetado: `npm run testes -- --filter='...[origin/dev]'`;
  - tudo: `npm run testes`;
  - furar o cache: `npm run testes -- --force`;
  - um arquivo de pytest: `npm run testes:python -- -- <caminho>`.
  Para ver qual tarefa invalida sem rodar a suíte: `npx turbo run <tarefas> --dry-run=json`.
- **Antes de toda PR, o verde local inclui o afetado pelo Turborepo, `npm run testes -- --filter='...[origin/dev]'`, com rc 0 citado, e `npm run testes:navegador` quando a mudança tocar tela, template, CSS ou JS** (o filtro não inclui o pacote navegador quando nada dele muda: medido); o CI não substitui esse verde.
