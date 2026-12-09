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
- **Local: só o arquivo alterado, pelo Turborepo (decisão do mantenedor, 2026-12-09).** Durante o trabalho e antes do commit, rode só o teste do arquivo alterado (ou do caso/afetado) e os tipos. A suíte completa roda no CI da PR, dividida em partes (pytest em 2, navegador em 4, com prova de que a união das partes é a lista completa); local só se o CI não cobrir ou se o mantenedor pedir. Na dúvida, perguntar ao mantenedor. Formas:
  - um arquivo de pytest: `npm run testes:python -- -- <caminho>` (o caminho vai ao pytest pelo script);
  - um pacote de node: `npm run testes:node -- --filter=@phati/estaticos` (troque a tarefa e o pacote);
  - tipos: `npm run tipos`;
  - complexidade cognitiva (teto 15) das funções novas ou alteradas do Python contra `origin/dev`: `npm run complexidade` (complexipy 9.0.0 fixado em `servidor/requirements-complexidade.txt`, fora do lock da imagem; instalar com `pip install -r requirements-complexidade.txt` em `servidor/`; `PHATI_COMPLEXIPY` aponta outro binário, por exemplo em aarch64 sem wheel, `PHATI_BASE` outra base). Sai 0 se passa, 1 se reprova, 2 se a ferramenta ou a base não existe;
  - o que mudou contra `origin/dev`, de uma vez: `bash scripts/turbo/testes-afetados.sh` (par arquivo–teste, specs de navegador e tipos; recusa, exit 2, o arquivo sem par ou sem mapa seguro, como migração, `apps.py`, `__init__.py`, `manage.py`, `wsgi.py`, `asgi.py`, template e `.sh`, e manda ao CI; o par é o do pré-commit, `parEsperado` em `.githooks/verificar-par-teste.js`). Modo rápido do pytest: `PHATI_TESTES_LOCAL=1` (sem cobertura).
  Para ver qual tarefa invalida sem rodar: `npx turbo run <tarefas> --dry-run=json`. Furar o cache (`--force`) só sob pedido.
  O hook `.claude/hooks/` nega a suíte completa local (comando sem alvo); liberação explícita do mantenedor vai por marcador no comando, ver o inventário de hooks.
- **Partição no CI (decisão do mantenedor, 2026-12-09).** `testes` e `navegador` são agregadores de jobs em matriz: `testes-parte` (2 partes, `PHATI_SHARD=i/2`) e `navegador-parte` (4 partes, `PHATI_SHARD=i/4`). O agregador falha se uma parte falhar ou for cancelada, e prova a partição com `scripts/particao.js`. A cobertura das partes é juntada por `diff-cover` (piso 90, linha coberta em qualquer parte conta).
- **Antes da PR, o verde local são os testes dos arquivos alterados, os tipos e a complexidade (`npm run complexidade`), com rc e saída citados.** A complexidade roda também no CI, na parte 2 de `testes-parte` (passo "Complexidade cognitiva do Python alterado"), e não tem cache no Turborepo: o resultado depende da base. Testes de navegador (`npm run testes:navegador`) só local quando o CI não cobrir a mudança ou se o mantenedor pedir; a suíte inteira e os navegadores rodam no CI da PR, e o agregador `testes`/`navegador` é o verde que vale.
