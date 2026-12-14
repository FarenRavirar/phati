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
- Aceite que cita comando só fecha rodando o comando e mostrando a saída. "Testes passam" sem saída citada não é medição; se o comando cobre só parte do aceite, registre a medição sem marcar a tarefa concluída até medir os demais critérios.
- Código gerado por IA é código não confiável até passar por teste e revisão: nome de pacote, função de biblioteca e API são conferidos na doc (a IA inventa nomes que não existem).
- Dado real de cliente não entra em teste nem em fixture; usar dado sintético.
- **Par arquivo–teste.** Todo arquivo de código novo ou alterado tem arquivo de teste irmão, pela convenção da linguagem: Python/Django `servidor/<app>/<modulo>.py` ↔ `servidor/<app>/testes/test_<modulo>.py`; JS/TS `<nome>.test.<ext>` ao lado. Isentos, por lista fixa: `__init__.py`, `migrations/`, `manage.py`, `apps.py`, `wsgi.py`, `asgi.py`. O par existir não prova o teste: teste vazio passa no par, por isso valem também a cobertura das linhas alteradas e a mutação manual abaixo.
- **Verificação mecânica, não de memória.** O hook de pré-commit (`.githooks/verificar-par-teste.js`, a criar na spec 001 com teste próprio) bloqueia commit que traga arquivo de código sem o par existente ou no mesmo commit; o CI repete a checagem quando existir. Cobertura das linhas alteradas: `pytest-cov` + `diff-cover` e checagem de tipos com `pyright` + `django-stubs` — pacotes novos, conferidos pela §Segurança com IA, prática 6, antes de instalar; piso e comando fixados na spec de infra. O diagnóstico do LSP (`pyright-lsp`) depois de cada edição continua obrigatório e não substitui nada disso.
- **Local: só o arquivo alterado, pelo Turborepo (decisão do mantenedor, 2026-12-09).** Durante o trabalho e antes do commit, rode só o teste do arquivo alterado (ou do caso/afetado) e os tipos. A suíte completa roda no CI da PR, dividida em partes (pytest em 2, navegador em 4, com prova de que a união das partes é a lista completa); local só se o CI não cobrir ou se o mantenedor pedir. Na dúvida, perguntar ao mantenedor. Formas:
  - um arquivo de pytest: `npm run testes:python -- -- <caminho>` (o caminho vai ao pytest pelo script);
  - um pacote de node: `npm run testes:node -- --filter=@phati/estaticos` (troque a tarefa e o pacote);
  - tipos: `npm run tipos` (pyright do Python e `cargo check --workspace --all-targets` do Rust). Se o pyright retornar muitos `reportMissingImports`, repetir com `PHATI_PYTHON` apontando para um Python que tenha as dependências e `PHATI_PYRIGHT` apontando para o pyright desse mesmo ambiente; `scripts/turbo/tipos.sh` aceita os dois overrides e o resultado sem erros separa ambiente de código quebrado; warnings de módulo sem stubs continuam sendo reportados, não tratados como erro.
  - crate Rust alterado: `cargo nextest run -p <crate>` (mais os dependentes, achados por `cargo metadata`), doctest `cargo test --doc -p <crate>` e `cargo clippy --all-targets -- -D warnings`; `.rs` sem teste irmão (`mod tests` ou `tests/`) é recusado pelo pré-commit;
  - Rust, antes da PR e no CI (job `rust`): `cargo fmt --check`, `cargo deny check`, `cargo audit` (`.cargo/audit.toml`), `cargo nextest run --workspace`, `cargo test --doc --workspace` e `bash scripts/turbo/cobertura-rust.sh` (LCOV do `cargo llvm-cov nextest`, piso 90 nas linhas alteradas contra `PHATI_BASE`, padrão `origin/dev`); versões fixas em `ferramentas-rust.toml`, toolchain em `rust-toolchain.toml`;
  - complexidade cognitiva (teto 15) das funções novas ou alteradas do Python contra `origin/dev`: `npm run complexidade` (complexipy 9.0.0 fixado em `servidor/requirements-complexidade.txt`, fora do lock da imagem; instalar com `pip install -r requirements-complexidade.txt` em `servidor/`; `PHATI_COMPLEXIPY` aponta outro binário, por exemplo em aarch64 sem wheel, `PHATI_BASE` outra base). Sai 0 se passa, 1 se reprova, 2 se a ferramenta ou a base não existe. Rust não tem checagem de complexidade cognitiva, nem local nem no CI ou no SonarQube Cloud (decisão do mantenedor, 2026-12-14). **Pausa em vigor (mantenedor Paulo):** o gate de complexidade está pausado. Com a chave `.claude/complexidade-pausada` (local, ignorada pelo git), `npm run complexidade` sai 0 com a linha `complexidade PAUSADA pelo mantenedor`; e o teste `scripts/turbo/complexidade.test.js` sai da descoberta dos testes node (`scripts/turbo/lista-testes-node.js`, usado por `testes:node`) e da lista do `testes-afetados.sh`, então nenhum comando local o roda nem o traz para a saída. Sem a chave (CI), tudo roda como antes. Para retomar, só o mantenedor manda: apagar `.claude/complexidade-pausada`;
  - o que mudou contra `origin/dev`, de uma vez: `bash scripts/turbo/testes-afetados.sh` (par arquivo–teste, specs de navegador e tipos; recusa, exit 2, o arquivo sem par ou sem mapa seguro, como migração, `apps.py`, `__init__.py`, `manage.py`, `wsgi.py`, `asgi.py`, template, `.gitignore`, `turbo.json` e `.sh` de `scripts/turbo/` sem `<nome>.test.js` ao lado, e manda ao CI; `.sh` de `scripts/turbo/` com teste irmão vai ao irmão; `tipos.sh` vai a `tipos-rust.test.js` e `turbo.test.js`; Rust (`crates/`, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `clippy.toml`, `rustfmt.toml`, `deny.toml`, `ferramentas-rust.toml`, `.cargo/audit.toml`) vai aos pacotes Rust alterados e dependentes; o par é o do pré-commit, `parEsperado` em `.githooks/verificar-par-teste.js`). Modo rápido do pytest: `PHATI_TESTES_LOCAL=1` (sem cobertura).
  Para ver qual tarefa invalida sem rodar: `npx turbo run <tarefas> --dry-run=json`. Furar o cache (`--force`) só sob pedido.
  O hook `.claude/hooks/` nega a suíte completa local (comando sem alvo); liberação explícita do mantenedor vai por marcador no comando, ver o inventário de hooks.
- **Partição no CI (decisão do mantenedor, 2026-12-09).** `testes` e `navegador` são agregadores de jobs em matriz: `testes-parte` (2 partes, `PHATI_SHARD=i/2`) e `navegador-parte` (4 partes, `PHATI_SHARD=i/4`). O agregador falha se uma parte falhar ou for cancelada, e prova a partição com `scripts/particao.js`. A cobertura das partes é juntada por `diff-cover` (piso 90, linha coberta em qualquer parte conta).
- **Antes da PR, o verde local são os testes dos arquivos alterados, os tipos e a complexidade (`npm run complexidade`), com rc e saída citados.** A complexidade roda também no CI, na parte 2 de `testes-parte` (passo "Complexidade cognitiva do Python alterado"), e não tem cache no Turborepo: o resultado depende da base. Testes de navegador (`npm run testes:navegador`) só local quando o CI não cobrir a mudança ou se o mantenedor pedir; a suíte inteira e os navegadores rodam no CI da PR, e o agregador `testes`/`navegador` é o verde que vale.

## Velocidade dos testes e uso da VM

Medição de 2026-12-10 (VM de 4 núcleos; cgroup do usuário com 3,2 núcleos; 23972 MB de RAM), uma corrida por vez.

- Monitor (`scripts/turbo/monitor-vm.sh`), janela de uma corrida de 2 arquivos (111 testes, 28,8 s no turbo): na fase do pytest, CPU da VM média 32% (≈1,3 núcleo), pico 48%; contêineres (runner e banco) ≈1,0 núcleo.
- Corrida `catalogo/testes/test_regras_acervo.py` (85 testes), `PHATI_TESTES_LOCAL=1 TURBO_FORCE=true` (três corridas): turbo 27,6 a 27,8 s; pytest 18,0 a 18,1 s; setup do primeiro teste de banco 8,2 s (criação do banco de teste e migrações, um worker); o resto (subida e descida dos contêineres, `papeis.sql`, start do Python) ≈9,5 s.
- Xdist fica em `-n 1` (política atual de `limites.js`: `floor(cota por corrida)`). Medido em 2026-12-10, mesmo arquivo, uma corrida por vez, `PHATI_TESTES_LOCAL=1 TURBO_FORCE=true`, com override temporário de `-n` (revertido):
  - `-n 1`: turbo 27,4 e 27,5 s; pytest 17,9 e 17,6 s; CPU da VM média 32–33%, pico 40–44%; memória média 3,9 GB.
  - `-n 2`: turbo 31,5 e 31,7 s; pytest 22,0 e 22,1 s; CPU média 37–39%, pico 55–58%; memória média 4,0 GB.
  - `-n 3`: turbo 40,5 e 41,3 s; pytest 30,9 e 31,7 s; CPU média 36–38%, pico 54–55%; memória média 4,1–4,2 GB.
  - `-n 4`: turbo 50,3 s e pytest 40,6 s (1 corrida válida; a r1 foi abortada pelo vigia com load1 3,06 > 3,0); CPU média 38%, pico 56%; memória média 4,3 GB.
  - Mais workers pioram: a cota do contêiner (`--cpus`) é fixa por corrida, então os workers só dividem a mesma cota e somam setup de banco. Ganho entre `-n 1` e o melhor: negativo; não se muda a política.
  - A VM não satura (CPU média ≤ 40% em todas as janelas): o gargalo é a cota por corrida, não os núcleos ociosos.
- Criação só do banco a partir do `template1` (PostGIS): `CREATE DATABASE` 0,24 s (medido com `docker exec`). O custo grande é `migrate`.
- Banco reutilizável por volume (um por vaga, marca gravada só com rc 0) foi implementado, medido e revertido. Com `--reuse-db`, o pytest-django ainda roda `migrate`: setup de 8,16 s com reuso contra 8,06 s sem. Ganho de ≈0,2 s; não justifica o mecanismo.
- `--dist worksteal` não se aplica: um worker só. Revisar se a cota por corrida subir (mais workers).
- Memória: ≈3,5 GB sem teste e ≈4,0 GB com teste (+≈0,5 GB por corrida). Memória não é o limite.
- `PHATI_TESTES_FRACAO_CPU`, `PHATI_TESTES_VAGAS` e `PHATI_TESTES_ESPERA_SEG` entram no `env` de `testes:python` no `turbo.json` (o `limites.js` os lê; entram na chave de cache).
- No CI (job `testes-parte` do `ci.yml`) o runner roda com `PHATI_TESTES_FRACAO_CPU=1` e `PHATI_TESTES_VAGAS=1`: a cota é o host inteiro e não há vaga dividida. Motivo: na VM a fração de 0,80 e as 2 vagas davam 0,4 núcleo por corrida, e os testes de tempo do login (Argon2) falharam no run 48489362808 (`limites: cota=0.4 núcleos`). O runner do CI é hospedado e dedicado, então a fração não protege nada lá. Localmente a VM segue com 0,80 e 2 vagas. Teste: `scripts/turbo/ci-limites.test.js`.
- Gargalo medido: `migrate` (≈8 s por corrida, serial). Para cortar, é preciso pular migração no reuso (testa esquema diferente do real, e o `--no-migrations` está proibido) ou dar mais workers (mais CPU por corrida). Decisão do mantenedor.

Práticas decididas:

1. Passar vários arquivos numa mesma invocação: `npm run testes:python -- -- arq1 arq2 ...`, em vez de uma invocação por arquivo.
2. O runner tem vagas por `flock` (padrão 2) e cota total de 80% dividida entre as corridas. Corridas simultâneas sobem e esperam vaga.
3. Não disparar corrida fora do runner (`pytest` direto ou `docker run` solto). Isso derrubou a VM 3 vezes.
4. Medir com `TURBO_FORCE=true`: sem ele, uma corrida repetida sai do cache do turbo (`FULL TURBO`, 0,3 s) e não mede nada.
5. Para tempos por teste, `PHATI_TESTES_LOCAL=1` (sem cobertura, com `--durations=30`). Passar `--durations` depois do `--` não funciona: o turbo recusa o argumento.

Monitor: `bash scripts/turbo/monitor-vm.sh [arquivo.csv]` grava ts, cpu_pct, load1, mem_used_mb, pytest, cont_teste, cont_cpu_pct e top_cpu (só o nome do executável). Padrão `/tmp/phati-monitor-vm.csv`; variáveis `PHATI_MONITOR_CSV` e `PHATI_MONITOR_MAX` (padrão 14400 amostras). Para parar: `touch <arquivo.csv>.stop`. Teste: `node --test scripts/turbo/monitor-vm.test.js`.
