'use strict';
// Infra da pilha Rust (spec 020 T5.1): prova, no repositório, que o compose de produção não publica porta no host,
// que o exemplo de ambiente não traz segredo, que o provisionamento do segredo RLS é idempotente e não sobrescreve
// segredo divergente, que o alvo inicial aponta um serviço do compose, que o Dockerfile constrói os artefatos
// esperados, que o compose+override efetivo sobe as duas cores com o alvo obrigatório e que o harness de navegador
// usa o compose de desenvolvimento. O `docker compose config` é o aceite da VM/CI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const RUST = path.join(RAIZ, 'infra', 'rust');
const compose = fs.readFileSync(path.join(RUST, 'compose.yaml'), 'utf8');
const composeImplantacao = fs.readFileSync(path.join(RUST, 'compose.implantacao.yaml'), 'utf8');
const composeDev = fs.readFileSync(path.join(RUST, 'compose.dev.yaml'), 'utf8');
const exemplo = fs.readFileSync(path.join(RUST, '.env.exemplo'), 'utf8');
const dockerfile = fs.readFileSync(path.join(RUST, 'Dockerfile'), 'utf8');
const runnerNavegador = fs.readFileSync(path.join(RAIZ, 'scripts', 'turbo', 'testes-navegador-rust.sh'), 'utf8');
const alvo = fs.readFileSync(path.join(RUST, 'alvo', 'alvo.conf'), 'utf8').trim();

test('compose de produção da pilha Rust não publica porta no host', () => {
  assert.doesNotMatch(compose, /^\s*ports:/m);
  assert.doesNotMatch(compose, /published/);
});

test('exemplo de ambiente da pilha Rust só traz nomes de variável, sem segredo', () => {
  // Os nomes das variáveis sensíveis aparecem vazios; nenhuma linha tem valor não vazio para segredo.
  for (const nome of ['PHATI_BANCO_SUPER_SENHA', 'PHATI_BANCO_DONO_SENHA', 'PHATI_BANCO_APP_SENHA', 'PHATI_CHAVE_CPF', 'PHATI_SEGREDO_RLS', 'PHATI_TUNEL_TOKEN', 'PHATI_ORIGEM_PUBLICA']) {
    const linha = exemplo.split('\n').find((l) => l.startsWith(`${nome}=`));
    assert.ok(linha, `falta a variável ${nome} no .env.exemplo`);
    assert.equal(linha, `${nome}=`, `a variável ${nome} tem valor (segredo) no .env.exemplo`);
  }
});

test('compose de produção provisiona app.rls_segredo depois da migração, antes do app, sem sobrescrever segredo divergente', () => {
  assert.match(compose, /^  provisionar:/m, 'serviço provisionar ausente');
  assert.match(compose, /INSERT INTO app\.rls_segredo/);
  assert.match(compose, /ON CONFLICT \(id\) DO NOTHING/);
  assert.doesNotMatch(compose, /ON CONFLICT \(id\) DO UPDATE SET segredo/, 'não pode sobrescrever o segredo em uso');
  assert.match(compose, /\\getenv segredo PHATI_SEGREDO_RLS/);
  assert.match(compose, /AS rls_ok \\gset/);
  assert.match(compose, /AS canonico \\gset/, 'provisionar precisa validar base64url canônico antes de gravar');
  assert.match(compose, /PHATI_SEGREDO_RLS fora da forma base64url canonica/);
  assert.match(compose, /provisionar: \{condition: service_completed_successfully\}/, 'o app precisa depender do provisionar');
  assert.match(compose, /migracao: \{condition: service_completed_successfully\}/, 'provisionar precisa rodar depois da migração');
});

test('provisionar executa contra Postgres descartável: grava, repete e recusa divergente e inválido sem alterar o valor', () => {
  const cfg = spawnSync('docker', ['compose', '-f', path.join(RUST, 'compose.yaml'), 'config', '--format', 'json'], { cwd: RAIZ, encoding: 'utf8' });
  assert.equal(cfg.status, 0, cfg.stderr);
  const comando = JSON.parse(cfg.stdout).services.provisionar.command;
  assert.ok(Array.isArray(comando) && comando[0] === 'sh' && comando[1] === '-c', 'comando do provisionar inesperado');
  // O `docker compose config` devolve o `$$` escapado; no contêiner o shell recebe `$`.
  const script = comando[2].replaceAll('$$', '$');
  const imagem = 'postgres:18@sha256:e754b839f447639b7004895f4d8a4bfcb4e9dbe3a1bc035f27f646562a16fd61';
  const acesso = 'sintetica';
  const nome = `phati-infra-rust-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  const subir = spawnSync(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--name',
      nome,
      '--label',
      `phati.teste=${process.pid}`,
      '--add-host',
      'banco:127.0.0.1',
      '-e',
      `POSTGRES_PASSWORD=${acesso}`,
      imagem,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(subir.status, 0, subir.stderr);
  try {
    let pronto = false;
    for (let i = 0; i < 60 && !pronto; i += 1) {
      const r = spawnSync('docker', ['exec', '-e', `PGPASSWORD=${acesso}`, nome, 'psql', '-q', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-c', 'SELECT 1'], { encoding: 'utf8' });
      if (r.status === 0) pronto = true;
      else spawnSync('sleep', ['0.5']);
    }
    assert.ok(pronto, 'Postgres descartável não ficou pronto');
    const preparar = spawnSync(
      'docker',
      ['exec', '-e', `PGPASSWORD=${acesso}`, nome, 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-c',
        'CREATE SCHEMA app; CREATE TABLE app.rls_segredo (id boolean PRIMARY KEY DEFAULT true CHECK (id), segredo bytea NOT NULL CHECK (octet_length(segredo) = 32));'],
      { encoding: 'utf8' },
    );
    assert.equal(preparar.status, 0, preparar.stderr);

    const rodar = (segredo) =>
      spawnSync(
        'docker',
        ['exec', '-e', `PGPASSWORD=${acesso}`, '-e', 'PHATI_BANCO_NOME=postgres', '-e', `PHATI_SEGREDO_RLS=${segredo}`, nome, comando[0], comando[1], script],
        { encoding: 'utf8' },
      );
    const ler = () => {
      const r = spawnSync('docker', ['exec', '-e', `PGPASSWORD=${acesso}`, nome, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-Atc', "SELECT encode(segredo, 'hex') FROM app.rls_segredo WHERE id"], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };

    const bytes1 = Buffer.from(Array.from({ length: 32 }, (_, i) => 0xfb - (i % 4)));
    const bytes2 = Buffer.alloc(32, 0x01);
    const segredo1 = bytes1.toString('base64').replaceAll('+', '-').replaceAll('/', '_');
    const segredo2 = bytes2.toString('base64').replaceAll('+', '-').replaceAll('/', '_');
    const invalidoPadrao = bytes1.toString('base64');
    assert.match(invalidoPadrao, /[+/]/, 'o caso inválido precisa ter caractere fora do base64url');

    const inicial = rodar(segredo1);
    assert.equal(inicial.status, 0, inicial.stderr);
    assert.equal(ler(), bytes1.toString('hex'), 'gravação inicial');

    const repetida = rodar(segredo1);
    assert.equal(repetida.status, 0, repetida.stderr);
    assert.equal(ler(), bytes1.toString('hex'), 'repetição com o mesmo segredo');

    const divergente = rodar(segredo2);
    assert.notEqual(divergente.status, 0, 'segredo diferente precisa falhar');
    assert.match(divergente.stderr, /rls_segredo divergente/);
    assert.equal(ler(), bytes1.toString('hex'), 'segredo divergente não pode sobrescrever o valor');

    const invalido = rodar(invalidoPadrao);
    assert.notEqual(invalido.status, 0, 'segredo fora do base64url canônico precisa falhar');
    assert.match(invalido.stderr, /base64url canonica/);
    assert.equal(ler(), bytes1.toString('hex'), 'segredo inválido não pode alterar o valor');

    const semPadding = rodar(segredo1.replace(/=$/, ''));
    assert.notEqual(semPadding.status, 0, 'segredo sem padding canônico precisa falhar');
    assert.equal(ler(), bytes1.toString('hex'), 'segredo sem padding não pode alterar o valor');
  } finally {
    spawnSync('docker', ['rm', '-f', nome], { encoding: 'utf8' });
  }
});

test('alvo inicial da pilha Rust aponta um serviço definido no compose', () => {
  const m = alvo.match(/^set \$alvo ([a-z0-9_]+);$/m);
  assert.ok(m, `alvo.conf sem set $alvo: ${alvo}`);
  const servicos = [...compose.matchAll(/^  ([a-z0-9_]+):/gm)].map((x) => x[1]);
  assert.ok(servicos.includes(m[1]), `$alvo=${m[1]} não é serviço do compose (${servicos.join(', ')})`);
});

test('nginx da pilha Rust monta diretório conf.d (não arquivo: inode obsoleto após git checkout)', () => {
  for (const [nome, texto] of [['compose.yaml', compose], ['compose.implantacao.yaml', composeImplantacao]]) {
    assert.match(texto, /-\s+\.\/nginx:\/etc\/nginx\/conf\.d:ro/, `${nome}: mount do diretório nginx ausente`);
    assert.doesNotMatch(texto, /\.\/nginx\.conf:/, `${nome}: mount de arquivo nginx.conf (inode obsoleto)`);
  }
  assert.ok(fs.existsSync(path.join(RUST, 'nginx', 'default.conf')), 'infra/rust/nginx/default.conf ausente');
});

test('Dockerfile da pilha Rust constrói os binários sem ponte wasm, roda como usuário não-root e executa o web', () => {
  assert.match(dockerfile, /FROM rust:1\.100-trixie@sha256:[0-9a-f]{64} AS construcao/, 'imagem de build sem digest fixo');
  assert.match(dockerfile, /FROM debian:trixie-slim@sha256:[0-9a-f]{64}/, 'imagem final sem digest fixo');
  // GDAL de sistema (T5.5.1): build com libgdal-dev e runtime com libgdal36; trixie traz 3.10.3, dentro de 3.8-3.13.
  assert.match(dockerfile, /apt-get install -y --no-install-recommends libgdal-dev/, 'build sem libgdal-dev');
  assert.match(dockerfile, /libgdal36/, 'runtime sem libgdal36');
  assert.match(dockerfile, /cargo build --locked --release -p banco -p web/);
  // T5.9.1: sem ponte wasm nem alvo wasm32 no Dockerfile; o front vem do build SvelteKit (estágio `web`).
  assert.doesNotMatch(dockerfile, /wasm|ponte_mapa|\/srv\/ponte/, 'Dockerfile ainda tem ponte wasm (T5.9.1)');
  assert.match(dockerfile, /COPY --from=construcao \/workspace\/target\/release\/banco \/usr\/local\/bin\/banco/);
  assert.match(dockerfile, /COPY --from=construcao \/workspace\/target\/release\/web \/usr\/local\/bin\/web/);
  assert.match(dockerfile, /COPY --from=web \/web\/build \/srv\/web/);
  assert.match(dockerfile, /^USER aplicacao$/m);
  assert.match(dockerfile, /^CMD \["web"\]$/m);
  // Mesmo passo do job web do CI: npm ci com --ignore-scripts (sem scripts de instalação de terceiros).
  assert.match(dockerfile, /^RUN npm ci --ignore-scripts \\$/m, 'Dockerfile do front sem --ignore-scripts');
  assert.doesNotMatch(dockerfile, /RUN npm ci \\$/m, 'Dockerfile do front ainda roda npm ci com scripts');
});

// Harness do navegador Rust: o front é construído como no CI e o app serve o build. Sem isso, /entrar e o mapa dão 503.
const PASSO_BUILD_HARNESS = /^\(cd "\$raiz\/web" && npm ci --ignore-scripts && npm run build\)$/m;
const APP_APONTA_BUILD = /^ {6}PHATI_WEB_ESTATICO: \/workspace\/web\/build$/m;

function harnessConstroiFrontAntesDoBackend(texto) {
  const passo = texto.search(PASSO_BUILD_HARNESS);
  const compila = texto.indexOf('compilar "$construcao"');
  return passo !== -1 && compila !== -1 && passo < compila;
}

test('harness do navegador Rust constrói o front antes do backend e o app serve esse build', () => {
  assert.ok(harnessConstroiFrontAntesDoBackend(runnerNavegador), 'harness sem npm ci --ignore-scripts + build de web/ antes de compilar');
  assert.match(composeDev, APP_APONTA_BUILD, 'app do compose de desenvolvimento sem PHATI_WEB_ESTATICO');
  // Sem a origem do satélite, a CSP do mapa não libera o tile e os testes de satélite do navegador falham.
  assert.match(composeDev, /^ {6}PHATI_MAPA_GOOGLE_TILES_ORIGEM: https:\/\/tile\.googleapis\.com$/m, 'app sem a origem do satélite na CSP');
  // Caso infeliz (o achado original): sem o passo de build, ou sem o apontamento, o verificador reprova.
  assert.equal(harnessConstroiFrontAntesDoBackend(runnerNavegador.replace(PASSO_BUILD_HARNESS, '')), false);
  assert.equal(APP_APONTA_BUILD.test(composeDev.replace(APP_APONTA_BUILD, '')), false);
});

// Satélite ligado no servidor: sem FUNDO_GOOGLE_ATIVO=1 a CSP do mapa fica em 'self' e o createSession é bloqueado (medido no navegador).
const SATELITE_LIGADO = /^ {6}PHATI_MAPA_FUNDO_GOOGLE_ATIVO: "1"$/m;
const SATELITE_COM_CHAVE = /^ {6}PHATI_MAPA_GOOGLE_CHAVE: \S+$/m;
test('app do compose de desenvolvimento liga o satélite no servidor (CSP e chave)', () => {
  assert.match(composeDev, SATELITE_LIGADO, 'app sem PHATI_MAPA_FUNDO_GOOGLE_ATIVO=1');
  assert.match(composeDev, SATELITE_COM_CHAVE, 'app sem PHATI_MAPA_GOOGLE_CHAVE');
  // Caso infeliz: sem a linha de ativo, o verificador reprova.
  assert.equal(SATELITE_LIGADO.test(composeDev.replace(SATELITE_LIGADO, '')), false);
});

test('compose de desenvolvimento (harness) segue separado do de produção', () => {
  assert.ok(fs.existsSync(path.join(RUST, 'compose.dev.yaml')), 'compose.dev.yaml ausente');
  assert.ok(fs.existsSync(path.join(RUST, 'Dockerfile')), 'Dockerfile ausente');
  assert.ok(fs.existsSync(path.join(RUST, 'pilha.conf')), 'pilha.conf ausente');
});

test('compose.yaml + compose.implantacao.yaml efetivos: duas cores, restart, alvo obrigatório e rejeição sem PHATI_ALVO_DIR', () => {
  const base = ['compose', '-f', path.join(RUST, 'compose.yaml'), '-f', path.join(RUST, 'compose.implantacao.yaml'), 'config', '--format', 'json'];
  const env = { ...process.env, PHATI_ALVO_DIR: '/tmp/phati-alvo-teste' };
  const r = spawnSync('docker', base, { cwd: RAIZ, encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(r.stdout);
  assert.ok(cfg.services.app_azul && cfg.services.app_verde, 'as duas cores precisam estar disponíveis');
  assert.equal((cfg.services.app_verde.profiles ?? []).length, 0, 'profiles: !reset [] precisa liberar o app_verde');
  assert.equal(cfg.services.app_azul.restart, 'unless-stopped');
  assert.equal(cfg.services.app_verde.restart, 'unless-stopped');
  assert.equal(cfg.services.app_verde.depends_on.provisionar.condition, 'service_completed_successfully');
  assert.ok(cfg.services.nginx.volumes.some((v) => v.type === 'bind' && v.target === '/etc/nginx/alvo'), 'montagem do alvo no nginx ausente');
  assert.ok(cfg.services.nginx.volumes.some((v) => v.type === 'bind' && v.target === '/etc/nginx/conf.d'), 'montagem do diretório conf.d ausente');

  const envSem = { ...process.env };
  delete envSem.PHATI_ALVO_DIR;
  const sem = spawnSync('docker', base, { cwd: RAIZ, encoding: 'utf8', env: envSem });
  assert.notEqual(sem.status, 0, 'sem PHATI_ALVO_DIR o compose de implantação precisa recusar');
  assert.match(sem.stderr, /PHATI_ALVO_DIR/);
});

test('runner de navegador da pilha Rust usa compose.dev.yaml, que define os serviços, portas e rede do harness', () => {
  assert.match(runnerNavegador, /-f "\$raiz\/infra\/rust\/compose\.dev\.yaml"/);
  for (const servico of ['banco', 'migracao', 'provisionar', 'app']) {
    assert.match(composeDev, new RegExp(`^  ${servico}:`, 'm'), `compose.dev.yaml sem o serviço ${servico}`);
  }
  assert.match(composeDev, /127\.0\.0\.1:55499:5432/);
  assert.match(composeDev, /network_mode: host/);
  assert.match(composeDev, /PHATI_PORTA: "30001"/);
});

test('compose de desenvolvimento usa a imagem trixie com o digest do Dockerfile e instala libgdal-dev nos serviços que compilam com gdal', () => {
  const dockerfileRust = fs.readFileSync(path.join(RUST, 'Dockerfile'), 'utf8');
  const digest = dockerfileRust.match(/FROM rust:1\.100-trixie@(sha256:[0-9a-f]{64}) AS construcao/)?.[1];
  assert.ok(digest, 'Dockerfile sem a imagem trixie com digest');
  assert.doesNotMatch(composeDev, /bookworm/, 'compose de desenvolvimento ainda usa bookworm (GDAL 3.6.2, fora da faixa 3.8-3.13)');
  for (const servico of ['migracao', 'app']) {
    const bloco = blocoDev(servico);
    assert.ok(bloco.includes(`image: rust:1.100-trixie@${digest}`), `${servico} fora da imagem trixie com o digest do Dockerfile`);
    assert.match(bloco, /apt-get install -y -qq --no-install-recommends libgdal-dev pkg-config/, `${servico} sem libgdal-dev pkg-config`);
  }
});

test('harness de navegador constrói a imagem do banco a partir do repositório, sem depender de imagem local', () => {
  // Regressão: `image: phati-banco_novo:latest` existia só na VM de desenvolvimento; no CI o pull falhava (run 51262136011).
  assert.doesNotMatch(composeDev, /^\s+image: phati-/m, 'compose.dev.yaml depende de imagem local phati-*');
  // A âncora define o contexto uma vez (servidor/banco); os três serviços que usam a imagem só referenciam a âncora.
  assert.match(composeDev, /^    build: &imagem_banco\n {6}context: \.\.\/\.\.\/servidor\/banco$/m, 'âncora imagem_banco sem context servidor/banco');
  for (const servico of ['banco', 'provisionar', 'pgbouncer_papel']) {
    assert.match(blocoDev(servico), /^    build: (&imagem_banco|\*imagem_banco)$/m, `${servico} sem build a partir de servidor/banco`);
  }
  assert.match(runnerNavegador, /up -d --build/, 'o harness precisa reconstruir a imagem a partir do repositório a cada subida');
});

// Bloco de um serviço do compose.dev.yaml (do `  nome:` até o próximo serviço ou seção de topo). Sem bloco, o teste reprova.
const blocoDev = (nome) => {
  const m = composeDev.match(new RegExp(`^  ${nome}:\\n((?:(?:    .*|)\\n)*)`, 'm'));
  assert.ok(m, `compose.dev.yaml sem o serviço ${nome}`);
  return m[1];
};

test('compose de desenvolvimento sobe o PgBouncer de teste (modelo de produção, admin só no harness, porta só em 127.0.0.1)', () => {
  const pgb = blocoDev('pgbouncer');
  assert.match(pgb, /ports:\n\s+- "127\.0\.0\.1:6432:6432"/, 'porta do PgBouncer fora de 127.0.0.1:6432');
  assert.doesNotMatch(composeDev, /^\s+- "(?!127\.0\.0\.1:)\d[^"]*"$/m, 'alguma porta publicada fora de 127.0.0.1');
  assert.match(pgb, /\.\.\/\.\.\/infra\/rust\/pgbouncer\.ini:\/etc\/pgbouncer\/modelo-rust\.ini:ro/, 'modelo de produção não montado');
  assert.match(pgb, /admin_users = phati_pgb_teste/, 'admin_users ausente no harness');
  assert.doesNotMatch(fs.readFileSync(path.join(RUST, 'pgbouncer.ini'), 'utf8'), /admin_users/, 'admin_users vazou para o modelo de produção');
  assert.match(pgb, /PHATI_BANCO_DESTINO: banco/);
  assert.match(blocoDev('pgbouncer_auth'), /command: auth/, 'pgbouncer_auth precisa gravar o userlist');
  assert.match(blocoDev('pgbouncer_auth'), /PHATI_BANCO_APP_USUARIO: phati_pgb_teste/);
  assert.match(blocoDev('pgbouncer_papel'), /CREATE ROLE phati_pgb_teste LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;/, 'papel de login do PgBouncer ausente');
  assert.match(pgb, /test", "-S", "\/tmp\/pgb\/pgb\/\.s\.PGSQL\.6432"/, 'healthcheck do PgBouncer ausente (como em produção)');
  assert.doesNotMatch(composeDev, /image: phati-pgb-teste/, 'duas builds não podem dividir a mesma tag');
  assert.match(composeDev, /up -d --wait banco pgbouncer/, 'cabeçalho sem o comando de subida local');
  assert.match(composeDev, /export PHATI_TEST_PGBOUNCER_URL=/, 'cabeçalho sem a variável do PgBouncer');
  assert.match(blocoDev('pgbouncer_papel'), /GRANT app TO phati_pgb_teste/, 'papel de login precisa ser membro de app');
  assert.match(blocoDev('pgbouncer_papel'), /PHATI_BANCO_PGB_SENHA: \$\{PHATI_BANCO_PGB_SENHA:\?\}/, 'senha do papel sem vir do ambiente');
  assert.doesNotMatch(composeDev, /PASSWORD '[^$]/, 'senha literal no compose de desenvolvimento');
  assert.match(composeDev, /^volumes:\n  pgb_cfg:/m, 'volume pgb_cfg ausente');
});

test('runner de navegador exporta a senha que o compose de dev exige, sem depender da URL do PgBouncer', () => {
  assert.match(runnerNavegador, /export PHATI_BANCO_PGB_SENHA="\$\(openssl rand -hex 16\)"/, 'compose exige PHATI_BANCO_PGB_SENHA (${:?}); sem ela o runner quebra');
  assert.doesNotMatch(runnerNavegador, /PHATI_TEST_PGBOUNCER_URL/, 'o runner de navegador não consome a URL do PgBouncer');
});

test('pgbouncer_papel é idempotente e alinha a senha por ALTER ROLE, sem senha no SQL montado pelo shell', () => {
  const bloco = blocoDev('pgbouncer_papel');
  assert.match(bloco, /\\getenv senha PHATI_BANCO_PGB_SENHA/, 'a senha precisa vir do ambiente pelo psql');
  assert.match(bloco, /WHERE rolname = 'phati_pgb_teste'\) AS falta \\gset/, 'sem a guarda de existência do papel');
  assert.match(bloco, /\\if :falta\n/, 'CREATE ROLE precisa ficar sob a guarda');
  assert.match(bloco, /ALTER ROLE phati_pgb_teste .*PASSWORD :'senha';/, 'segundo up não alinha a senha');
  assert.doesNotMatch(bloco, /PASSWORD '/, 'senha literal ou interpolada pelo shell');
  assert.doesNotMatch(bloco, /psql .* -c /, 'SQL com senha não pode passar por -c (o psql não expande variável nele)');
});

test('pgbouncer_papel roda duas vezes e troca a senha no Postgres descartável (aspas, barra e cifrão; sem senha reprova)', () => {
  const m = blocoDev('pgbouncer_papel').match(/^ {6}- \|\n((?: {8}.*\n)+)/m);
  assert.ok(m, 'script do pgbouncer_papel fora do bloco literal');
  const script = m[1].replace(/^ {8}/gm, '');
  const imagem = 'postgres:18@sha256:e754b839f447639b7004895f4d8a4bfcb4e9dbe3a1bc035f27f646562a16fd61';
  const sufixo = `${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  const nome = `phati-pgb-papel-${sufixo}`;
  const rede = `phati-pgb-rede-${sufixo}`;
  const superSenha = 'superteste';
  const docker = (args) => spawnSync('docker', args, { encoding: 'utf8' });
  assert.equal(docker(['network', 'create', rede]).status, 0, 'rede descartável não criada');
  try {
    const subir = docker(['run', '-d', '--rm', '--name', nome, '--network', rede, '--network-alias', 'banco', '-e', `POSTGRES_PASSWORD=${superSenha}`, imagem]);
    assert.equal(subir.status, 0, subir.stderr);
    const sqlServidor = (sql) =>
      docker(['exec', '-e', `PGPASSWORD=${superSenha}`, nome, 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-Atc', sql]);
    let pronto = false;
    for (let i = 0; i < 60 && !pronto; i += 1) {
      if (sqlServidor('SELECT 1').status === 0) pronto = true;
      else spawnSync('sleep', ['0.5']);
    }
    assert.ok(pronto, 'Postgres descartável não ficou pronto');
    assert.equal(sqlServidor('CREATE ROLE app NOLOGIN').status, 0, 'papel app não criado');

    // Mesmo script do compose, rodado num contêiner de psql na rede do Postgres (alias banco).
    const aplicar = (senha) =>
      docker(['run', '--rm', '--network', rede, '-e', `PGPASSWORD=${superSenha}`, ...(senha === undefined ? [] : ['-e', `PHATI_BANCO_PGB_SENHA=${senha}`]), imagem, 'sh', '-c', script]);
    const entrar = (senha) => docker(['run', '--rm', '--network', rede, '-e', `PGPASSWORD=${senha}`, imagem, 'psql', '-h', 'banco', '-U', 'phati_pgb_teste', '-d', 'postgres', '-Atc', 'SELECT 1']);

    const senha1 = "ab'cd\\ef$g";
    const primeira = aplicar(senha1);
    assert.equal(primeira.status, 0, primeira.stderr);
    const repetida = aplicar(senha1);
    assert.equal(repetida.status, 0, repetida.stderr);
    assert.equal(entrar(senha1).stdout.trim(), '1', 'papel não entra com a senha gravada');
    assert.equal(sqlServidor("SELECT pg_has_role('phati_pgb_teste', 'app', 'MEMBER')").stdout.trim(), 't', 'papel sem GRANT app');

    const senha2 = 'troca-2';
    const trocada = aplicar(senha2);
    assert.equal(trocada.status, 0, trocada.stderr);
    assert.equal(entrar(senha2).stdout.trim(), '1', 'ALTER ROLE não trocou a senha');
    assert.notEqual(entrar(senha1).status, 0, 'senha antiga ainda entra');

    const semSenha = aplicar(undefined);
    assert.notEqual(semSenha.status, 0, 'sem PHATI_BANCO_PGB_SENHA o script precisa falhar');
  } finally {
    docker(['rm', '-f', nome]);
    docker(['network', 'rm', rede]);
  }
});

test('serviço semente da homologação: one-shot por profile, fora do up, único com PHATI_AMBIENTE=homologacao, senha sem padrão', () => {
  assert.match(compose, /PHATI_SEED_SENHA: \$\{PHATI_SEED_SENHA-\}/, 'senha da semente precisa vir sem padrão');
  assert.doesNotMatch(compose, /PHATI_SEED_SENHA: \$\{PHATI_SEED_SENHA:-/, 'senha da semente não pode ter padrão');
  const servicos = spawnSync('docker', ['compose', '-f', path.join(RUST, 'compose.yaml'), 'config', '--services'], { cwd: RAIZ, encoding: 'utf8' });
  assert.equal(servicos.status, 0, servicos.stderr);
  assert.ok(!servicos.stdout.split('\n').includes('semente'), 'semente não pode subir com o up (profile inativo)');
  const cfg = spawnSync('docker', ['compose', '--profile', 'semente', '-f', path.join(RUST, 'compose.yaml'), 'config', '--format', 'json'], { cwd: RAIZ, encoding: 'utf8' });
  assert.equal(cfg.status, 0, cfg.stderr);
  const servicosCfg = JSON.parse(cfg.stdout).services;
  assert.deepEqual(servicosCfg.semente.profiles, ['semente']);
  assert.deepEqual(Object.keys(servicosCfg.semente.depends_on ?? {}), ['banco'], 'semente não pode depender de migracao/provisionar: escreveriam antes da guarda');
  assert.equal(servicosCfg.semente.environment.PHATI_AMBIENTE, 'homologacao');
  assert.equal(servicosCfg.semente.environment.PHATI_DADOS, 'sinteticos');
  for (const [nome, servico] of Object.entries(servicosCfg)) {
    if (nome !== 'semente') assert.notEqual(servico.environment?.PHATI_AMBIENTE, 'homologacao', `${nome} não pode definir PHATI_AMBIENTE=homologacao`);
  }
});

test('camadas raster: app monta o volume privado só leitura e CAMADAS_DIR aponta para ele (spec 020 T5.5.3)', () => {
  for (const [nome, texto] of [['compose.yaml', compose], ['compose.dev.yaml', composeDev]]) {
    assert.match(texto, /camadas_raster:\/camadas:ro/, `${nome} monta camadas_raster só leitura em /camadas`);
    assert.match(texto, /CAMADAS_DIR: \$\{CAMADAS_DIR:-\/camadas\}/, `${nome} define CAMADAS_DIR`);
    assert.doesNotMatch(texto, /camadas_raster:\/camadas(?!:ro)/, `${nome} não monta camadas com escrita`);
  }
  assert.doesNotMatch(compose, /^\s*ports:/m, 'o volume de camadas não abre porta');
});

// Front SvelteKit no Dockerfile (spec 020 T5.9.8): o Node fica só no estágio `web` (build); a imagem final não tem node nem npm.
function estagioFinal(texto) {
  const linhas = texto.split('\n');
  const inicio = linhas.reduce((ultimo, linha, i) => (/^FROM /.test(linha) ? i : ultimo), -1);
  return linhas.slice(inicio);
}

// Linhas úteis (sem comentário) do estágio final que trazem Node ou npm: instalação, imagem ou binário.
function nodeNoEstagioFinal(texto) {
  return estagioFinal(texto).filter((linha) => !linha.trimStart().startsWith('#') && /\b(node|nodejs|npm)\b|FROM node/i.test(linha));
}

test('Dockerfile: estágio web builda o SvelteKit com Node fixo por digest e copia o build para a imagem final (T5.9.8)', () => {
  assert.match(dockerfile, /^FROM node:24-trixie-slim@sha256:[0-9a-f]{64} AS web$/m, 'estágio Node sem digest fixo');
  assert.match(dockerfile, /^RUN npm ci --ignore-scripts \\$/m, 'estágio web sem npm ci --ignore-scripts');
  assert.match(dockerfile, /^\s+&& npm run build$/m, 'estágio web sem npm run build');
  assert.match(dockerfile, /^COPY --from=web \/web\/build \/srv\/web$/m, 'imagem final sem o build estático');
  assert.match(dockerfile, /^ENV PHATI_WEB_ESTATICO=\/srv\/web$/m, 'imagem final sem PHATI_WEB_ESTATICO');
});

test('Dockerfile: imagem final é debian sem Node nem npm (feliz)', () => {
  assert.match(estagioFinal(dockerfile)[0], /^FROM debian:trixie-slim@sha256:/);
  assert.deepEqual(nodeNoEstagioFinal(dockerfile), []);
});

test('Dockerfile: reprova Node na imagem final (infeliz, mutações em memória)', () => {
  const comApt = dockerfile.replace('curl libgdal36', 'curl libgdal36 nodejs npm');
  assert.notEqual(comApt, dockerfile, 'mutação apt não aplicada');
  assert.ok(nodeNoEstagioFinal(comApt).length > 0, 'apt com nodejs/npm passou');
  const comImagem = dockerfile.replace(/^FROM debian:trixie-slim@sha256:[0-9a-f]{64}$/m, 'FROM node:24-trixie-slim');
  assert.notEqual(comImagem, dockerfile, 'mutação de imagem não aplicada');
  assert.ok(nodeNoEstagioFinal(comImagem).length > 0, 'imagem final node passou');
  const comBinario = dockerfile.replace('USER aplicacao', 'COPY --from=web /usr/local/bin/node /usr/local/bin/node\nUSER aplicacao');
  assert.ok(nodeNoEstagioFinal(comBinario).length > 0, 'copia de binário node passou');
});

// Tokens que web/src importa de servidor/ (`../../../../servidor/...`): no estágio `web` o caminho cai em /servidor, então o
// Dockerfile tem de copiar o diretório para lá. Sem a cópia o `vite build` falha com UNRESOLVED_IMPORT (achado do CodeRabbit).
function copiasEsperadas() {
  const raizWeb = path.join(RAIZ, 'web', 'src');
  const esperadas = new Set();
  for (const arquivo of fs.readdirSync(raizWeb, { recursive: true }).filter((f) => /\.(svelte|ts)$/.test(f))) {
    const relDir = path.posix.dirname(arquivo.split(path.sep).join('/'));
    const texto = fs.readFileSync(path.join(raizWeb, arquivo), 'utf8');
    for (const m of texto.matchAll(/^\s*import '(\.\.?\/[^']*servidor\/[^']*)';/gm)) {
      const destino = path.posix.dirname(path.posix.join('/web/src', relDir, m[1]));
      esperadas.add(`COPY ${destino.slice(1)} ${destino}`);
    }
  }
  return esperadas;
}

test('Dockerfile: o estágio web copia os tokens que web/src importa de servidor/', () => {
  const linhas = dockerfile.split('\n');
  const esperadas = copiasEsperadas();
  assert.ok(esperadas.size > 0, 'nenhum import de servidor/ achado em web/src (teste sem alvo)');
  for (const linha of esperadas) assert.ok(linhas.includes(linha), `Dockerfile sem a cópia: ${linha}`);
});

test('sem a cópia dos tokens, a checagem reprova (mutação em memória)', () => {
  const sem = dockerfile.split('\n').filter((l) => !l.startsWith('COPY servidor/projeto/static/projeto/agrion/tokens ')).join('\n');
  const linhas = sem.split('\n');
  assert.ok([...copiasEsperadas()].some((linha) => !linhas.includes(linha)));
});

// Repasse das seis variáveis SMTP do e-mail de redefinição (spec 020 T6.1) ao contêiner do app; sem a linha a recuperação não envia.
const VARIAVEIS_EMAIL = ['HOST', 'PORTA', 'USUARIO', 'SENHA', 'PRAZO', 'REMETENTE'].map((n) => `PHATI_EMAIL_${n}`);
const repasse = (nome) => new RegExp(`^ {6}${nome}: \\$\\{${nome}:-\\}$`, 'm');

test('compose da pilha Rust repassa as seis variáveis PHATI_EMAIL_* ao app', () => {
  for (const nome of VARIAVEIS_EMAIL) assert.match(compose, repasse(nome), `compose.yaml sem o repasse de ${nome}`);
});

test('sem o repasse de uma variável SMTP, a checagem reprova (mutação em memória)', () => {
  for (const nome of VARIAVEIS_EMAIL) {
    const sem = compose.replace(new RegExp(`^ {6}${nome}: .*\\n`, 'm'), '');
    assert.notEqual(sem, compose, `mutação de ${nome} não aplicada`);
    assert.doesNotMatch(sem, repasse(nome), `checagem não pegou a falta de ${nome}`);
  }
});

// Healthcheck do banco por TCP (`-h 127.0.0.1`): sem ele, o pg_isready por socket aceita o servidor temporário do initdb
// e o papel do PgBouncer roda antes do banco estar pronto (medido: pgbouncer_papel saiu com rc 2 no compose.dev.yaml).
const pgIsReady = (yaml) => yaml.split('\n').filter((l) => l.includes('pg_isready'));

test('healthcheck pg_isready dos composes da pilha Rust checa por TCP (-h 127.0.0.1)', () => {
  for (const [nome, yaml] of [['compose.yaml', compose], ['compose.dev.yaml', composeDev]]) {
    const linhas = pgIsReady(yaml);
    assert.ok(linhas.length > 0, `${nome} sem pg_isready (teste sem alvo)`);
    for (const linha of linhas) assert.match(linha, /pg_isready -h 127\.0\.0\.1 /, `${nome} com pg_isready por socket: ${linha.trim()}`);
  }
});

test('sem -h 127.0.0.1 no pg_isready, a checagem reprova (mutação em memória)', () => {
  const sem = compose.replace('pg_isready -h 127.0.0.1 ', 'pg_isready ');
  assert.notEqual(sem, compose, 'mutação não aplicada');
  assert.ok(pgIsReady(sem).some((l) => !/pg_isready -h 127\.0\.0\.1 /.test(l)), 'checagem não pegou pg_isready sem TCP');
});
