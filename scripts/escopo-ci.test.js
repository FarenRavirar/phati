// Testes do escopo de CI (scripts/escopo-ci.js): decide quais jobs de PR rodam pelos arquivos alterados.
// Roda com: node --test scripts/escopo-ci.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { decidir, decidirCodeql, decidirRust, listarPadrao } = require('./escopo-ci.js');

const SEM_CODEQL = { codeql_python: false, codeql_javascript_typescript: false, codeql_actions: false };
const TUDO_CODEQL = { codeql_python: true, codeql_javascript_typescript: true, codeql_actions: true };
const codeqlDe = (arquivos) => decidirCodeql({ evento: 'pull_request', baseRef: 'dev', listar: () => arquivos });

const TUDO = { python: true, node: true, docker: true, navegador: true };
const NADA = { python: false, node: false, docker: false, navegador: false };

const rodar = (arquivos) => decidir({ evento: 'pull_request', baseRef: 'dev', listar: () => arquivos });

test('só documentação não dispara nenhum job', () => {
  assert.deepEqual(rodar(['README.md', 'docs/nota com espaço.md', '.agents/skills/x/LICENSE']), NADA);
});

test('só scripts/implantar.sh: navegador e docker ficam falsos', () => {
  const r = rodar(['scripts/implantar.sh']);
  assert.equal(r.navegador, false);
  assert.equal(r.docker, false);
  assert.equal(r.node, true);
});

test('scripts do Turborepo acionam python e navegador, sem docker', () => {
  for (const arquivo of ['scripts/turbo/testes-python.sh', 'scripts/turbo/testes-navegador.sh', 'scripts/turbo/compose.teste.yaml']) {
    const r = rodar([arquivo]);
    assert.equal(r.python, true, arquivo);
    assert.equal(r.navegador, true, arquivo);
    assert.equal(r.docker, false, arquivo);
  }
});

test('restauração e ensaio da pilha Rust acionam rust e node, sem docker nem navegador', () => {
  for (const arquivo of ['scripts/restaurar.sh', 'scripts/ensaio-restauracao.sh']) {
    const r = decidirRust({ evento: 'pull_request', baseRef: 'dev', listar: () => [arquivo] });
    assert.equal(r.rust, true, arquivo);
    assert.equal(r.node, true, arquivo);
    assert.equal(r.docker, false, arquivo);
    assert.equal(r.navegador, false, arquivo);
  }
});

test('servidor/banco e servidor/pgbouncer acionam rust; outro arquivo de servidor/ não', () => {
  for (const arquivo of ['servidor/banco/papeis.sql', 'servidor/pgbouncer/pgbouncer.ini']) {
    assert.equal(decidirRust({ evento: 'pull_request', baseRef: 'dev', listar: () => [arquivo] }).rust, true, arquivo);
  }
  assert.equal(decidirRust({ evento: 'pull_request', baseRef: 'dev', listar: () => ['servidor/projeto/views.py'] }).rust, false);
});

test('só view Python do servidor: navegador false, backend e docker true', () => {
  const r = rodar(['servidor/projeto/views.py']);
  assert.equal(r.navegador, false);
  assert.equal(r.python, true);
  assert.equal(r.docker, true);
});

test('só template do servidor: navegador true', () => {
  assert.equal(rodar(['servidor/projeto/templates/projeto/entrar.html']).navegador, true);
});

test('JS de static do servidor: node e navegador true', () => {
  const r = rodar(['servidor/projeto/static/projeto/mapa.js']);
  assert.equal(r.node, true);
  assert.equal(r.navegador, true);
});

test('navegador/ e playwright.config.js: navegador true, docker false', () => {
  const r = rodar(['navegador/mapa.spec.js', 'playwright.config.js']);
  assert.equal(r.navegador, true);
  assert.equal(r.docker, false);
});

test('package.json da raiz: navegador e node true, docker false', () => {
  const r = rodar(['package.json']);
  assert.equal(r.navegador, true);
  assert.equal(r.node, true);
  assert.equal(r.docker, false);
});

test('turbo.json: python, node e navegador true, docker false', () => {
  for (const arquivo of ['turbo.json', 'turbo.jsonc']) {
    assert.deepEqual(rodar([arquivo]), { python: true, node: true, docker: false, navegador: true }, arquivo);
  }
});

test('.github muda: tudo roda', () => {
  assert.deepEqual(rodar(['.github/workflows/ci.yml']), TUDO);
});

test('mistura de documentação e servidor: só o que o servidor aciona', () => {
  const r = rodar(['README.md', 'servidor/projeto/views.py']);
  assert.equal(r.python, true);
  assert.equal(r.docker, true);
  assert.equal(r.navegador, false);
});

test('md dentro de servidor/ é lido por pytest: python e docker true', () => {
  const r = rodar(['servidor/projeto/contrato_mapa.md']);
  assert.equal(r.python, true);
  assert.equal(r.docker, true);
});

test('hook em .claude: só node (par arquivo-teste), docker e navegador false', () => {
  assert.deepEqual(rodar(['.claude/hooks/rtk-enforce.js']), { python: false, node: true, docker: false, navegador: false });
});

test('.githooks: só node', () => {
  assert.deepEqual(rodar(['.githooks/pre-commit']), { python: false, node: true, docker: false, navegador: false });
});

test('arquivo desconhecido na raiz: tudo roda (falha fechada)', () => {
  assert.deepEqual(rodar(['arquivo-novo.xyz']), TUDO);
});

test('lista vazia: tudo roda', () => {
  assert.deepEqual(rodar([]), TUDO);
});

test('erro do git: tudo roda', () => {
  const r = decidir({
    evento: 'pull_request',
    baseRef: 'dev',
    listar: () => {
      throw new Error('fatal: ambiguous argument');
    },
  });
  assert.deepEqual(r, TUDO);
});

test('evento push: tudo roda e nem consulta o git', () => {
  let chamou = false;
  const r = decidir({ evento: 'push', baseRef: '', listar: () => { chamou = true; return []; } });
  assert.deepEqual(r, TUDO);
  assert.equal(chamou, false);
});

test('base ausente: tudo roda e nem consulta o git', () => {
  let chamou = false;
  const r = decidir({ evento: 'pull_request', baseRef: '', listar: () => { chamou = true; return ['README.md']; } });
  assert.deepEqual(r, TUDO);
  assert.equal(chamou, false);
});

test('base com caractere de shell: tudo roda (não é nome de branch válido)', () => {
  let chamou = false;
  const r = decidir({ evento: 'pull_request', baseRef: 'dev;rm -rf /', listar: () => { chamou = true; return ['README.md']; } });
  assert.deepEqual(r, TUDO);
  assert.equal(chamou, false);
});

// Cada arquivo lido por um teste tem de acionar o job desse teste. Medido com preload que registra fs.*Sync por arquivo
// (`--require` com `readFileSync`/`existsSync`/`openSync`...) e, onde o teste lê por código, com a linha citada.
const LEITURAS = [
  ['servidor/compose.yaml', 'node', 'scripts/implantacao.test.js:1814 (readFileSync)'],
  ['servidor/projeto/static/projeto/agrion/tokens/colors.css', 'node', 'scripts/contraste-tokens.test.js:11 (readFileSync)'],
  ['servidor/projeto/static/projeto/estilo_base.json', 'node', 'servidor/projeto/static/projeto/fundo-aberto.test.js:7 (readFileSync)'],
  ['servidor/projeto/templates/camadas_envio.html', 'node', 'servidor/projeto/static/projeto/camadas.test.js:91 (readFileSync via TEMPLATES)'],
  ['servidor/projeto/templates/redefinir_senha.html', 'node', 'servidor/projeto/static/projeto/redefinir-senha.test.js (medido em execução)'],
  ['servidor/pacote/referencia/fundo.pmtiles', 'node', '.githooks/verificar-vazamento.test.js:194 (readFileSync)'],
  ['servidor/projeto/static/projeto/redefinir-senha.js', 'python', 'servidor/projeto/testes/test_paginas.py:32 (read_text)'],
  ['servidor/projeto/static/projeto/terceiros/pmtiles/pmtiles.js', 'python', 'servidor/projeto/testes/test_pmtiles_terceiros.py:32 (read_text)'],
  ['.github/workflows/ci.yml', 'python', 'servidor/projeto/testes/test_ci_portas.py:22 (read_text, fora de servidor/)'],
];
for (const [arquivo, job, origem] of LEITURAS) {
  test(`leitura de ${arquivo} (${origem}) aciona o job ${job}`, () => {
    assert.equal(rodar([arquivo])[job], true, `${arquivo} não aciona ${job}`);
  });
}

test('nomes hostis (espaço e quebra de linha) são classificados pelo caminho inteiro', () => {
  const r = rodar(['docs/a b.md', 'scripts/linha\nquebrada.js']);
  assert.deepEqual(r, { python: false, node: true, docker: false, navegador: false });
});

test('ci.yml: sem paths, e cada job tem needs escopo com !cancelled() e a condição do seu grupo', () => {
  const texto = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.doesNotMatch(texto, /^\s*paths(-ignore)?:/m);
  const blocos = {};
  let atual = null;
  for (const linha of texto.split('\n')) {
    const cabecalho = /^  ([a-z-]+):\s*$/.exec(linha);
    if (cabecalho) atual = blocos[cabecalho[1]] = [];
    else if (atual) atual.push(linha);
  }
  assert.ok(blocos.escopo, 'job escopo existe');
  // Partes (matriz) rodam depois do escopo, com !cancelled() e a condição do grupo; o agregador (nome exigido pela
  // proteção de branch) depende do escopo e das partes e roda sempre, para falhar se alguma parte falhou.
  const grupos = [
    { job: 'testes-parte', needs: /^    needs: escopo\s*$/m, if: /^    if: \$\{\{ !cancelled\(\) && .*\}\}\s*$/m, condicao: /needs\.escopo\.outputs\.python != 'false' \|\| needs\.escopo\.outputs\.node != 'false'/ },
    { job: 'testes', needs: /^    needs: \[escopo, testes-parte, rust, web, ensaio-restauracao\]\s*$/m, if: /^    if: \$\{\{ always\(\) \}\}\s*$/m },
    { job: 'docker', needs: /^    needs: escopo\s*$/m, if: /^    if: \$\{\{ !cancelled\(\) && .*\}\}\s*$/m, condicao: /needs\.escopo\.outputs\.docker != 'false'/ },
    { job: 'rust', needs: /^    needs: escopo\s*$/m, if: /^    if: \$\{\{ !cancelled\(\) && .*\}\}\s*$/m, condicao: /needs\.escopo\.outputs\.rust != 'false'/ },
    { job: 'navegador-parte', needs: /^    needs: escopo\s*$/m, if: /^    if: \$\{\{ !cancelled\(\) && .*\}\}\s*$/m, condicao: /needs\.escopo\.outputs\.navegador != 'false'/ },
    { job: 'navegador', needs: /^    needs: \[escopo, navegador-parte, navegador-rust\]\s*$/m, if: /^    if: \$\{\{ always\(\) \}\}\s*$/m },
  ];
  for (const { job, needs, if: se, condicao } of grupos) {
    assert.ok(blocos[job], `${job} precisa existir no ci.yml`);
    const bloco = blocos[job].join('\n');
    assert.match(bloco, needs, `${job} com needs errado`);
    assert.match(bloco, se, `${job} com if errado`);
    if (condicao) assert.match(bloco, condicao, `${job} sem a condição do seu grupo`);
  }
});

test('CLI: grava as saídas no GITHUB_OUTPUT (evento push)', () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'escopo-'));
  const saida = path.join(pasta, 'saida');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'escopo-ci.js')], {
    env: { ...process.env, GITHUB_EVENT_NAME: 'push', GITHUB_OUTPUT: saida },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(saida, 'utf8'), 'python=true\nnode=true\ndocker=true\nnavegador=true\nrust=true\ncodeql_python=true\ncodeql_javascript_typescript=true\ncodeql_actions=true\n');
});

test('codeql: só .py ativa a análise de python', () => {
  assert.deepEqual(codeqlDe(['servidor/projeto/views.py']), { codeql_python: true, codeql_javascript_typescript: false, codeql_actions: false });
});

test('codeql: só documentação não analisa linguagem nenhuma', () => {
  assert.deepEqual(codeqlDe(['README.md', 'docs/nota.md']), SEM_CODEQL);
});

test('codeql: JS e HTML ativam javascript-typescript', () => {
  assert.equal(codeqlDe(['scripts/x.js']).codeql_javascript_typescript, true);
  assert.equal(codeqlDe(['servidor/projeto/templates/projeto/entrar.html']).codeql_javascript_typescript, true);
});

test('codeql: .github ativa actions', () => {
  assert.equal(codeqlDe(['.github/workflows/codeql.yml']).codeql_actions, true);
});

test('codeql: arquivo desconhecido analisa tudo', () => {
  assert.deepEqual(codeqlDe(['arquivo-novo.xyz']), TUDO_CODEQL);
});

test('codeql: push analisa tudo sem consultar o git', () => {
  const r = decidirCodeql({ evento: 'push', baseRef: '', listar: () => { throw new Error('não deveria ser chamado'); } });
  assert.deepEqual(r, TUDO_CODEQL);
});

test('codeql.yml: sem paths, job escopo próprio, analisar com needs escopo e passos de análise filtrados', () => {
  const texto = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'codeql.yml'), 'utf8');
  assert.doesNotMatch(texto, /^\s*paths(-ignore)?:/m);
  assert.match(texto, /^  escopo:\s*$/m);
  assert.match(texto, /^  analisar:\n    needs: escopo\n    if: \$\{\{ !cancelled\(\) \}\}\n/m);
  const ifs = texto.split('\n').filter((l) => /^        if: /.test(l));
  assert.equal(ifs.length, 2);
  for (const l of ifs) assert.match(l, /github\.event_name != 'pull_request'/);
});

test('ci.yml: instalação Python fica coberta só pelo escopo Python', () => {
  const texto = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  const passo = /- run: "pip install --only-binary=:all: -r requirements\.lock\.txt"\n(\s+)if: \$\{\{ ([^\n]+) \}\}/.exec(texto);
  assert.ok(passo, 'passo pip install não encontrado');
  assert.equal(passo[2], "needs.escopo.outputs.python != 'false'");
  assert.equal(rodar(['package.json']).python, false);
  assert.equal(rodar(['package.json']).node, true);
  assert.equal(rodar(['servidor/projeto/views.py']).python, true);
  assert.equal(rodar(['servidor/projeto/views.py']).node, false);
});

test('ci.yml: cada passo Python só roda com python, cada passo Node só com node', () => {
  const texto = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
  // Do job `testes-parte` (matriz) até o `docker`: cobre a parte e o agregador `testes`.
  const inicio = texto.indexOf('\n  testes-parte:\n');
  const fim = texto.indexOf('\n  docker:\n');
  assert.ok(inicio > 0 && fim > inicio, 'jobs testes-parte e docker no ci.yml');
  const passos = texto.slice(inicio, fim).split(/\n(?=      - )/).slice(1);
  assert.ok(passos.length > 10, 'passos do job testes');
  for (const passo of passos) {
    const cabeca = passo.split('\n')[0];
    // O passo que roda o turbo decide tarefa por tarefa: cada uma só entra com o seu escopo (python ou node).
    if (passo.includes('tarefas+=(')) {
      assert.match(passo, /outputs\.python \}\}" != "false" \]; then tarefas\+=\(testes:python\)/, cabeca);
      assert.match(passo, /outputs\.python \}\}" != "false" \]; then tarefas\+=\(tipos\)/, cabeca);
      assert.match(passo, /outputs\.node \}\}" != "false" \]; then tarefas\+=\(testes:node testes:flock\)/, cabeca);
      continue;
    }
    if (/pytest|pyright|pip install|manage\.py|setup-python|diff-cover|psql|docker (build|pull)|apt-get|pmtiles/.test(passo)) {
      assert.match(passo, /outputs\.python != 'false'/, cabeca);
    }
    if (/npm ci|node --test|trava-flock/.test(passo)) {
      assert.match(passo, /outputs\.node != 'false'/, cabeca);
    }
  }
});

test('CLI: fora de um repositório git, o erro do git vira tudo true e exit 0', () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'escopo-'));
  const saida = path.join(pasta, 'saida');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'escopo-ci.js')], {
    cwd: pasta,
    env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'dev', GITHUB_OUTPUT: saida },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(saida, 'utf8'), 'python=true\nnode=true\ndocker=true\nnavegador=true\nrust=true\ncodeql_python=true\ncodeql_javascript_typescript=true\ncodeql_actions=true\n');
});

// PATH hostil: um `git` falso na frente do PATH não pode ser executado (S4036). O git real vem por caminho fixo.
function gitFalsoEmPath() {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'escopo-path-'));
  const marca = path.join(pasta, 'marca');
  fs.writeFileSync(path.join(pasta, 'git'), `#!/bin/sh\ntouch "$MARCA"\necho fake.md\n`, { mode: 0o755 });
  return { pasta, marca };
}
const rodarListagemComPath = (cwd, falso) => spawnSync(process.execPath, ['-e', `
  const { listarPadrao } = require(${JSON.stringify(path.join(__dirname, 'escopo-ci.js'))});
  try { process.stdout.write(JSON.stringify(listarPadrao('dev'))); } catch (e) { process.stdout.write('ERRO'); }
`], { cwd, env: { PATH: falso.pasta, MARCA: falso.marca }, encoding: 'utf8' });

test('listarPadrao com PATH hostil: usa o git real e não executa o git falso', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'escopo-repo-'));
  const git = (...a) => spawnSync('/usr/bin/git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' });
  assert.equal(git('init', '-q').status, 0);
  fs.writeFileSync(path.join(repo, 'base.md'), 'x');
  assert.equal(git('add', '-A').status, 0);
  assert.equal(git('commit', '-q', '-m', 'base').status, 0);
  assert.equal(git('update-ref', 'refs/remotes/origin/dev', 'HEAD').status, 0);
  fs.writeFileSync(path.join(repo, 'a b.md'), 'y');
  assert.equal(git('add', '-A').status, 0);
  assert.equal(git('commit', '-q', '-m', 'mudanca').status, 0);
  const falso = gitFalsoEmPath();
  const r = rodarListagemComPath(repo, falso);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '["a b.md"]');
  assert.equal(fs.existsSync(falso.marca), false, 'o git falso do PATH foi executado');
});

test('listarPadrao fora de repositório com PATH hostil: erra e não executa o git falso', () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'escopo-sem-repo-'));
  const falso = gitFalsoEmPath();
  const r = rodarListagemComPath(pasta, falso);
  assert.equal(r.stdout, 'ERRO');
  assert.equal(fs.existsSync(falso.marca), false, 'o git falso do PATH foi executado');
});

// R9 (spec 011): o job de testes do CI roda na mesma minor do Python da imagem do servidor (servidor/Dockerfile).
test('CI: python-version do job testes é a minor do FROM python do servidor/Dockerfile', () => {
  const raiz = path.join(__dirname, '..');
  const ci = fs.readFileSync(path.join(raiz, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const dockerfile = fs.readFileSync(path.join(raiz, 'servidor', 'Dockerfile'), 'utf8');
  const versoesCi = [...ci.matchAll(/python-version: "(\d+\.\d+)"/g)].map((m) => m[1]);
  const instalacoes = (ci.match(/uses: actions\/setup-python@/g) ?? []).length;
  const imagem = dockerfile.match(/^FROM python:(\d+\.\d+)-slim/m);
  assert.ok(imagem, 'Dockerfile sem FROM python:<minor>-slim');
  // Todo job que instala Python (parte e agregador) declara python-version, e todas batem com a imagem.
  assert.ok(versoesCi.length > 0, 'esperava python-version no ci.yml');
  assert.equal(versoesCi.length, instalacoes, 'todo setup-python precisa de python-version');
  for (const versao of versoesCi) assert.equal(versao, imagem[1]);
});

// Escopo rust (spec 019, T1.11): arquivo Rust e configuração da cadeia ligam só o job rust; scripts que o job usa ligam
// rust além dos seus jobs; um arquivo sem mapa segue falha fechada (tudo roda).
const rustDe = (arquivos) => decidirRust({ evento: 'pull_request', baseRef: 'dev', listar: () => arquivos });
const SO_RUST = { rust: true, python: false, node: false, docker: false, navegador: false };

test('rust: código Rust e configs da cadeia ligam só o job rust', () => {
  for (const arquivo of ['crates/dominio/src/lib.rs', 'rust-toolchain.toml', 'clippy.toml', 'rustfmt.toml', 'deny.toml', '.cargo/audit.toml']) {
    assert.deepEqual(rustDe([arquivo]), SO_RUST, arquivo);
  }
});

// Manifests de dependência ligam rust e node: a pinagem (ci-rust.test.js, T0A.11) roda no testes:node. Sem a regra,
// PR que só mexe em Cargo.toml/Cargo.lock/crates/*/Cargo.toml pulava o teste (escopo só rust). Caminho infeliz: crates/**/*.rs
// e Cargo.toml de outro nível não entram.
test('rust: Cargo.toml raiz, Cargo.lock e crates/*/Cargo.toml ligam rust e node (pinagem roda no node)', () => {
  const RUST_NODE = { rust: true, python: false, node: true, docker: false, navegador: false };
  for (const arquivo of ['Cargo.toml', 'Cargo.lock', 'crates/dominio/Cargo.toml']) {
    assert.deepEqual(rustDe([arquivo]), RUST_NODE, arquivo);
    assert.deepEqual(rodar([arquivo]).node, true, arquivo);
  }
});

test('rust: PR só com Cargo.lock roda testes:node (escopo node ligado)', () => {
  assert.equal(rodar(['Cargo.lock']).node, true);
  assert.equal(rodar(['crates/dominio/src/lib.rs']).node, false, 'código Rust puro não liga node');
});

// ferramentas-rust.toml liga também node: ci-rust.test.js confere a versão dela contra o ci.yml, teste do node.
test('rust: ferramentas-rust.toml liga rust e node (não só rust)', () => {
  assert.deepEqual(rustDe(['ferramentas-rust.toml']), { rust: true, python: false, node: true, docker: false, navegador: false });
});

test('rust: ci.yml liga rust e também os jobs de sempre', () => {
  assert.deepEqual(rustDe(['.github/workflows/ci.yml']), { rust: true, python: true, node: true, docker: true, navegador: true });
  assert.deepEqual(rodar(['.github/workflows/ci.yml']), TUDO);
});

test('rust: cobertura-rust.sh e tipos-rust.sh ligam rust além de python, node e navegador (scripts/turbo)', () => {
  for (const arquivo of ['scripts/turbo/cobertura-rust.sh', 'scripts/turbo/tipos-rust.sh']) {
    assert.deepEqual(rustDe([arquivo]), { rust: true, python: true, node: true, docker: false, navegador: true }, arquivo);
  }
});

// Shell dos passos cargo (scripts/ci-rust-imagem.sh) e a imagem de produção (infra/rust/Dockerfile): ligam rust e node
// (ci-rust-imagem.test.js e infra-rust.test.js rodam no node). Sem a regra, o arquivo cairia na falha fechada (tudo roda).
test('rust: ci-rust-imagem.sh e infra/rust/Dockerfile ligam rust e node, sem os jobs de sempre', () => {
  for (const arquivo of ['scripts/ci-rust-imagem.sh', 'infra/rust/Dockerfile']) {
    assert.deepEqual(rustDe([arquivo]), { rust: true, python: false, node: true, docker: false, navegador: false }, arquivo);
  }
});

test('rust: misturar documentação com Rust deixa só o job rust', () => {
  assert.deepEqual(rustDe(['README.md', 'crates/dominio/src/lib.rs']), SO_RUST);
});

test('rust: só documentação não liga rust', () => {
  assert.equal(rustDe(['README.md', 'docs/nota.md']).rust, false);
});

test('rust: lista vazia e erro do git ligam rust (falha fechada)', () => {
  assert.equal(rustDe([]).rust, true);
  assert.equal(decidirRust({ evento: 'pull_request', baseRef: 'dev', listar: () => { throw new Error('x'); } }).rust, true);
});

test('rust: push liga rust sem consultar o git', () => {
  assert.equal(decidirRust({ evento: 'push', baseRef: '', listar: () => { throw new Error('não deveria ser chamado'); } }).rust, true);
});

test('web/: código e config SvelteKit acionam node e navegador, sem python nem docker', () => {
  const arquivos = ['web/src/routes/+page.svelte', 'web/src/lib/mapa.ts', 'web/src/app.js', 'web/package-lock.json', 'web/vite.config.ts', 'web/svelte.config.js'];
  for (const arquivo of arquivos) {
    assert.deepEqual(rodar([arquivo]), { python: false, node: true, docker: false, navegador: true }, arquivo);
  }
});

test('web/: arquivo sem classificação segura (imagem, binário) roda tudo', () => {
  assert.deepEqual(rodar(['web/static/logo.png']), TUDO);
  assert.deepEqual(rodar(['web/src/mapa.svelte', 'web/build/dados.bin']), TUDO);
});
