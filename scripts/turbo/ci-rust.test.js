// Job rust do CI (.github/workflows/ci.yml, spec 019 T1.11): passos obrigatórios, ações fixadas por SHA, versões iguais às de
// ferramentas-rust.toml e o agregador `testes` reprovando quando o job falha. O CI roda o job de verdade; este teste
// só pega a edição que tira um passo, solta uma versão ou desfaz a trava do agregador. Roda com:
// npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.resolve(__dirname, '..', '..');
const CI = path.join(RAIZ, '.github', 'workflows', 'ci.yml');
const FERRAMENTAS = path.join(RAIZ, 'ferramentas-rust.toml');
const AUDIT = path.join(RAIZ, '.cargo', 'audit.toml');
const DENY = path.join(RAIZ, 'deny.toml');
const CLIPPY = path.join(RAIZ, 'clippy.toml');
const { problemasPassosSeguranca, mutarPassosSeguranca } = require('../passos-ci.js');

// Comandos que o job rust tem de rodar, na ordem em que aparecem no job.
const PASSOS_OBRIGATORIOS = [
  'cargo fmt --check',
  'cargo clippy --all-targets --message-format=json > clippy.json',
  'cargo clippy --all-targets -- -D warnings',
  'cargo check --workspace --all-targets',
  'cargo deny check',
  'cargo audit',
  'cargo run --locked -p banco -- migrar',
  'cargo nextest run --workspace',
  'cargo test --doc --workspace',
  'cargo llvm-cov nextest --workspace --lcov --output-path lcov-rust.info',
  'bash scripts/turbo/cobertura-rust.sh',
];

// Trecho de um job: do cabeçalho `  nome:` até o próximo cabeçalho de job (duas espaços, nome, dois pontos).
function trechoDoJob(texto, nome) {
  const inicio = texto.indexOf(`\n  ${nome}:\n`);
  if (inicio === -1) return null;
  const proximo = texto.slice(inicio + 1).search(/\n {2}[a-z-]+:\n/);
  return proximo === -1 ? texto.slice(inicio) : texto.slice(inicio, inicio + 1 + proximo);
}

// Confere a ordem: cada comando aparece e depois do anterior. Devolve o primeiro que falta ou sai fora de ordem, ou null.
function primeiroPassoAusente(trecho, passos) {
  let posicao = 0;
  for (const passo of passos) {
    const achado = trecho.indexOf(passo, posicao);
    if (achado === -1) return passo;
    posicao = achado + passo.length;
  }
  return null;
}

// Versões de [ferramentas] em ferramentas-rust.toml, como { nome: versão }.
function ferramentasFixas(texto) {
  const bloco = texto.slice(texto.indexOf('[ferramentas]') + '[ferramentas]'.length);
  const fixas = {};
  for (const linha of bloco.split('\n')) {
    const m = /^([a-z0-9-]+) = "([^"]+)"/.exec(linha.trim());
    if (m) fixas[m[1]] = m[2];
  }
  return fixas;
}

// Lista `tool:` do install-action: "nome@versão,nome@versão" -> { nome: versão }.
function ferramentasDoInstalador(trecho) {
  const m = /tool: ([^\n]+)/.exec(trecho);
  if (!m) return null;
  const mapa = {};
  for (const item of m[1].trim().split(',')) {
    const [nome, versao] = item.split('@');
    mapa[nome] = versao;
  }
  return mapa;
}

const TEXTO = fs.readFileSync(CI, 'utf8');
const JOB_RUST = trechoDoJob(TEXTO, 'rust');

// Permissões mínimas do workflow: o topo não concede nada; cada job pede só contents: read, e o job `testes` pede
// actions: read porque o passo do par usa GH_TOKEN. O passo do par precisa declarar esse GH_TOKEN.
function problemasPermissoesCI(texto) {
  const problemas = [];
  if (!/^permissions: \{\}$/m.test(texto)) problemas.push('workflow sem permissions: {}');
  for (const job of ['escopo', 'testes-parte', 'testes', 'web', 'docker', 'navegador-parte', 'navegador', 'navegador-rust', 'rust']) {
    const trecho = trechoDoJob(texto, job);
    if (!trecho) {
      problemas.push(`job ${job} ausente`);
      continue;
    }
    if (!/^ {4}permissions:\n {6}contents: read\n/m.test(trecho)) {
      problemas.push(`job ${job} sem permissions contents: read`);
    }
  }
  const testes = trechoDoJob(texto, 'testes') || '';
  if (!/^ {6}actions: read$/m.test(testes)) problemas.push('job testes sem actions: read');
  const par = testes.split('\n      - ').find((p) => p.startsWith('name: Par arquivo')) || '';
  if (!/^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/m.test(par)) problemas.push('passo do par sem GH_TOKEN');
  return problemas;
}

test('ci: o job rust existe, roda em ubuntu-24.04 e tem tempo máximo', () => {
  assert.ok(JOB_RUST, 'job rust não encontrado no ci.yml');
  assert.match(JOB_RUST, /\n {4}runs-on: ubuntu-24\.04\n/);
  assert.match(JOB_RUST, /\n {4}timeout-minutes: \d+\n/);
});

// Parser TOML de verdade (tomllib do Python, o mesmo usado pelo servidor): comentários e chaves comentadas não contam.
function lerTomlTexto(texto) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'toml-ci-rust-'));
  try {
    const arquivo = path.join(pasta, 'config.toml');
    fs.writeFileSync(arquivo, texto);
    const r = spawnSync('python3', ['-c', 'import json, sys, tomllib; print(json.dumps(tomllib.load(open(sys.argv[1], "rb"))))', arquivo], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
}

const lerToml = (arquivo) => lerTomlTexto(fs.readFileSync(arquivo, 'utf8'));
const ignoradosDeToml = (toml) => toml?.advisories?.ignore ?? null;

// Listas separadas: audit aceita só a do chrono (RUSTSEC-2026-0543, só via gdal); deny não aceita nenhuma. A antiga
// RUSTSEC-2024-0436 (paste) saiu com o SSR (T5.9.1): paste não está no Cargo.lock (rg 'name = "paste"' devolve 0).
const IGNORADOS_PERMITIDOS = { audit: ['RUSTSEC-2026-0543'], deny: [] };

test('políticas Rust permanecem fechadas e com os limites decididos', () => {
  const audit = lerToml(AUDIT);
  const deny = lerToml(DENY);
  const clippy = fs.readFileSync(CLIPPY, 'utf8');
  assert.deepEqual(audit.output?.deny, ['warnings'], 'audit deve negar warnings');
  assert.deepEqual(ignoradosDeToml(audit), IGNORADOS_PERMITIDOS.audit, 'audit só aceita as exceções documentadas');
  assert.deepEqual(ignoradosDeToml(deny), IGNORADOS_PERMITIDOS.deny, 'deny só aceita a exceção documentada');
  assert.equal(deny.bans?.['multiple-versions'], 'warn');
  assert.equal(deny.bans?.wildcards, 'deny');
  assert.equal(deny.sources?.['unknown-registry'], 'deny');
  assert.equal(deny.sources?.['unknown-git'], 'deny');
  assert.match(clippy, /too-many-lines-threshold\s*=\s*60/);
});

test('chave ignore comentada não conta como exceção ativa no TOML', () => {
  const soComentada = lerTomlTexto('[advisories]\n# ignore = ["RUSTSEC-0000-0000"]\nignore = []\n');
  assert.deepEqual(ignoradosDeToml(soComentada), IGNORADOS_PERMITIDOS.deny);
  const extraAtiva = lerTomlTexto('[advisories]\n# ignore = ["RUSTSEC-0000-0000"]\nignore = ["RUSTSEC-0000-0000"]\n');
  assert.notDeepEqual(ignoradosDeToml(extraAtiva), IGNORADOS_PERMITIDOS.deny);
});

function ampliarIgnoreAtivo(texto) {
  const linhas = texto.split('\n');
  const indice = linhas.findIndex((linha) => /^ignore\s*=\s*\[/.test(linha));
  assert.notEqual(indice, -1, 'linha ignore ativa ausente');
  // Lista vazia (`ignore = []`) recebe a entrada sem vírgula; lista com itens recebe a vírgula. TOML válido nos dois casos.
  const linha = linhas[indice];
  linhas[indice] = /\[\s*\]\s*$/.test(linha)
    ? linha.replace(/\[\s*\]\s*$/, '["RUSTSEC-0000-0000"]')
    : linha.replace(/\]\s*$/, ', "RUSTSEC-0000-0000"]');
  return linhas.join('\n');
}

test('exceções de advisory reprovam quando a lista permitida é ampliada (caminho infeliz)', () => {
  for (const [arquivo, nome] of [[AUDIT, 'audit'], [DENY, 'deny']]) {
    const permitidos = IGNORADOS_PERMITIDOS[nome];
    const texto = fs.readFileSync(arquivo, 'utf8');
    const ampliado = ampliarIgnoreAtivo(texto);
    assert.notEqual(ampliado, texto, `${nome}: mutação não aplicou`);
    const toml = lerTomlTexto(ampliado);
    assert.notDeepEqual(ignoradosDeToml(toml), permitidos, `${nome}: exceção extra deveria reprovar`);
    assert.deepEqual(ignoradosDeToml(toml), [...permitidos, 'RUSTSEC-0000-0000']);
  }
});

test('políticas Rust têm testes que detectam remoção ou alteração das regras', () => {
  const audit = lerToml(AUDIT);
  const deny = lerToml(DENY);
  const clippy = fs.readFileSync(CLIPPY, 'utf8');
  const cargo = fs.readFileSync(path.join(RAIZ, 'Cargo.toml'), 'utf8');
  const crate = fs.readFileSync(path.join(RAIZ, 'crates', 'dominio', 'Cargo.toml'), 'utf8');
  const exigeRegra = (texto, expressao, nome) => assert.match(texto, expressao, nome);
  assert.deepEqual(audit.output?.deny, ['warnings'], 'audit deve negar warnings');
  assert.deepEqual(ignoradosDeToml(audit), IGNORADOS_PERMITIDOS.audit, 'audit deve manter só as exceções documentadas');
  assert.deepEqual(ignoradosDeToml(deny), IGNORADOS_PERMITIDOS.deny, 'deny deve manter só a exceção documentada');
  assert.equal(deny.bans?.wildcards, 'deny', 'deny deve bloquear wildcards');
  assert.equal(deny.sources?.['unknown-registry'], 'deny', 'deny deve bloquear registry desconhecido');
  exigeRegra(clippy, /too-many-lines-threshold\s*=\s*60/, 'clippy deve manter o limite');
  assert.match(cargo, /\[workspace\.lints\.clippy\][\s\S]*too_many_lines\s*=\s*"warn"/);
  assert.doesNotMatch(clippy, /^\s*excessive-nesting-threshold\s*=\s*4\s*$/m, 'clippy.toml não deve configurar excessive-nesting-threshold');
  assert.doesNotMatch(cargo, /^\s*excessive_nesting\s*=\s*"warn"\s*$/m, 'Cargo.toml não deve configurar excessive_nesting');
  exigeRegra(crate, /\[lints\]\s*\nworkspace\s*=\s*true/, 'crate deve herdar lints');
});

test('ci: o job rust roda todos os passos obrigatórios, na ordem', () => {
  assert.equal(primeiroPassoAusente(JOB_RUST, PASSOS_OBRIGATORIOS), null);
});

test('ci: cargo deny e cargo audit ficam habilitados, sem if que desabilite', () => {
  assert.deepEqual(problemasPassosSeguranca(TEXTO), []);

  const mutado = mutarPassosSeguranca(TEXTO);
  assert.notEqual(mutado, TEXTO, 'mutação com if falso não aplicou');
  assert.deepEqual(problemasPassosSeguranca(mutado), [
    'passo desabilitado por if: Licenças, origens e advisories (cargo deny)',
    'passo desabilitado por if: Vulnerabilidades (cargo audit)',
  ]);
});

test('ci: a checagem acusa passo removido do job rust (caminho infeliz)', () => {
  const sem = JOB_RUST.replace(/^ +run: cargo deny check\n/m, '');
  assert.equal(primeiroPassoAusente(sem, PASSOS_OBRIGATORIOS), 'cargo deny check');
  const fora = JOB_RUST.replace('cargo fmt --check', 'cargo fmt');
  assert.equal(primeiroPassoAusente(fora, PASSOS_OBRIGATORIOS), 'cargo fmt --check');
  const semMigrar = JOB_RUST.replace(/^ +run: cargo run --locked -p banco -- migrar\n/m, '');
  assert.equal(primeiroPassoAusente(semMigrar, PASSOS_OBRIGATORIOS), 'cargo run --locked -p banco -- migrar');
});

test('ci: banco migrar roda antes dos testes com as variáveis de dono já usadas', () => {
  const passo = JOB_RUST.slice(
    JOB_RUST.indexOf('- name: Migração do banco (banco migrar)'),
    JOB_RUST.indexOf('- name: Testes (cargo nextest)'),
  );
  assert.match(passo, /PHATI_BANCO_DONO_USUARIO:/);
  assert.match(passo, /PHATI_BANCO_DONO_SENHA:/);
  assert.match(passo, /PHATI_CHAVE_CPF:/);
  assert.doesNotMatch(passo, /DATABASE_URL_MIGRACAO/);
  const migrar = JOB_RUST.indexOf('cargo run --locked -p banco -- migrar');
  assert.ok(migrar >= 0, 'passo banco migrar ausente');
  assert.ok(migrar < JOB_RUST.indexOf('cargo nextest run --workspace'));
});

// Passo `Variáveis efêmeras` do job `docker`: todo valor de segredo gerado por `openssl rand` tem de receber
// `::add-mask::` antes de ir para `$GITHUB_ENV`; caso contrário o valor fica exposto no log do job.
function blocoVariaveisEfemeas(texto) {
  const inicio = texto.indexOf('- name: Variáveis efêmeras');
  const corpo = texto.slice(inicio);
  const fim = corpo.indexOf('\n      - ');
  return inicio === -1 ? '' : corpo.slice(0, fim === -1 ? undefined : fim);
}

function problemasDaMascaraDocker(texto) {
  const bloco = blocoVariaveisEfemeas(texto);
  if (!bloco) return ['passo Variáveis efêmeras ausente'];
  const problemas = [];
  const sensiveis = [
    'PHATI_CHAVE_SECRETA',
    'PHATI_CHAVE_CPF',
    'PHATI_SEGREDO_RLS',
    'PHATI_BANCO_SUPER_SENHA',
    'PHATI_BANCO_DONO_SENHA',
    'PHATI_BANCO_APP_SENHA',
    'PHATI_BANCO_REPLICADOR_SENHA',
  ];
  if (!/mascarar\(\) \{\n\s*printf '::add-mask::%s\\n' "\$2"\n\s*printf '%s=%s\\n' "\$1" "\$2" >> "\$GITHUB_ENV"/.test(bloco)) {
    problemas.push('função mascarar sem ::add-mask antes de $GITHUB_ENV');
  }
  for (const nome of sensiveis) {
    if (new RegExp(`echo "${nome}=`).test(bloco)) problemas.push(`${nome} vai direto para GITHUB_ENV sem máscara`);
    if (!new RegExp(`mascarar ${nome} "\\$\\(openssl rand`).test(bloco)) problemas.push(`${nome} sem mascarar após openssl rand`);
  }
  return problemas;
}

test('ci: job docker mascara todo valor sensível gerado com openssl rand antes de gravar em GITHUB_ENV', () => {
  assert.deepEqual(problemasDaMascaraDocker(TEXTO), []);
});

test('ci: a checagem acusa valor sensível sem add-mask (caminho infeliz)', () => {
  const bloco = blocoVariaveisEfemeas(TEXTO);
  assert.ok(bloco.length > 0);
  const mutado = TEXTO.replace(
    'mascarar PHATI_BANCO_DONO_SENHA "$(openssl rand -hex 16)"',
    'echo "PHATI_BANCO_DONO_SENHA=$(openssl rand -hex 16)" >> "$GITHUB_ENV"',
  );
  assert.notEqual(mutado, TEXTO, 'mutação não aplicou');
  assert.ok(problemasDaMascaraDocker(mutado).includes('PHATI_BANCO_DONO_SENHA vai direto para GITHUB_ENV sem máscara'));
  const semAddMask = TEXTO.replace("printf '::add-mask::%s\\n' \"$2\"\n", '');
  assert.notEqual(semAddMask, TEXTO, 'mutação não aplicou');
  assert.ok(problemasDaMascaraDocker(semAddMask).includes('função mascarar sem ::add-mask antes de $GITHUB_ENV'));
});

test('ci: o job rust não suprime falha (sem continue-on-error)', () => {
  assert.equal(/continue-on-error/.test(JOB_RUST), false);
  const com = `${JOB_RUST}\n    continue-on-error: true\n`;
  assert.equal(/continue-on-error/.test(com), true, 'a checagem deveria pegar continue-on-error');
});

test('ci: toda ação do job rust é fixada por SHA de 40 caracteres', () => {
  const usos = [...JOB_RUST.matchAll(/uses: ([^\s#]+)@([^\s#]+)/g)];
  assert.ok(usos.length >= 5, `esperava ao menos 5 ações, achei ${usos.length}`);
  for (const [, acao, ref] of usos) {
    assert.match(ref, /^[0-9a-f]{40}$/, `${acao} não está fixada por SHA (${ref})`);
  }
});

test('ci: o job rust tem PostGIS efêmero sem senha literal e bibliotecas GDAL/GEOS/PROJ de desenvolvimento', () => {
  assert.match(JOB_RUST, /\n {4}services:[\s\S]*\n {6}postgis:[\s\S]*image: postgis\/postgis:18-3\.7/);
  assert.match(JOB_RUST, /POSTGRES_HOST_AUTH_METHOD: trust/);
  assert.equal(/POSTGRES_PASSWORD:/.test(JOB_RUST), false);
  assert.match(JOB_RUST, /apt-get install -y --no-install-recommends libgdal-dev libgeos-dev libproj-dev/);
  assert.match(JOB_RUST, /ports:\n {10}- 5432:5432/);
  assert.match(JOB_RUST, /PHATI_TEST_DATABASE_URL: postgres:\/\/postgres@127\.0\.0\.1:5432\/phati/);
});

// T0A.11 (spec 021): sem o ecossistema cargo no Dependabot, as dependências Rust novas não recebem PR de atualização.
function blocoEcossistema(texto, nome) {
  const inicio = texto.indexOf(`  - package-ecosystem: ${nome}\n`);
  if (inicio === -1) return null;
  const proximo = texto.slice(inicio + 1).indexOf('\n  - package-ecosystem:');
  return proximo === -1 ? texto.slice(inicio) : texto.slice(inicio, inicio + 1 + proximo);
}

function problemasDependabotCargo(texto) {
  const bloco = blocoEcossistema(texto, 'cargo');
  if (!bloco) return ['ecossistema cargo ausente em .github/dependabot.yml'];
  const problemas = [];
  if (!/^ {4}directory: "\/"$/m.test(bloco)) problemas.push('cargo sem directory "/"');
  if (!/^ {6}interval: weekly$/m.test(bloco)) problemas.push('cargo sem interval weekly');
  return problemas;
}

test('dependabot: o ecossistema cargo está presente, na raiz e semanal (T0A.11)', () => {
  const texto = fs.readFileSync(path.join(RAIZ, '.github', 'dependabot.yml'), 'utf8');
  assert.deepEqual(problemasDependabotCargo(texto), []);
});

test('dependabot: a checagem acusa o ecossistema cargo removido ou renomeado (caminho infeliz)', () => {
  const texto = fs.readFileSync(path.join(RAIZ, '.github', 'dependabot.yml'), 'utf8');
  const semCargo = texto.replace(blocoEcossistema(texto, 'cargo'), '');
  assert.notEqual(semCargo, texto, 'mutação de remoção não aplicou');
  assert.deepEqual(problemasDependabotCargo(semCargo), ['ecossistema cargo ausente em .github/dependabot.yml']);
  const renomeado = texto.replace('  - package-ecosystem: cargo\n', '  - package-ecosystem: cargo-x\n');
  assert.notEqual(renomeado, texto, 'mutação de renomeação não aplicou');
  assert.deepEqual(problemasDependabotCargo(renomeado), ['ecossistema cargo ausente em .github/dependabot.yml']);
});

test('ci: a versão das ferramentas instaladas é a de ferramentas-rust.toml', () => {
  const trecho = trechoDoJob(TEXTO, 'rust');
  const instaladas = ferramentasDoInstalador(trecho);
  assert.ok(instaladas, 'job rust sem `tool:` do install-action');
  const fixas = ferramentasFixas(fs.readFileSync(FERRAMENTAS, 'utf8'));
  for (const [nome, versao] of Object.entries(fixas)) {
    if (nome.startsWith('cargo-')) assert.equal(instaladas[nome], versao, `${nome}: ci.yml instala ${instaladas[nome]}, ferramentas-rust.toml fixa ${versao}`);
  }
  const sqlx = /^\s*cargo install --locked --version 0\.9\.1 sqlx-cli/m;
  const wasm = /^\s*cargo install --locked --version 0\.2\.130 wasm-bindgen-cli/m;
  assert.match(trecho, sqlx);
  // Sem wasm no CI (spec 020, T5.9.9): o front é SvelteKit, sem ponte wasm.
  assert.doesNotMatch(trecho, /wasm-bindgen/);
  const echoOnly = trecho.replace(/^\s*(cargo install --locked --version 0\.9\.1 sqlx-cli.*)$/gm, '          echo "$1"');
  assert.doesNotMatch(echoOnly, sqlx);
  assert.doesNotMatch(echoOnly, wasm);
});

test('ferramentas-rust.toml fixa sqlx-cli e não fixa wasm-bindgen-cli (sem ponte wasm)', () => {
  const texto = fs.readFileSync(FERRAMENTAS, 'utf8');
  const fixas = ferramentasFixas(texto);
  assert.equal(fixas['sqlx-cli'], '0.9.1');
  assert.equal(fixas['wasm-bindgen-cli'], undefined, 'wasm-bindgen-cli ainda fixado em ferramentas-rust.toml');
});

test('ci: o job rust roda só com o escopo rust (molde dos outros jobs) e o agregador aceita o skip', () => {
  assert.match(JOB_RUST, /\n {4}needs: escopo\n/);
  assert.match(JOB_RUST, /\n {4}if: \$\{\{ !cancelled\(\) && needs\.escopo\.outputs\.rust != 'false' \}\}\n/);
  assert.match(TEXTO, /\n {6}rust: \$\{\{ steps\.escopo\.outputs\.rust \}\}\n/);
  const agregador = trechoDoJob(TEXTO, 'testes');
  assert.match(agregador, /RUST_ESCOPO: \$\{\{ needs\.escopo\.outputs\.rust \}\}/);
  assert.match(agregador, /if \[ "\$RUST_ESCOPO" != "false" \] && \[ "\$RUST" != "\$SUCESSO" \]; then[^\n]*exit 1; fi/);
  const semSkip = agregador.replace('if [ "$RUST_ESCOPO" != "false" ] && [ "$RUST" != "$SUCESSO" ]', 'if [ "$RUST" != "$SUCESSO" ]');
  assert.equal(/if \[ "\$RUST_ESCOPO" != "false" \] && \[ "\$RUST" /.test(semSkip), false, 'a checagem deveria pegar o agregador sem o escopo rust');
});

test('ci: a toolchain vem de rust-toolchain.toml, sem versão escrita no job', () => {
  assert.equal(/toolchain: /.test(JOB_RUST), false);
  assert.match(JOB_RUST, /rustup show active-toolchain/);
});

test('ci: o job rust envia clippy.json e lcov-rust.info como artefato', () => {
  assert.match(JOB_RUST, /name: relatorios-rust[\s\S]*clippy\.json[\s\S]*lcov-rust\.info/);
});

test('ci: a parte 2 roda tipos sem toolchain Rust no job testes-parte: PHATI_TIPOS_RUST=0 no passo do turbo, e a tarefa tipos recebe a variável', () => {
  const parte = trechoDoJob(TEXTO, 'testes-parte');
  const passo = parte.slice(parte.indexOf('- name: Testes via Turborepo'));
  assert.match(passo, /\n {8}env:\n {10}PHATI_TIPOS_RUST: "0"\n/);
  assert.equal(passo.includes('npx turbo run'), true, 'o passo do turbo mudou de lugar');
  const turbo = JSON.parse(fs.readFileSync(path.join(RAIZ, 'turbo.json'), 'utf8'));
  assert.ok(turbo.tasks.tipos.env.includes('PHATI_TIPOS_RUST'), 'tipos sem PHATI_TIPOS_RUST em env: o turbo não repassa');
  assert.equal(passo.includes('PHATI_TIPOS_RUST: "0"'), true);
});

test('ci: o agregador testes espera o job rust e reprova quando ele falha', () => {
  const agregador = trechoDoJob(TEXTO, 'testes');
  assert.match(agregador, /needs: \[escopo, testes-parte, rust, web, ensaio-restauracao\]/);
  assert.match(agregador, /RUST: \$\{\{ needs\.rust\.result \}\}/);
  assert.match(agregador, /if \[ "\$RUST_ESCOPO" != "false" \] && \[ "\$RUST" != "\$SUCESSO" \]; then[^\n]*exit 1; fi/);
  const sem = agregador.replace('needs: [escopo, testes-parte, rust, web, ensaio-restauracao]', 'needs: [escopo, testes-parte, web, ensaio-restauracao]');
  assert.equal(/needs: \[escopo, testes-parte, rust, web, ensaio-restauracao\]/.test(sem), false, 'a remoção de rust do needs deveria ser pega');
});

test('ci: o passo do piso usa o LCOV do passo llvm-cov (PHATI_LCOV_RUST), sem refazer o llvm-cov', () => {
  const piso = JOB_RUST.slice(JOB_RUST.indexOf('- name: Piso de cobertura'), JOB_RUST.indexOf('- name: Enviar relatórios'));
  assert.match(piso, /PHATI_LCOV_RUST: lcov-rust\.info/);
  assert.equal(/llvm-cov/.test(piso), false, 'o piso não pode rodar o llvm-cov de novo');
  const sem = piso.replace('PHATI_LCOV_RUST: lcov-rust.info\n', '');
  assert.equal(/PHATI_LCOV_RUST/.test(sem), false, 'a checagem deveria pegar a variável ausente');
});

// Passos do job `testes` (agregador), cada um como texto a partir de `- ` (6 espaços). Revisão (spec 019): o par e a
// barreira SQL de crates/ precisam rodar com escopo só rust, então checkout e setup-node também valem para rust.
function passosDoAgregador() {
  return trechoDoJob(TEXTO, 'testes').split('\n      - ').slice(1);
}

test('ci: checkout, setup-node e o passo do par rodam também com escopo rust (par de .rs em crates/ e migração SQL)', () => {
  const passos = passosDoAgregador();
  const checkout = passos.find((p) => p.includes('actions/checkout'));
  const setupNode = passos.find((p) => p.includes('actions/setup-node'));
  const par = passos.find((p) => p.startsWith('name: Par arquivo'));
  for (const [nome, passo] of [['checkout', checkout], ['setup-node', setupNode], ['Par arquivo–teste', par]]) {
    assert.ok(passo, `passo ${nome} não achado no job testes`);
    assert.match(passo, /needs\.escopo\.outputs\.rust != 'false'/, `${nome} sem o escopo rust no if`);
  }
});

test('ci: a checagem do par acusa passo sem o escopo rust (caminho infeliz)', () => {
  const par = passosDoAgregador().find((p) => p.startsWith('name: Par arquivo'));
  const sem = par.replace(/ \|\| needs\.escopo\.outputs\.rust != 'false'/, '');
  assert.equal(sem.includes("needs.escopo.outputs.rust != 'false'"), false, 'a remoção do escopo rust deveria ser pega');
});

test('ci: o passo do par roda o par de testes e a barreira SQL de crates/ contra a base, no mesmo passo', () => {
  const par = passosDoAgregador().find((p) => p.startsWith('name: Par arquivo'));
  assert.match(par, /BASE: origin\/\$\{\{ github\.base_ref \}\}/);
  assert.match(par, /\n {10}node \.githooks\/verificar-par-teste\.js "\$BASE"\n/);
  assert.match(par, /\n {10}node \.githooks\/verificar-migracao\.js "\$BASE"\n/);
});

test('ci: permissões mínimas por job e GH_TOKEN no passo do par', () => {
  assert.deepEqual(problemasPermissoesCI(TEXTO), []);
});

test('ci: a checagem de permissões acusa passo sem GH_TOKEN e job testes sem actions: read (caminho infeliz)', () => {
  const semToken = TEXTO.replace('          GH_TOKEN: ${{ github.token }}\n', '');
  assert.notEqual(semToken, TEXTO, 'mutação não aplicou');
  assert.ok(problemasPermissoesCI(semToken).includes('passo do par sem GH_TOKEN'));

  const semActions = TEXTO.replace('      contents: read\n      actions: read\n    steps:', '      contents: read\n    steps:');
  assert.notEqual(semActions, TEXTO, 'mutação não aplicou');
  assert.ok(problemasPermissoesCI(semActions).includes('job testes sem actions: read'));
});

// Bloco de prontidão do PgBouncer de teste (spec 020 T1.8): roda o trecho real do ci.yml com stubs de docker e sleep.
// A porta 6432 é trocada por uma porta livre (teste paralelo não briga por ela); o resto do trecho é o do workflow.
test('ci: prontidão do PgBouncer reprova com docker logs quando a porta segue fechada e passa quando abre (controle)', async () => {
  const net = require('node:net');
  // Ancora no laço cuja linha seguinte testa /dev/tcp/127.0.0.1/6432 (o primeiro `seq 30` do job é outro laço, do app).
  const linhas = TEXTO.split('\n');
  const alvo = linhas.findIndex((l) => l.includes('/dev/tcp/127.0.0.1/6432'));
  assert.notEqual(alvo, -1, 'linha de prontidão da porta 6432 ausente no ci.yml');
  const indice = linhas.slice(0, alvo + 1).findLastIndex((l) => /^ +for _ in \$\(seq 30\);/.test(l));
  assert.notEqual(indice, -1, 'laço de prontidão ausente antes da porta 6432');
  const recuo = linhas[indice].match(/^ +/)[0].length;
  const fim = linhas.findIndex((l, i) => i > alvo && l === ' '.repeat(recuo) + 'fi');
  assert.notEqual(fim, -1, 'fi do laço de prontidão ausente');
  const trecho = linhas.slice(indice, fim + 1).map((l) => l.slice(recuo)).join('\n');
  // Afirmado ANTES de executar: o trecho só pode testar a porta, sem curl, psql nem docker inspect.
  assert.doesNotMatch(trecho, /\bcurl\b|\bpsql\b|docker inspect/, 'trecho extraído tem comando que não é de prontidão');
  assert.match(trecho, /127\.0\.0\.1\/6432/, 'trecho sem a porta 6432');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgb-prontidao-'));
  const log = path.join(dir, 'chamadas.log');
  try {
    fs.writeFileSync(path.join(dir, 'docker'), '#!/bin/sh\necho "$*" >> "$LOG_STUB"\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const rodar = (porta) =>
      spawnSync('bash', ['-c', trecho.replaceAll('127.0.0.1/6432', `127.0.0.1/${porta}`)], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, LOG_STUB: log },
      });
    const escutar = (servidor) => new Promise((resolve) => servidor.listen(0, '127.0.0.1', () => resolve(servidor.address().port)));
    const livre = net.createServer();
    const portaFechada = await escutar(livre);
    await new Promise((resolve) => livre.close(resolve));

    const fechada = rodar(portaFechada);
    assert.equal(fechada.status, 1, fechada.stderr);
    assert.match(fs.readFileSync(log, 'utf8'), /^logs phati-pgb-teste$/m, 'docker logs phati-pgb-teste não foi chamado');

    fs.rmSync(log, { force: true });
    const aberta = net.createServer();
    const portaAberta = await escutar(aberta);
    const controle = rodar(portaAberta);
    await new Promise((resolve) => aberta.close(resolve));
    assert.equal(controle.status, 0, controle.stderr);
    assert.equal(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', '', 'porta aberta não pode acionar docker logs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// T0A.11 (spec 022): dependência nova entra com versão exata. A base é congelada: nome -> versões que existem SEM "="
// hoje (união de crates/*/Cargo.toml deste worktree, de phati-dev e de phati-dev-f2, lida em 2026-12-27). Mudar a versão
// de uma entrada desta base é permitido só atualizando a base aqui, no mesmo commit. `lettre` já está com "=" e não entra.
const BASE_SEM_IGUAL = {
  argon2: ['0.6.0'],
  base64: ['0.22.1'],
  chacha20poly1305: ['0.11.0'],
  fernet: ['0.2.2'],
  gdal: ['0.19.0'],
  hkdf: ['0.13.0'],
  hmac: ['0.13.0'],
  hex: ['0.4'],
  sha2: ['0.11.3'],
  serde_json: ['1'],
  sqlx: ['0.9.1'],
  thiserror: ['2'],
  tokio: ['1'],
  serial_test: ['3'],
  axum: ['0.8'],
  'axum-tower-sessions-csrf': ['0.1.4'],
  'async-trait': ['0.1'],
  'percent-encoding': ['2.3.2'],
  'rmp-serde': ['1'],
  rand: ['0.9'],
  serde: ['1'],
  serde_urlencoded: ['0.7'],
  tower: ['0.5'],
  'tower-sessions': ['0.15.0'],
  'tower-sessions-sqlx-store': ['0.16.0'],
  'tower-http': ['0.6.11'],
  'ts-rs': ['12.0.1'],
  time: ['0.3'],
  tracing: ['0.1'],
  'tracing-subscriber': ['0.3.24'],
};

const SECOES_DEPENDENCIA = ['dependencies', 'dev-dependencies', 'build-dependencies'];

// Função pura: lista as dependências de um manifesto já lido (objeto do tomllib): seções raiz, `target.*`,
// `workspace.dependencies`, `patch.*` e `replace`. As de patch/replace vêm com `emendada`: a base não as isenta.
function dependenciasDoManifesto(toml) {
  const lista = [];
  const coletar = (tabela) => {
    for (const secao of SECOES_DEPENDENCIA) {
      for (const [nome, valor] of Object.entries(tabela?.[secao] ?? {})) lista.push({ nome, valor, emendada: false });
    }
  };
  coletar(toml);
  for (const alvo of Object.values(toml?.target ?? {})) coletar(alvo);
  coletar(toml?.workspace);
  for (const fonte of Object.values(toml?.patch ?? {})) {
    for (const [nome, valor] of Object.entries(fonte)) lista.push({ nome, valor, emendada: true });
  }
  for (const [nome, valor] of Object.entries(toml?.replace ?? {})) lista.push({ nome, valor, emendada: true });
  return lista;
}

// Função pura: problemas de uma dependência contra a base. Path e workspace não são externas; git só passa com rev.
// A base é consultada pelo nome real da crate: `package = "..."` (renomeação) vale sobre a chave, nunca a chave sozinha.
function problemasDeDependencia({ nome, valor, emendada = false }, base) {
  const referencia = emendada ? {} : base;
  if (typeof valor === 'string') return problemaDeVersao(nome, valor, referencia, nome);
  if (valor.path !== undefined || valor.workspace === true) return [];
  if (valor.package !== undefined && typeof valor.package !== 'string') return [`${nome}: package não é texto`];
  if (valor.git !== undefined) return valor.rev === undefined ? [`${nome}: dependência git sem rev`] : [];
  if (typeof valor.version !== 'string') return [`${nome}: sem versão`];
  return problemaDeVersao(nome, valor.version, referencia, valor.package ?? nome);
}

// Exata = `=I.J.K`, com pré-release e build opcionais. `=1` e `=1.2` são faixas, não versão exata.
const VERSAO_EXATA = /^=\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const SUGESTAO_CARGO_LOCK = 'fixe com "=I.J.K" da versão que está no Cargo.lock';

function problemaDeVersao(nome, versao, base, crate) {
  if (versao.startsWith('=')) {
    return VERSAO_EXATA.test(versao) ? [] : [`${nome} ${versao}: "=" sem versão exata (${SUGESTAO_CARGO_LOCK})`];
  }
  return (base[crate] ?? []).includes(versao) ? [] : [`${nome} ${versao}: versão nova sem "=" (${SUGESTAO_CARGO_LOCK})`];
}

// Função pura: pacotes de registro (registry ou sparse) do Cargo.lock, como `nome@versão`, com o checksum que têm.
function pacotesDeRegistro(lock) {
  return (lock?.package ?? []).filter((p) => /^(registry|sparse)\+/.test(p.source ?? ''));
}

// Função pura: pacotes de registro do Cargo.lock sem checksum, como `nome@versão`.
function pacotesDeRegistroSemChecksum(lock) {
  return pacotesDeRegistro(lock)
    .filter((p) => typeof p.checksum !== 'string')
    .map((p) => `${p.name}@${p.version}`);
}

// Raiz (workspace e patch) e crates/*: o mesmo filtro de regra para os dois.
const MANIFESTOS_RUST = [
  path.join(RAIZ, 'Cargo.toml'),
  ...fs
    .readdirSync(path.join(RAIZ, 'crates'))
    .map((crate) => path.join(RAIZ, 'crates', crate, 'Cargo.toml'))
    .filter((arquivo) => fs.existsSync(arquivo)),
];

test('dependência nova entra com versão exata: toda dependência externa de Cargo.toml (raiz e crates/*) tem "=" ou está na base (T0A.11)', () => {
  const lidas = MANIFESTOS_RUST.flatMap((arquivo) => dependenciasDoManifesto(lerToml(arquivo)));
  assert.ok(lidas.length > 0, 'nenhuma dependência lida de Cargo.toml');
  const problemas = lidas.flatMap((dep) => problemasDeDependencia(dep, BASE_SEM_IGUAL));
  assert.deepEqual(problemas, []);
});

test('dependência nova entra com versão exata: a análise reprova o que sai da regra (caminho infeliz, incl. raiz, patch, replace e a crate nova ponytail-x)', () => {
  const problemas = (texto) => dependenciasDoManifesto(lerTomlTexto(texto)).flatMap((dep) => problemasDeDependencia(dep, BASE_SEM_IGUAL));

  assert.equal(dependenciasDoManifesto(lerTomlTexto('[dependencies]\nx = "1"\n')).length, 1, 'não leu a dependência sintética');
  assert.deepEqual(problemas('[dependencies]\nponytail-x = "1"\n'), [`ponytail-x 1: versão nova sem "=" (${SUGESTAO_CARGO_LOCK})`]);
  assert.equal(problemas('[dependencies]\nx = "1"\n').length, 1, 'x = "1" devia reprovar');
  assert.equal(problemas('[dependencies]\nx = "=1.2.3"\n').length, 0, 'x = "=1.2.3" devia passar');
  assert.equal(problemas('[dependencies]\nx = { version = "1", features = [] }\n').length, 1, 'versão em tabela sem "=" devia reprovar');
  assert.equal(problemas('[dependencies.x]\nversion = "=1.2.3"\n').length, 0, 'tabela [dependencies.x] com "=" devia passar');
  assert.equal(problemas('[dev-dependencies]\ny = "2"\n').length, 1, 'dev-dependency sem "=" devia reprovar');
  assert.equal(problemas('[build-dependencies]\ny = "2"\n').length, 1, 'build-dependency sem "=" devia reprovar');
  assert.equal(problemas('[target.\'cfg(unix)\'.dependencies]\ny = "2"\n').length, 1, 'dependência de target sem "=" devia reprovar');
  assert.equal(problemas('[dependencies]\nx = { git = "https://example.invalid/x.git" }\n').length, 1, 'git sem rev devia reprovar');
  assert.equal(problemas('[dependencies]\nx = { git = "https://example.invalid/x.git", rev = "abc1234" }\n').length, 0, 'git com rev devia passar');
  assert.equal(problemas('[dependencies]\nx = { path = "../x" }\n').length, 0, 'path não é externa');
  assert.equal(problemas('[dependencies]\nx = { workspace = true }\n').length, 0, 'workspace = true não é externa');
  assert.equal(problemas('[dependencies]\nargon2 = "0.6.0"\n').length, 0, 'versão na base devia passar');
  assert.equal(problemas('[dependencies]\nargon2 = "0.7.0"\n').length, 1, 'mesma crate com versão fora da base devia reprovar');
  assert.equal(problemas('[dependencies]\nx = { features = [] }\n').length, 1, 'dependência sem versão devia reprovar');
  assert.equal(problemas('[workspace.dependencies]\nnovadep3 = "9"\n').length, 1, 'workspace.dependencies sem "=" devia reprovar');
  assert.equal(problemas('[workspace.dependencies]\nx = { version = "=9.0.0" }\n').length, 0, 'workspace.dependencies com "=" devia passar');
  assert.equal(problemas('[patch.crates-io]\nargon2 = { git = "https://example.invalid/argon2.git" }\n').length, 1, 'patch com git sem rev devia reprovar');
  assert.equal(problemas('[patch.crates-io]\nargon2 = { git = "https://example.invalid/argon2.git", rev = "abc1234" }\n').length, 0, 'patch com git e rev devia passar');
  assert.equal(problemas('[patch.crates-io]\nargon2 = { version = "0.6.0" }\n').length, 1, 'patch não é isento pela base: versão sem "=" devia reprovar');
  assert.equal(problemas('[patch.crates-io]\nargon2 = { path = "../argon2" }\n').length, 0, 'patch com path não é externa');
  assert.equal(problemas('[replace]\n"argon2:0.6.0" = { git = "https://example.invalid/argon2.git" }\n').length, 1, 'replace com git sem rev devia reprovar');
  assert.equal(problemas('[replace]\n"argon2:0.6.0" = { version = "=0.6.0" }\n').length, 0, 'replace com "=" devia passar');
});

test('dependência nova entra com versão exata: "=" exige I.J.K e a base vale pelo nome real da crate (package = "...") (caminho infeliz)', () => {
  const problemas = (texto) => dependenciasDoManifesto(lerTomlTexto(texto)).flatMap((dep) => problemasDeDependencia(dep, BASE_SEM_IGUAL));
  assert.equal(problemas('[dependencies]\nx = "=1"\n').length, 1, '"=1" é faixa, devia reprovar');
  assert.equal(problemas('[dependencies]\nx = "=1.2"\n').length, 1, '"=1.2" é faixa, devia reprovar');
  assert.equal(problemas('[dependencies]\nx = { version = "=1", features = [] }\n').length, 1, 'tabela com "=1" devia reprovar');
  assert.equal(problemas('[dependencies]\nx = "=1.2.3-rc.1"\n').length, 0, 'pré-release com "=I.J.K" devia passar');
  assert.equal(problemas('[dependencies]\nx = "=1.2.3+build.5"\n').length, 0, 'build com "=I.J.K" devia passar');
  assert.equal(problemas('[dependencies]\nx = ">=1.2.3"\n').length, 1, 'requisito de faixa devia reprovar');
  assert.equal(problemas('[dependencies]\nminha = { package = "argon2", version = "0.6.0" }\n').length, 0, 'renomeação para crate na base devia passar');
  assert.equal(problemas('[dependencies]\nminha = { package = "argon2", version = "0.7.0" }\n').length, 1, 'renomeação para crate com versão fora da base devia reprovar');
  assert.equal(problemas('[dependencies]\nminha = { package = "argon2", version = "=0.7.0" }\n').length, 0, 'renomeação com "=I.J.K" devia passar');
  assert.equal(problemas('[dependencies]\nserde_json = { package = "evil-crate", version = "1" }\n').length, 1, 'chave na base não isenta crate renomeada fora da base');
  assert.equal(problemas('[dependencies]\nx = { package = 1, version = "=1.2.3" }\n').length, 1, 'package que não é texto devia reprovar');
});

test('todo pacote de registro no Cargo.lock tem checksum', () => {
  const lock = lerToml(path.join(RAIZ, 'Cargo.lock'));
  assert.ok(pacotesDeRegistro(lock).length > 0, 'Cargo.lock sem pacote de registro');
  assert.deepEqual(pacotesDeRegistroSemChecksum(lock), []);
});

test('todo pacote de registro no Cargo.lock tem checksum: a análise reprova registro sem checksum (caminho infeliz)', () => {
  const sem = lerTomlTexto('[[package]]\nname = "x"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n');
  assert.deepEqual(pacotesDeRegistroSemChecksum(sem), ['x@1.0.0']);
  const com = lerTomlTexto(
    '[[package]]\nname = "x"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "abc"\n',
  );
  assert.deepEqual(pacotesDeRegistroSemChecksum(com), []);
  const git = lerTomlTexto('[[package]]\nname = "x"\nversion = "1.0.0"\nsource = "git+https://example.invalid/x.git#abc"\n');
  assert.deepEqual(pacotesDeRegistroSemChecksum(git), [], 'pacote git não é de registro');
});
