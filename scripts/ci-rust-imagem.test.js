'use strict';
// Shell dos passos cargo do job rust (scripts/ci-rust-imagem.sh, decisão de 2026-12-22): a imagem vem do Dockerfile de
// produção; o contêiner é um só por job (criado no primeiro passo, `docker exec` nos seguintes, encerrado no último), com
// a rede do host; o cache do cargo do host entra no CARGO_HOME da imagem; a posse dos arquivos volta ao runner; e o ci.yml
// não copia a referência da imagem. Docker falso: registra cada chamada e mantém o estado dos contêineres em uma pasta.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const WRAPPER = path.join(RAIZ, 'scripts', 'ci-rust-imagem.sh');
const DOCKERFILE = fs.readFileSync(path.join(RAIZ, 'infra', 'rust', 'Dockerfile'), 'utf8');
const CI = fs.readFileSync(path.join(RAIZ, '.github', 'workflows', 'ci.yml'), 'utf8');
const IMAGEM_DOCKERFILE = DOCKERFILE.match(/^FROM (rust:[^ ]+) AS construcao$/m)?.[1];
const NOME_CONTEINER = 'phati-ci-rust-1-1-rust';

// Docker falso: cada chamada vira um registro (argumentos separados por NUL, registros por RS). `inspect` e `rm` usam a
// pasta de estado (um arquivo por contêiner); `exec` sai com FAKE_DOCKER_RC.
const DOCKER_FALSO = `#!/usr/bin/env bash
{ printf '%s\\0' "$@"; printf '\\036'; } >> "$FAKE_DOCKER_LOG"
case "$1" in
  inspect) [ -e "$FAKE_DOCKER_ESTADO/$2" ] ;;
  run) : > "$FAKE_DOCKER_ESTADO/$4" ;;
  rm) unlink "$FAKE_DOCKER_ESTADO/$3" ;;
  exec) exit "\${FAKE_DOCKER_RC:-0}" ;;
  *) exit 2 ;;
esac
`;

function ambiente(pasta, extra = {}) {
  const bin = path.join(pasta, 'bin');
  const estado = path.join(pasta, 'estado');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(estado, { recursive: true });
  fs.writeFileSync(path.join(bin, 'docker'), DOCKER_FALSO, { mode: 0o755 });
  return {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_DOCKER_LOG: path.join(pasta, 'chamadas.bin'),
    FAKE_DOCKER_ESTADO: estado,
    GITHUB_WORKSPACE: pasta,
    GITHUB_RUN_ID: '1',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_JOB: 'rust',
    RUNNER_TEMP: path.join(pasta, 'temp'),
    CARGO_HOME: path.join(pasta, 'cargo-inexistente'),
    ...extra,
  };
}

function rodar(env, roteiro = '/tmp/roteiro-teste.sh', script = WRAPPER, args = null) {
  return spawnSync('bash', args ?? [script, roteiro], { cwd: RAIZ, env, encoding: 'utf8' });
}

// Lista de chamadas ao docker, cada uma como array de argumentos.
function chamadas(pasta) {
  const arquivo = path.join(pasta, 'chamadas.bin');
  if (!fs.existsSync(arquivo)) return [];
  return fs
    .readFileSync(arquivo, 'utf8')
    .split('\x1e')
    .filter((registro) => registro.length > 0)
    .map((registro) => registro.split('\0').slice(0, -1));
}

const porComando = (lista, comando) => lista.filter((c) => c[0] === comando);

function pastaTemporaria() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ci-rust-imagem-'));
}

function comPasta(fn) {
  const pasta = pastaTemporaria();
  try {
    fn(pasta);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
}

test('a imagem do Dockerfile de produção existe e tem digest (fonte única)', () => {
  assert.ok(IMAGEM_DOCKERFILE, 'Dockerfile sem FROM rust:... AS construcao');
  assert.match(IMAGEM_DOCKERFILE, /^rust:1\.100-trixie@sha256:[0-9a-f]{64}$/);
});

test('caminho feliz: o primeiro passo cria o contêiner do job na imagem do Dockerfile e roda o roteiro com docker exec', () => comPasta((pasta) => {
  const env = ambiente(pasta, { PHATI_TEST_DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/phati' });
  const r = rodar(env);
  assert.equal(r.status, 0, r.stderr);
  const lista = chamadas(pasta);
  const criacao = porComando(lista, 'run');
  assert.equal(criacao.length, 1, 'o contêiner do job é criado uma vez');
  const run = criacao[0];
  assert.ok(run.includes('--network') && run[run.indexOf('--network') + 1] === 'host', 'sem --network host');
  assert.ok(run.includes(`${NOME_CONTEINER}`) && run.includes('--name'), 'nome do contêiner ausente');
  assert.ok(run.includes(IMAGEM_DOCKERFILE), `imagem ${IMAGEM_DOCKERFILE} não usada na criação`);
  assert.ok(run.some((a) => a.startsWith('PATH=/usr/local/cargo/bin:')), 'PATH da imagem não definido na criação');
  assert.ok(!run.includes('HOME') && !run.includes('CARGO_HOME'), 'HOME/CARGO_HOME do host não podem ir ao contêiner');
  const exec = porComando(lista, 'exec');
  assert.equal(exec.length, 1);
  assert.ok(exec[0].includes(NOME_CONTEINER), 'exec sem o contêiner do job');
  assert.ok(exec[0].includes('PHATI_TEST_DATABASE_URL'), 'variável do passo não repassada ao exec');
  const fim = exec[0].slice(exec[0].indexOf('ci-rust-imagem'));
  assert.equal(fim[1], '/tmp/roteiro-teste.sh', 'roteiro fora da ordem');
  assert.equal(fim[2], String(process.getuid()), 'uid fora da ordem');
  assert.equal(fim[3], String(process.getgid()), 'gid fora da ordem');
  assert.equal(fim[4], pasta, 'o workspace precisa ser o primeiro caminho devolvido ao runner');
  const script = exec[0][exec[0].indexOf('-c') + 1];
  assert.match(script, /bash --noprofile --norc -eo pipefail "\$r"/, 'o roteiro roda com as opções do bash do runner');
  assert.match(script, /chown -R "\$u:\$g" "\$@" 2>\/dev\/null \|\| true; exit \$rc/, 'a posse dos arquivos não volta ao runner');
}));

test('persistência: o segundo passo do mesmo job reutiliza o contêiner (sem nova criação) e usa docker exec', () => comPasta((pasta) => {
  const env = ambiente(pasta);
  assert.equal(rodar(env).status, 0);
  assert.equal(rodar(env).status, 0);
  const lista = chamadas(pasta);
  assert.equal(porComando(lista, 'run').length, 1, 'segundo passo não pode criar outro contêiner');
  const execs = porComando(lista, 'exec');
  assert.equal(execs.length, 2, 'cada passo roda por docker exec');
  for (const exec of execs) assert.ok(exec.includes(NOME_CONTEINER), 'exec fora do contêiner do job');
}));

test('encerrar: remove o contêiner do job e um novo job volta a criar um contêiner', () => comPasta((pasta) => {
  const env = ambiente(pasta);
  assert.equal(rodar(env).status, 0);
  const encerrar = rodar(env, undefined, WRAPPER, [WRAPPER, '--encerrar']);
  assert.equal(encerrar.status, 0, encerrar.stderr);
  const rm = porComando(chamadas(pasta), 'rm');
  assert.equal(rm.length, 1, 'encerrar precisa remover o contêiner do job');
  assert.ok(rm[0].includes(NOME_CONTEINER), 'encerrar removeu outro contêiner');
  assert.equal(rodar(env).status, 0);
  assert.equal(porComando(chamadas(pasta), 'run').length, 2, 'depois de encerrado, o próximo passo cria de novo');
}));

test('encerrar sem contêiner criado sai com rc 0 e não chama rm', () => comPasta((pasta) => {
  const r = rodar(ambiente(pasta), undefined, WRAPPER, [WRAPPER, '--encerrar']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(porComando(chamadas(pasta), 'rm').length, 0);
}));

test('ferramentas do host (cargo-nextest, taiki-e) entram em /opt/ferramentas no contêiner do job', () => comPasta((pasta) => {
  const cargoHome = path.join(pasta, 'cargo-host');
  fs.mkdirSync(path.join(cargoHome, 'bin'), { recursive: true });
  assert.equal(rodar(ambiente(pasta, { CARGO_HOME: cargoHome })).status, 0);
  const run = porComando(chamadas(pasta), 'run')[0];
  assert.ok(run.includes(`${path.join(cargoHome, 'bin')}:/opt/ferramentas:ro`), 'bin do host não montado em /opt/ferramentas');
}));

test('cache do cargo do host (registry e git) entra no CARGO_HOME da imagem e volta à posse do runner', () => comPasta((pasta) => {
  const cargoHome = path.join(pasta, 'cargo-host');
  fs.mkdirSync(path.join(cargoHome, 'registry'), { recursive: true });
  fs.mkdirSync(path.join(cargoHome, 'git'), { recursive: true });
  assert.equal(rodar(ambiente(pasta, { CARGO_HOME: cargoHome })).status, 0);
  const lista = chamadas(pasta);
  const run = porComando(lista, 'run')[0];
  assert.ok(run.includes(`${cargoHome}/registry:/usr/local/cargo/registry`), 'registry do host não montado no CARGO_HOME da imagem');
  assert.ok(run.includes(`${cargoHome}/git:/usr/local/cargo/git`), 'git do host não montado no CARGO_HOME da imagem');
  const exec = porComando(lista, 'exec')[0];
  assert.ok(exec.includes('/usr/local/cargo/registry') && exec.includes('/usr/local/cargo/git'), 'caminhos do cache fora da devolução de posse');
}));

test('cache ainda não restaurado: o passo cria registry e git no host e monta mesmo assim (antes do rust-cache não quebra)', () => comPasta((pasta) => {
  const cargoHome = path.join(pasta, 'sem-cache');
  const r = rodar(ambiente(pasta, { CARGO_HOME: cargoHome }));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.statSync(path.join(cargoHome, 'registry')).isDirectory(), 'registry não criado no host');
  assert.ok(fs.statSync(path.join(cargoHome, 'git')).isDirectory(), 'git não criado no host');
  const run = porComando(chamadas(pasta), 'run')[0];
  assert.ok(run.includes(`${cargoHome}/registry:/usr/local/cargo/registry`), 'registry criado não foi montado');
  assert.ok(run.includes(`${cargoHome}/git:/usr/local/cargo/git`), 'git criado não foi montado');
}));

test('caminho infeliz: Dockerfile sem o estágio construcao reprova antes de chamar o docker', () => comPasta((pasta) => {
  fs.mkdirSync(path.join(pasta, 'scripts'));
  fs.mkdirSync(path.join(pasta, 'infra', 'rust'), { recursive: true });
  fs.copyFileSync(WRAPPER, path.join(pasta, 'scripts', 'ci-rust-imagem.sh'));
  fs.writeFileSync(path.join(pasta, 'infra', 'rust', 'Dockerfile'), 'FROM debian:trixie-slim AS final\n');
  const r = rodar(ambiente(pasta), undefined, path.join(pasta, 'scripts', 'ci-rust-imagem.sh'));
  assert.notEqual(r.status, 0, 'sem a imagem o passo precisa falhar');
  assert.match(r.stderr, /sem a imagem do estágio construcao/);
  assert.equal(chamadas(pasta).length, 0, 'o docker não podia ser chamado');
}));

test('caminho infeliz: sem roteiro o wrapper recusa; falha do roteiro volta como rc do passo', () => comPasta((pasta) => {
  const semRoteiro = rodar(ambiente(pasta), undefined, WRAPPER, [WRAPPER]);
  assert.notEqual(semRoteiro.status, 0, 'sem roteiro precisa falhar');
  assert.match(semRoteiro.stderr, /uso: ci-rust-imagem\.sh/);
  const falha = rodar(ambiente(pasta, { FAKE_DOCKER_RC: '7' }));
  assert.equal(falha.status, 7, 'o rc do roteiro precisa virar o rc do passo');
}));

// Job rust do ci.yml: o shell padrão é o wrapper; a referência da imagem não é copiada no workflow.
const JOB_RUST = (() => {
  const inicio = CI.indexOf('\n  rust:\n');
  const proximo = CI.slice(inicio + 1).search(/\n {2}[a-z-]+:\n/);
  return proximo === -1 ? CI.slice(inicio) : CI.slice(inicio, inicio + 1 + proximo);
})();
const PASSOS_RUST = JOB_RUST.split('\n      - ').slice(1);

test('ci: o job rust roda os passos pelo wrapper e o workflow não copia a referência da imagem', () => {
  assert.match(JOB_RUST, /\n {4}defaults:\n {6}run:\n {8}shell: bash scripts\/ci-rust-imagem\.sh \{0\}\n/, 'shell padrão do job rust fora do wrapper');
  assert.doesNotMatch(CI, /rust:1\.100/, 'ci.yml copia a imagem Rust; a fonte é o Dockerfile');
});

test('ci: o último passo do job rust encerra o contêiner, mesmo com falha (if: always)', () => {
  const ultimo = PASSOS_RUST[PASSOS_RUST.length - 1];
  assert.match(ultimo, /if: \$\{\{ always\(\) \}\}/, 'encerrar precisa rodar com falha');
  assert.match(ultimo, /shell: bash/, 'encerrar roda no host');
  assert.match(ultimo, /run: bash scripts\/ci-rust-imagem\.sh --encerrar/, 'passo de encerrar ausente');
});

test('ci: passos do job rust que tocam o host (sudo, psql, docker, pip, diff-cover) declaram shell: bash', () => {
  const doHost = PASSOS_RUST.filter((p) => /\b(sudo |psql |docker build|docker run|pip install|cobertura-rust\.sh|node )/.test(p));
  assert.ok(doHost.length >= 5, 'esperava ao menos 5 passos de host no job rust');
  for (const passo of doHost) {
    assert.match(passo, /\n {8}shell: bash\n/, `passo de host sem shell: bash:\n${passo.slice(0, 120)}`);
  }
});

test('ci: o piso de cobertura roda no host (diff-cover) com o LCOV já gerado, sem cargo', () => {
  const passo = PASSOS_RUST.find((p) => p.startsWith('name: Piso de cobertura')) || '';
  assert.ok(passo, 'passo do piso ausente');
  assert.match(passo, /PHATI_LCOV_RUST: lcov-rust\.info/, 'o piso precisa do LCOV pronto para não chamar cargo');
  assert.match(passo, /\n {8}shell: bash\n/, 'o piso precisa de shell: bash (diff-cover fica no host)');
});

test('ci: o passo de bibliotecas GDAL roda dentro do contêiner (sem sudo, sem shell de host)', () => {
  const passo = PASSOS_RUST.find((p) => p.startsWith('name: Dependências de desenvolvimento geoespaciais')) || '';
  assert.ok(passo, 'passo de bibliotecas geoespaciais ausente');
  assert.doesNotMatch(passo, /sudo|shell: bash/, 'o passo de GDAL precisa rodar no contêiner, como root');
  assert.match(passo, /apt-get install -y --no-install-recommends libgdal-dev libgeos-dev libproj-dev/);
});
