'use strict';
// Testes da limpeza do Docker da VM e do alerta de disco (infra/vm/). Os scripts rodam com um `docker` e um `df` de mentira
// (dublês que só anotam a chamada e devolvem o código pedido). O que se prova: a ordem e os argumentos dos prunes, a recusa
// de `volume prune` em qualquer automação, o limite de 80% e a entrada inválida. A instalação em /etc/docker e /usr/local/sbin
// não roda aqui (é ação do mantenedor, ver infra/vm/README.md).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { unix } = require('./ajuda-teste.js');

const RAIZ = path.join(__dirname, '..');
const VM = path.join(RAIZ, 'infra', 'vm');
const LIMPEZA = path.join(VM, 'phati-limpeza-docker.sh');
const ALERTA = path.join(VM, 'phati-alerta-disco.sh');

// Pasta temporária com um executável de mentira. `corpo` é o bash do dublê; o registro das chamadas vai para `log`.
function pasta(prefixo) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefixo));
}
function dublê(dir, nome, corpo) {
  const destino = path.join(dir, nome);
  fs.writeFileSync(destino, `#!/usr/bin/env bash\n${corpo}\n`, { mode: 0o755 });
  return unix(destino);
}
const linhas = (arquivo) => (fs.existsSync(arquivo) ? fs.readFileSync(arquivo, 'utf8').split('\n').filter(Boolean) : []);

// docker de mentira: anota cada chamada; sai com 1 quando a chamada contém $DOCKER_FALHA (se houver).
// `ps` devolve $DOCKER_PS (linhas "id|nome"); `inspect` devolve a data de $DOCKER_CRIADO ("id=data", separadas por espaço).
// `images` devolve $DOCKER_IMAGENS (uma ref por linha); `image inspect` devolve a data de $DOCKER_CRIADO_IMG ("ref=data").
function dockerDublê(dir) {
  const log = path.join(dir, 'docker.log');
  const bin = dublê(
    dir,
    'docker-duble',
    [
      'echo "$*" >> "$DOCKER_LOG"',
      'if [[ -n "${DOCKER_FALHA:-}" && "$*" == *"$DOCKER_FALHA"* ]]; then exit 1; fi',
      'if [[ "$1" == ps ]]; then printf "%s" "${DOCKER_PS:-}"; exit 0; fi',
      'if [[ "$1" == images ]]; then printf "%s\\n" "${DOCKER_IMAGENS:-}"; exit 0; fi',
      'if [[ "$1 $2" == "image inspect" ]]; then for kv in ${DOCKER_CRIADO_IMG:-}; do [[ "${kv%%=*}" == "${@: -1}" ]] && printf "%s" "${kv#*=}"; done; exit 0; fi',
      'if [[ "$1" == inspect ]]; then for kv in ${DOCKER_CRIADO:-}; do [[ "${kv%%=*}" == "$4" ]] && printf "%s" "${kv#*=}"; done; exit 0; fi',
      'exit 0',
    ].join('\n'),
  );
  return { bin, log };
}

function rodarLimpeza(env) {
  return spawnSync('bash', [unix(LIMPEZA)], { encoding: 'utf8', env: { ...process.env, ...env } });
}

// Varre os artefatos que rodam sem humano (workflows, scripts e unidades de infra/vm) e devolve as linhas que apagam volume
// em massa. `volume rm` e `compose down -v` de nome exato (trocar-banco.sh, ci.yml) não entram: são ações pontuais, não limpeza.
// Aceita `docker` direto e por variável (`"$docker"`, `${docker}`, `"$DOCKER"`), sem diferenciar maiúscula. Os prunes seguros
// (container, image, builder) não casam: o nome do subcomando é que decide.
const PROIBIDO = /(?:docker|\$\{?docker\}?)"?\s+(volume\s+prune|system\s+prune[^\n]*--volumes)/i;
function achados(texto) {
  return texto.split('\n').filter((linha) => PROIBIDO.test(linha));
}
// Mesma varredura sobre uma lista de arquivos (usada pela prova de regressão com cópias mutadas em tmp).
function achadosNos(arquivos) {
  return arquivos.flatMap((arquivo) => achados(fs.readFileSync(arquivo, 'utf8')).map((l) => `${arquivo}: ${l}`));
}
// Desce em subpastas (exceto node_modules) e devolve os arquivos que `aceita` aceita. Sem `readdirSync` raso: um script
// aninhado em scripts/ também é varrido.
function listar(dir, aceita) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entrada) => {
    const caminho = path.join(dir, entrada.name);
    if (entrada.isDirectory()) return entrada.name === 'node_modules' ? [] : listar(caminho, aceita);
    return entrada.isFile() && aceita(entrada.name) ? [caminho] : [];
  });
}
// Artefatos que rodam sem humano, sob a raiz dada (o repositório, por padrão; tmp na prova de regressão).
function artefatos(raiz = RAIZ) {
  const dirs = [
    [path.join(raiz, '.github', 'workflows'), (n) => n.endsWith('.yml')],
    [path.join(raiz, 'scripts'), (n) => n.endsWith('.sh') || n.endsWith('.js') && !n.endsWith('.test.js')],
    [path.join(raiz, 'infra', 'vm'), (n) => /\.(sh|service|timer)$/.test(n)],
  ];
  return dirs.flatMap(([dir, aceita]) => listar(dir, aceita));
}

test('prova da regra: a varredura pega `volume prune` e `system prune --volumes`, e não pega o prune seguro', () => {
  assert.equal(achados('docker volume prune -f').length, 1);
  assert.equal(achados('docker system prune -af --volumes').length, 1);
  assert.equal(achados('docker image prune -f --filter until=168h').length, 0);
  assert.equal(achados('docker container prune -f').length, 0);
});

test('prova da regra (variável): `docker` por $docker, ${docker}, "$DOCKER" e "${DOCKER}" também é varrido', () => {
  assert.equal(achados('"$docker" volume prune -f').length, 1);
  assert.equal(achados('${docker} volume prune -f').length, 1);
  assert.equal(achados('"$DOCKER" system prune -af --volumes').length, 1);
  assert.equal(achados('"${DOCKER}" system prune -af --volumes').length, 1);
  assert.equal(achados('"$docker" container prune -f --filter until=168h').length, 0);
  assert.equal(achados('${docker} image prune -f --filter until=168h').length, 0);
  assert.equal(achados('"$DOCKER" builder prune -f --filter until=168h').length, 0);
});

test('regressão (descoberta recursiva): script aninhado com `docker volume prune -f` é achado pela descoberta e pela varredura', () => {
  const raiz = pasta('descoberta-');
  try {
    for (const d of ['.github/workflows', 'scripts/sub', 'infra/vm']) fs.mkdirSync(path.join(raiz, d), { recursive: true });
    const aninhado = path.join(raiz, 'scripts', 'sub', 'limpa.sh');
    fs.writeFileSync(aninhado, 'docker volume prune -f\n');
    fs.writeFileSync(path.join(raiz, 'scripts', 'sub', 'ok.test.js'), 'docker volume prune -f\n');
    const achadoPelaDescoberta = artefatos(raiz);
    assert.ok(achadoPelaDescoberta.includes(aninhado), 'a descoberta tem que descer até scripts/sub');
    assert.ok(!achadoPelaDescoberta.some((a) => a.endsWith('ok.test.js')), '*.test.js continua fora');
    const pegos = achadosNos(achadoPelaDescoberta);
    assert.equal(pegos.length, 1);
    assert.match(pegos[0], /limpa\.sh: docker volume prune -f/);
  } finally {
    fs.rmSync(raiz, { recursive: true, force: true });
  }
});

// Timeout de início do serviço: parse de `TimeoutStartSec` na seção [Service] (s, min ou h), em segundos; null se ausente.
function timeoutInicioSegundos(texto) {
  const secao = texto.split('[Service]')[1] ?? '';
  const m = secao.match(/^TimeoutStartSec=(\d+)(s|min|h)?$/m);
  if (!m) return null;
  return Number(m[1]) * { s: 1, min: 60, h: 3600 }[m[2] ?? 's'];
}

test('unidade da limpeza: TimeoutStartSec passa da espera da trava (3600 s) mais a limpeza', () => {
  const servico = fs.readFileSync(path.join(VM, 'phati-limpeza-docker.service'), 'utf8');
  const s = timeoutInicioSegundos(servico);
  assert.notEqual(s, null, 'sem TimeoutStartSec na seção [Service]');
  assert.ok(s > 3600, `TimeoutStartSec de ${s} s não passa de 3600 s`);
});

test('regressão (timeout): TimeoutStartSec ausente, igual a 3600 s ou em minutos abaixo disso é recusado', () => {
  const base = fs.readFileSync(path.join(VM, 'phati-limpeza-docker.service'), 'utf8');
  const semLinha = base.replace(/^TimeoutStartSec=.*\n/m, '');
  assert.equal(timeoutInicioSegundos(semLinha), null);
  assert.equal(timeoutInicioSegundos(base.replace('TimeoutStartSec=2h', 'TimeoutStartSec=3600')), 3600);
  assert.equal(timeoutInicioSegundos(base.replace('TimeoutStartSec=2h', 'TimeoutStartSec=30min')), 1800);
});

test('nenhum workflow, script ou unidade de infra/vm apaga volume (volume prune, system prune --volumes)', () => {
  const todos = artefatos().flatMap((arquivo) => achados(fs.readFileSync(arquivo, 'utf8')).map((l) => `${arquivo}: ${l}`));
  assert.deepEqual(todos, []);
  assert.ok(artefatos().length > 5, 'a varredura tem que achar os artefatos');
});

test('regressão (varredura): cópia de phati-limpeza-docker.sh com `docker volume prune -f` anexado é rejeitada; a real passa', () => {
  const dir = pasta('mutacao-volume-');
  try {
    const copia = path.join(dir, 'phati-limpeza-docker.sh');
    fs.writeFileSync(copia, `${fs.readFileSync(LIMPEZA, 'utf8')}\ndocker volume prune -f\n`);
    const pegos = achadosNos([copia]);
    assert.equal(pegos.length, 1, 'a varredura tem que pegar o volume prune da cópia');
    assert.match(pegos[0], /docker volume prune -f/);
    assert.deepEqual(achadosNos([LIMPEZA]), [], 'o script real não tem volume prune');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regressão (limite): cópia de phati-alerta-disco.sh com `>=` trocado por `>` é pega no limite exato de 80%', () => {
  const dir = pasta('mutacao-limite-');
  try {
    const original = fs.readFileSync(ALERTA, 'utf8');
    const mutado = original.replace('if (( uso >= limite ))', 'if (( uso > limite ))');
    assert.notEqual(mutado, original, 'a mutação tem que alterar a cópia');
    const copia = path.join(dir, 'phati-alerta-disco.sh');
    fs.writeFileSync(copia, mutado);
    const df = dfDublê(dir, '80%');
    assert.equal(rodarAlerta({ DF: df }).status, 1, 'o script real alerta em 80% exatos');
    assert.equal(spawnSync('bash', [unix(copia)], { encoding: 'utf8', env: { ...process.env, DF: df } }).status, 0, 'a cópia mutada deixa passar 80%: o teste do limite exato a rejeita');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const PS_PARADOS = 'ps -a --filter status=exited --filter status=created --filter status=dead --format {{.ID}}|{{.Names}}';

test('limpeza: roda ps, image e builder prune com until=168h, sem volume, e termina com system df', () => {
  const dir = pasta('limpeza-feliz-');
  try {
    const d = dockerDublê(dir);
    const r = rodarLimpeza({ DOCKER: d.bin, DOCKER_LOG: d.log });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(linhas(d.log), [
      PS_PARADOS,
      'image prune -f --filter until=168h',
      'images --format {{.Repository}}:{{.Tag}}',
      'builder prune -f --filter until=168h',
      'system df',
    ]);
    assert.ok(!linhas(d.log).some((l) => /volume/.test(l)), 'nenhum volume tocado');
    assert.ok(!linhas(d.log).some((l) => l.startsWith('container prune')), 'container prune não roda: apagaria o valheim');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza: falha de um prune para o script no ato (sem os prunes seguintes)', () => {
  const dir = pasta('limpeza-falha-');
  try {
    const d = dockerDublê(dir);
    const r = rodarLimpeza({ DOCKER: d.bin, DOCKER_LOG: d.log, DOCKER_FALHA: 'image prune' });
    assert.notEqual(r.status, 0);
    assert.deepEqual(linhas(d.log), [PS_PARADOS, 'image prune -f --filter until=168h']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Contêiner parado de fora do phati (valheim) é intocável, mesmo velho; o do phati velho sai; o recente fica.
test('limpeza docker: contêiner parado velho do phati sai com rm; o valheim parado e velho fica (ordem do mantenedor)', () => {
  const dir = pasta('limpeza-phati-');
  try {
    const d = dockerDublê(dir);
    const velho = new Date(Date.now() - 200 * 3600e3).toISOString();
    const r = rodarLimpeza({
      DOCKER: d.bin,
      DOCKER_LOG: d.log,
      DOCKER_PS: 'abc|phati-pg18-local\ndef|valheim-server-arm64\nghi|phati-teste-recente\n',
      DOCKER_CRIADO: `abc=${velho} def=${velho} ghi=${new Date(Date.now() - 2 * 3600e3).toISOString()}`,
    });
    assert.equal(r.status, 0, r.stderr);
    const chamadas = linhas(d.log);
    assert.ok(chamadas.includes('rm abc'), 'phati velho sai');
    assert.ok(!chamadas.some((c) => c.includes('def')), 'valheim nem inspecionado nem removido');
    assert.ok(!chamadas.includes('rm ghi'), 'phati recente fica');
    assert.match(r.stdout, /fora-do-phati=valheim-server-arm64 \(mantido\)/);
    assert.match(r.stdout, /removido-contêiner=phati-pg18-local/);
    assert.ok(!chamadas.some((c) => c.startsWith('container prune')), 'container prune não roda');
    assert.ok(!chamadas.some((c) => /^rm\b.*\s-f\b/.test(c)), 'sem rm -f');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza docker: rm recusado pelo Docker (contêiner em uso) é anotado, sai 1, não some em silêncio', () => {
  const dir = pasta('limpeza-rm-recusa-');
  try {
    const d = dockerDublê(dir);
    const velho = new Date(Date.now() - 200 * 3600e3).toISOString();
    const r = rodarLimpeza({ DOCKER: d.bin, DOCKER_LOG: d.log, DOCKER_PS: 'abc|phati-x\n', DOCKER_CRIADO: `abc=${velho}`, DOCKER_FALHA: 'rm abc' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /mantido-recusado-pelo-docker=phati-x/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza docker: docker ps que falha para antes de remover qualquer contêiner (fail-closed)', () => {
  const dir = pasta('limpeza-ps-falha-');
  try {
    const d = dockerDublê(dir);
    const velho = new Date(Date.now() - 200 * 3600e3).toISOString();
    const r = rodarLimpeza({ DOCKER: d.bin, DOCKER_LOG: d.log, DOCKER_PS: `abc|phati-x\n`, DOCKER_CRIADO: `abc=${velho}`, DOCKER_FALHA: 'ps -a' });
    assert.notEqual(r.status, 0);
    assert.deepEqual(linhas(d.log), [PS_PARADOS], 'nada além do ps');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza docker: data de criação ilegível de contêiner do phati mantém o contêiner, avisa e sai 1', () => {
  const dir = pasta('limpeza-data-ruim-');
  try {
    const d = dockerDublê(dir);
    const r = rodarLimpeza({ DOCKER: d.bin, DOCKER_LOG: d.log, DOCKER_PS: 'abc|phati-x\n', DOCKER_CRIADO: 'abc=nao-e-data' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /data de criação ilegível em phati-x/);
    assert.ok(!linhas(d.log).some((c) => c.startsWith('rm ')), 'sem rm');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza: docker ausente falha (entrada inválida, nada roda)', () => {
  const dir = pasta('limpeza-ausente-');
  try {
    const r = rodarLimpeza({ DOCKER: path.join(dir, 'docker-que-nao-existe') });
    assert.notEqual(r.status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const VELHO = () => new Date(Date.now() - 200 * 3600e3).toISOString();

test('imagem de teste: velha sai com rmi sem -f; a recente e a fora do padrão ficam, sem inspect nelas; sai 0', () => {
  const dir = pasta('imagem-feliz-');
  try {
    const d = dockerDublê(dir);
    const r = rodarLimpeza({
      DOCKER: d.bin,
      DOCKER_LOG: d.log,
      DOCKER_IMAGENS: 'phati-t1-teste-velha:x\nphati-t2-teste-nova:y\nvalheim-server:latest\n',
      DOCKER_CRIADO_IMG: `phati-t1-teste-velha:x=${VELHO()} phati-t2-teste-nova:y=${new Date(Date.now() - 2 * 3600e3).toISOString()}`,
    });
    assert.equal(r.status, 0, r.stderr);
    const chamadas = linhas(d.log);
    assert.ok(chamadas.includes('rmi phati-t1-teste-velha:x'), 'imagem de teste velha sai');
    assert.ok(!chamadas.includes('rmi phati-t2-teste-nova:y'), 'imagem de teste recente fica');
    assert.ok(!chamadas.some((c) => c.includes('valheim')), 'imagem fora do padrão nem inspecionada nem removida');
    assert.ok(!chamadas.some((c) => /^rmi\b.*\s-f\b/.test(c)), 'sem rmi -f');
    assert.match(r.stdout, /removida-teste=phati-t1-teste-velha:x/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regressão (subshell): data ilegível de uma imagem de teste mantém a imagem, remove a outra válida e sai 1', () => {
  const dir = pasta('imagem-data-ruim-');
  try {
    const d = dockerDublê(dir);
    const r = rodarLimpeza({
      DOCKER: d.bin,
      DOCKER_LOG: d.log,
      DOCKER_IMAGENS: 'phati-t1-teste-ruim:x\nphati-t2-teste-boa:y\n',
      DOCKER_CRIADO_IMG: `phati-t1-teste-ruim:x=nao-e-data phati-t2-teste-boa:y=${VELHO()}`,
    });
    assert.equal(r.status, 1, 'a falha de data tem que chegar ao rc do script');
    assert.match(r.stderr, /data de criação ilegível em phati-t1-teste-ruim:x; mantida/);
    const chamadas = linhas(d.log);
    assert.ok(!chamadas.includes('rmi phati-t1-teste-ruim:x'), 'imagem de data ruim fica');
    assert.ok(chamadas.includes('rmi phati-t2-teste-boa:y'), 'a outra imagem válida sai mesmo assim');
    assert.ok(chamadas.includes('builder prune -f --filter until=168h'), 'a limpeza segue até o fim');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza docker: image inspect que falha mantém a imagem, nada é removido e sai 1', () => {
  const dir = pasta('imagem-inspect-falha-');
  try {
    const d = dockerDublê(dir);
    const r = rodarLimpeza({
      DOCKER: d.bin,
      DOCKER_LOG: d.log,
      DOCKER_IMAGENS: 'phati-t1-teste-a:x\n',
      DOCKER_CRIADO_IMG: `phati-t1-teste-a:x=${VELHO()}`,
      DOCKER_FALHA: 'image inspect',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /image inspect falhou em phati-t1-teste-a:x; mantida/);
    assert.ok(!linhas(d.log).some((c) => c.startsWith('rmi ')), 'sem rmi');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza docker: docker images que falha para antes de qualquer rmi (fail-closed) e sai 1', () => {
  const dir = pasta('imagem-lista-falha-');
  try {
    const d = dockerDublê(dir);
    const r = rodarLimpeza({
      DOCKER: d.bin,
      DOCKER_LOG: d.log,
      DOCKER_IMAGENS: 'phati-t1-teste-a:x\n',
      DOCKER_CRIADO_IMG: `phati-t1-teste-a:x=${VELHO()}`,
      DOCKER_FALHA: 'images',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ERRO: docker images falhou; nenhuma imagem de teste removida/);
    assert.ok(!linhas(d.log).some((c) => c.startsWith('rmi ') || c.startsWith('builder prune')), 'sem rmi e sem builder prune');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function rodarAlerta(env) {
  return spawnSync('bash', [unix(ALERTA)], { encoding: 'utf8', env: { ...process.env, ...env } });
}
// df de mentira: imprime o cabeçalho e uma linha com o percentual dado.
function dfDublê(dir, percentual) {
  return dublê(dir, `df-${percentual.replace(/%/g, 'pct')}`,`printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/sda1 100 50 50 %s /\\n' '${percentual}'`);
}

test('alerta: abaixo de 80% sai 0 e informa o uso', () => {
  const dir = pasta('alerta-ok-');
  try {
    const r = rodarAlerta({ DF: dfDublê(dir, '26%') });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /disco \/ em 26% \(limite 80%\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('alerta: em 80% ou mais sai 1 com ALERTA (limite inclusivo)', () => {
  const dir = pasta('alerta-cheio-');
  try {
    assert.equal(rodarAlerta({ DF: dfDublê(dir, '80%') }).status, 1);
    const r = rodarAlerta({ DF: dfDublê(dir, '91%') });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /ALERTA: disco \/ em 91%/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('alerta: limite fora de 1 a 100 é entrada inválida (sai 2)', () => {
  const dir = pasta('alerta-limite-');
  try {
    for (const limite of ['0', '101', 'abc', '']) {
      const r = rodarAlerta({ DF: dfDublê(dir, '10%'), PHATI_DISCO_LIMITE: limite });
      assert.equal(r.status, limite === '' ? 0 : 2, `limite '${limite}' devia ${limite === '' ? 'cair no padrão' : 'recusar'}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('alerta: df sem percentual é medição indeterminada (sai 2, não afirma uso)', () => {
  const dir = pasta('alerta-df-');
  try {
    const df = dublê(dir, 'df-vazio', "echo 'saída sem linha de dados'");
    const r = rodarAlerta({ DF: df });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /df não deu percentual/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regressão (nome do dublê): percentual com mais de um % não deixa % no nome do arquivo', () => {
  const dir = pasta('df-nome-');
  try {
    const df = dfDublê(dir, '1%2%');
    assert.ok(!path.basename(df).includes('%'), `nome com %: ${path.basename(df)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regressão (octal): limite com zero à esquerda vale decimal (010 é 10, 080 é 80)', () => {
  const dir = pasta('alerta-octal-');
  try {
    // 9% com limite 010 (10) não alerta; lido como octal (8) alertaria.
    const baixo = rodarAlerta({ DF: dfDublê(dir, '9%'), PHATI_DISCO_LIMITE: '010' });
    assert.equal(baixo.status, 0, baixo.stderr);
    assert.match(baixo.stdout, /\(limite 10%\)/);
    // 79% com limite 080 (80) não alerta; a leitura octal de 080 nem é válida.
    const quase = rodarAlerta({ DF: dfDublê(dir, '79%'), PHATI_DISCO_LIMITE: '080' });
    assert.equal(quase.status, 0, quase.stderr);
    assert.equal(rodarAlerta({ DF: dfDublê(dir, '80%'), PHATI_DISCO_LIMITE: '080' }).status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('uso com zero à esquerda (08%) é medido como 8, não como octal inválido', () => {
  const dir = pasta('alerta-uso-zero-');
  try {
    const r = rodarAlerta({ DF: dfDublê(dir, '08%') });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /disco \/ em 8% /);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('alerta: df que falha (rc 3) sai 2 com diagnóstico, sem ALERTA nem saída 1', () => {
  const dir = pasta('alerta-dffalha-');
  try {
    const df = dublê(dir, 'df-quebrado', 'echo "df quebrou" >&2\nexit 3');
    const r = rodarAlerta({ DF: df });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /ERRO: df falhou para \//);
    assert.doesNotMatch(r.stderr, /ALERTA/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('daemon.json: log com rotação (10m x 3) e GC do BuildKit com teto de 20GB', () => {
  const daemon = JSON.parse(fs.readFileSync(path.join(VM, 'daemon.json'), 'utf8'));
  assert.equal(daemon['log-driver'], 'json-file');
  assert.deepEqual(daemon['log-opts'], { 'max-size': '10m', 'max-file': '3' });
  assert.equal(daemon.builder.gc.enabled, true);
  assert.equal(daemon.builder.gc.defaultKeepStorage, '20GB');
});

test('unidades: o serviço roda a limpeza sob a trava da implantação, e o timer chama o serviço de mesmo nome', () => {
  const servico = fs.readFileSync(path.join(VM, 'phati-limpeza-docker.service'), 'utf8');
  assert.match(servico, /ExecStart=\/usr\/bin\/flock -w 3600 -E 75 \/opt\/phati\/\.trava \/usr\/local\/sbin\/phati-limpeza-docker/);
  assert.ok(fs.existsSync(path.join(VM, 'phati-limpeza-docker.timer')));
  assert.ok(fs.existsSync(path.join(VM, 'phati-alerta-disco.timer')));
  assert.match(fs.readFileSync(path.join(VM, 'phati-alerta-disco.service'), 'utf8'), /ExecStart=\/usr\/local\/sbin\/phati-alerta-disco$/m);
});

// Agendamento de um timer: OnCalendar exato, Persistent=true (roda o que perdeu a hora) e instalado em timers.target.
function agendado(texto, calendario) {
  const linhas = texto.split('\n');
  return linhas.includes(`OnCalendar=${calendario}`) && linhas.includes('Persistent=true') && linhas.includes('WantedBy=timers.target');
}
const lerUnidade = (nome) => fs.readFileSync(path.join(VM, nome), 'utf8');

test('timer do alerta de disco roda de hora em hora, persistente, e entra em timers.target', () => {
  assert.ok(agendado(lerUnidade('phati-alerta-disco.timer'), 'hourly'));
});

test('timer da limpeza do Docker roda às 04:30 todo dia, persistente, e entra em timers.target', () => {
  assert.ok(agendado(lerUnidade('phati-limpeza-docker.timer'), '*-*-* 04:30:00'));
});

test('regressão (agendamento): timer sem OnCalendar, sem Persistent ou fora de timers.target é recusado', () => {
  const alerta = lerUnidade('phati-alerta-disco.timer');
  assert.equal(agendado(alerta.replace(/^OnCalendar=.*\n/m, ''), 'hourly'), false, 'sem OnCalendar');
  assert.equal(agendado(alerta.replace('Persistent=true', 'Persistent=false'), 'hourly'), false, 'sem Persistent');
  assert.equal(agendado(alerta.replace('WantedBy=timers.target', ''), 'hourly'), false, 'sem WantedBy');
  assert.equal(agendado(alerta, '*-*-* 04:30:00'), false, 'calendário trocado');
});

// Unidade do target: ExecStart com o script e o target (%h), teto de 30 min (a varredura de um target grande leva dezenas de
// segundos) e agendamento diário às 05:15 com Persistent=true.
const SERVICO_TARGET_EXEC = 'ExecStart=%h/phati-dev/infra/vm/phati-limpeza-target.sh %h/phati-dev/target';
function servicoTargetOk(texto) {
  const linhas = texto.split('\n');
  return linhas.includes(SERVICO_TARGET_EXEC) && linhas.includes('TimeoutStartSec=30min');
}

test('unidade do target: ExecStart chama o script com o target do usuário e TimeoutStartSec é 30 min', () => {
  assert.ok(servicoTargetOk(lerUnidade('phati-limpeza-target.service')));
});

test('regressão (unidade do target): ExecStart ausente, alvo trocado ou TimeoutStartSec removido/alterado é recusado', () => {
  const servico = lerUnidade('phati-limpeza-target.service');
  assert.equal(servicoTargetOk(servico.replace(/^ExecStart=.*\n/m, '')), false, 'sem ExecStart');
  assert.equal(servicoTargetOk(servico.replace('phati-limpeza-target.sh', 'phati-limpeza-docker.sh')), false, 'script trocado');
  assert.equal(servicoTargetOk(servico.replace(/ %h\/phati-dev\/target$/m, ' /tmp/target')), false, 'target trocado');
  assert.equal(servicoTargetOk(servico.replace('TimeoutStartSec=30min', '')), false, 'sem TimeoutStartSec');
  assert.equal(servicoTargetOk(servico.replace('TimeoutStartSec=30min', 'TimeoutStartSec=30s')), false, 'teto curto');
});

test('timer do target roda às 05:15 todo dia, persistente, e entra em timers.target', () => {
  assert.ok(agendado(lerUnidade('phati-limpeza-target.timer'), '*-*-* 05:15:00'));
});

test('regressão (agendamento do target): horário trocado, sem Persistent ou fora de timers.target é recusado', () => {
  const timer = lerUnidade('phati-limpeza-target.timer');
  assert.equal(agendado(timer.replace('05:15:00', '04:30:00'), '*-*-* 05:15:00'), false, 'horário trocado');
  assert.equal(agendado(timer.replace('Persistent=true', 'Persistent=false'), '*-*-* 05:15:00'), false, 'sem Persistent');
  assert.equal(agendado(timer.replace('WantedBy=timers.target', ''), '*-*-* 05:15:00'), false, 'sem WantedBy');
});

// Limpeza do target/ do Cargo (infra/vm/phati-limpeza-target.sh). O script roda de verdade sobre um target falso em tmpdir;
// a idade vem de utimes (atime e mtime), não de espera. Nenhum cargo ou rustc pode estar rodando (o script sai sem fazer nada).
const TARGET_SH = path.join(VM, 'phati-limpeza-target.sh');
const HASH = '76bd928acfbe767d';

function rodarTarget(args) {
  return spawnSync('bash', [unix(TARGET_SH), ...args], { encoding: 'utf8' });
}
// Cria um target com CACHEDIR.TAG (o que o script exige) e uma unidade de build com fingerprint e saída.
function alvoFalso(dir) {
  const alvo = path.join(dir, 'target');
  fs.mkdirSync(alvo);
  fs.writeFileSync(path.join(alvo, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
  return alvo;
}
function unidade(alvo, pacote, hash = HASH, perfil = 'debug') {
  const u = path.join(alvo, perfil, 'build', pacote, hash);
  fs.mkdirSync(path.join(u, 'fingerprint'), { recursive: true });
  fs.mkdirSync(path.join(u, 'out'), { recursive: true });
  fs.writeFileSync(path.join(u, 'fingerprint', 'lib-x'), 'x'.repeat(1000));
  fs.writeFileSync(path.join(u, 'out', 'libx.rlib'), 'y'.repeat(2000));
  return u;
}
function sessao(alvo, crate, nome = 's-abc123-xyz') {
  const s = path.join(alvo, 'debug', 'incremental', crate, nome);
  fs.mkdirSync(s, { recursive: true });
  fs.writeFileSync(path.join(s, 'dep-graph.bin'), 'z'.repeat(500));
  return s;
}
// Põe atime e mtime de todas as entradas (arquivos, pastas e links) em `dias` atrás; `atimeDias` difere quando é o caso de leitura recente.
function envelhece(raiz, dias, atimeDias = dias) {
  const agora = Date.now() / 1000;
  const m = agora - dias * 86400;
  const a = agora - atimeDias * 86400;
  const visita = (p) => {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) for (const n of fs.readdirSync(p)) visita(path.join(p, n));
    if (st.isSymbolicLink()) fs.lutimesSync(p, a, m);
    else fs.utimesSync(p, a, m);
  };
  visita(raiz);
}
const existe = (p) => fs.existsSync(p);

test('limpeza do target: apaga unidade sem uso há mais de 4 dias e mantém a recente', () => {
  const dir = pasta('target-feliz-');
  try {
    const alvo = alvoFalso(dir);
    const velha = unidade(alvo, 'velha');
    const recente = unidade(alvo, 'recente', '0123456789abcdef');
    envelhece(velha, 5);
    envelhece(recente, 1);
    const r = rodarTarget([alvo]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existe(velha), 'a unidade de 5 dias tinha que sair');
    assert.ok(existe(recente), 'a unidade de 1 dia tinha que ficar');
    assert.match(r.stdout, /apagado .*velha/);
    assert.match(r.stdout, /resumo: prazo=4d itens=1 falhas=0 liberado=\d+ bytes/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza do target: unidade antiga por mtime mas lida há pouco (atime recente) fica', () => {
  const dir = pasta('target-lida-');
  try {
    const alvo = alvoFalso(dir);
    const lida = unidade(alvo, 'lida');
    envelhece(lida, 10, 1);
    const r = rodarTarget([alvo]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existe(lida), 'uso é o maior entre atime e mtime: atime de 1 dia mantém');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza do target: sessão incremental velha sai e a recente fica', () => {
  const dir = pasta('target-incr-');
  try {
    const alvo = alvoFalso(dir);
    const velha = sessao(alvo, 'banco-abc', 's-velha-xyz');
    const nova = sessao(alvo, 'banco-abc', 's-nova-xyz');
    envelhece(velha, 6);
    envelhece(nova, 2);
    const r = rodarTarget([alvo]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existe(velha));
    assert.ok(existe(nova));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza do target: pasta que não tem fingerprint/ não é unidade e fica intocada', () => {
  const dir = pasta('target-semfp-');
  try {
    const alvo = alvoFalso(dir);
    const solta = path.join(alvo, 'debug', 'build', 'solta', HASH);
    fs.mkdirSync(path.join(solta, 'out'), { recursive: true });
    fs.writeFileSync(path.join(solta, 'out', 'a'), 'a');
    envelhece(solta, 9);
    const r = rodarTarget([alvo]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existe(solta), 'sem fingerprint/ não é unidade do cargo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza do target: --dry-run relata e não apaga nada', () => {
  const dir = pasta('target-dry-');
  try {
    const alvo = alvoFalso(dir);
    const velha = unidade(alvo, 'velha');
    envelhece(velha, 5);
    const r = rodarTarget(['--dry-run', alvo]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[dry-run\] apagaria .*velha/);
    assert.match(r.stdout, /estimado \(dry-run\)=\d+ bytes/);
    assert.ok(existe(velha), 'dry-run não pode apagar');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza do target: symlink dentro da unidade velha não leva o alvo para fora', () => {
  const dir = pasta('target-link-');
  const fora = pasta('target-fora-');
  try {
    const alvo = alvoFalso(dir);
    fs.writeFileSync(path.join(fora, 'guardado.txt'), 'não é do target');
    const velha = unidade(alvo, 'comlink');
    fs.symlinkSync(fora, path.join(velha, 'out', 'para-fora'));
    envelhece(velha, 5);
    const r = rodarTarget([alvo]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existe(velha), 'a unidade sai');
    assert.equal(fs.readFileSync(path.join(fora, 'guardado.txt'), 'utf8'), 'não é do target', 'o alvo do link tem que ficar intacto');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fora, { recursive: true, force: true });
  }
});

test('recusa: argumento vazio, diretório inexistente, sem CACHEDIR.TAG, symlink e arquivo sai 2 sem apagar', () => {
  const dir = pasta('target-recusa-');
  try {
    const alvo = alvoFalso(dir);
    const velha = unidade(alvo, 'velha');
    envelhece(velha, 5);
    assert.equal(rodarTarget([]).status, 2);
    assert.equal(rodarTarget([path.join(dir, 'nao-existe')]).status, 2);
    const semTag = path.join(dir, 'sem-tag');
    fs.mkdirSync(semTag);
    assert.match(rodarTarget([semTag]).stderr, /sem CACHEDIR\.TAG/);
    const link = path.join(dir, 'link-para-target');
    fs.symlinkSync(alvo, link);
    assert.match(rodarTarget([link]).stderr, /é symlink/);
    const arquivo = path.join(dir, 'arquivo');
    fs.writeFileSync(arquivo, 'x');
    assert.equal(rodarTarget([arquivo]).status, 2);
    assert.ok(existe(velha), 'nenhuma recusa pode apagar');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('falha: unidade que não pode ser apagada (pasta-pai sem escrita) é relatada, sai 1 e não é escondida', () => {
  const dir = pasta('target-erro-');
  const pai = () => path.join(dir, 'target', 'debug', 'build', 'travada');
  try {
    const alvo = alvoFalso(dir);
    const velha = unidade(alvo, 'travada');
    envelhece(velha, 5);
    fs.chmodSync(pai(), 0o555);
    const r = rodarTarget([alvo]);
    assert.equal(r.status, 1, 'erro ao apagar tem que sair 1');
    assert.match(r.stderr, /ERRO ao apagar .*travada/);
    assert.match(r.stdout, /resumo: .* falhas=1 /);
  } finally {
    fs.chmodSync(pai(), 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Regressão (descoberta): subpasta sem leitura faz o find falhar; a lista seria incompleta. Sai 1, sem resumo de sucesso e sem
// apagar a unidade velha que estava legível. Exige usuário sem root (root lê pasta 000); a CI roda sem root.
test('regressão (descoberta): subpasta sem permissão de leitura faz a limpeza sair 1 sem apagar nada e sem resumo de sucesso', () => {
  const dir = pasta('target-descoberta-');
  const bloqueada = () => path.join(dir, 'target', 'debug', 'build', 'bloqueada');
  try {
    const alvo = alvoFalso(dir);
    const velha = unidade(alvo, 'velha');
    envelhece(velha, 5);
    unidade(alvo, 'bloqueada');
    fs.chmodSync(bloqueada(), 0o000);
    const r = rodarTarget([alvo]);
    assert.equal(r.status, 1, 'descoberta incompleta tem que sair 1');
    assert.match(r.stderr, /ERRO ao descobrir unidades de build/);
    assert.doesNotMatch(r.stdout, /resumo:/, 'sem resumo de sucesso');
    assert.ok(existe(velha), 'nada apagado quando a descoberta falha');
  } finally {
    fs.chmodSync(bloqueada(), 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cargo ativo: o script sai sem apagar nada (processo real chamado cargo: script que espera stdin)', async () => {
  const dir = pasta('target-ativo-');
  const falso = path.join(dir, 'cargo');
  // Script de shell com nome cargo: o processo fica com esse nome (pgrep -x cargo) e só sai quando o stdin fecha.
  fs.writeFileSync(falso, '#!/bin/sh\nread x\n', { mode: 0o755 });
  const { spawn } = require('node:child_process');
  const processo = spawn(falso, [], { stdio: 'pipe' });
  try {
    await new Promise((ok) => setTimeout(ok, 200));
    const alvo = alvoFalso(dir);
    const velha = unidade(alvo, 'velha');
    envelhece(velha, 5);
    const r = rodarTarget([alvo]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /cargo ou rustc ativo: nada feito/);
    assert.ok(existe(velha), 'com cargo rodando nada pode sair');
  } finally {
    // Espera o processo sair de fato: sem isso o pgrep de um teste seguinte ainda acha o "cargo" zumbi (corrida medida).
    if (processo.exitCode === null && processo.signalCode === null) {
      const saiu = new Promise((ok) => processo.once('exit', ok));
      processo.kill();
      await saiu;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Imagens tagueadas de teste: o dublê de docker responde `images` com a lista, `image inspect` com a data de criação e
// recusa `rmi` das refs em uso (como o Docker faz). Anota cada chamada em $DOCKER_LOG.
function dockerImagensDublê(dir) {
  const log = path.join(dir, 'docker.log');
  const bin = dublê(
    dir,
    'docker-imagens',
    [
      'echo "$*" >> "$DOCKER_LOG"',
      'case "$1" in',
      '  images) printf "%s\\n" $DOCKER_LISTA ;;',
      '  image) for r in $DOCKER_CRIADAS; do case "$r" in "$5"=*) echo "${r#*=}" ;; esac; done ;;',
      '  rmi) for u in $DOCKER_EM_USO; do [[ "$2" == "$u" ]] && { echo "conflict: in use" >&2; exit 1; }; done ;;',
      'esac',
      'exit 0',
    ].join('\n'),
  );
  return { bin, log };
}

test('limpeza: imagem de teste com mais de 168 h e sem uso sai; recente, em uso e fora do padrão ficam; sem rmi -f', () => {
  const dir = pasta('imagens-teste-');
  try {
    const velha = new Date(Date.now() - 200 * 3600e3).toISOString();
    const nova = new Date(Date.now() - 2 * 3600e3).toISOString();
    const { bin, log } = dockerImagensDublê(dir);
    const r = spawnSync('bash', [unix(LIMPEZA)], {
      encoding: 'utf8',
      env: {
        ...process.env,
        DOCKER: bin,
        DOCKER_LOG: log,
        DOCKER_LISTA: 'phati-t1-teste-app:latest phati-t2-teste-app:latest phati-t3-teste-app:latest phati-app_azul:latest phati017-x:latest',
        DOCKER_CRIADAS: `phati-t1-teste-app:latest=${velha} phati-t2-teste-app:latest=${nova} phati-t3-teste-app:latest=${velha} phati-app_azul:latest=${velha} phati017-x:latest=${velha}`,
        DOCKER_EM_USO: 'phati-t3-teste-app:latest',
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /removida-teste=phati-t1-teste-app:latest/);
    assert.match(r.stdout, /mantida-recusada-pelo-docker=phati-t3-teste-app:latest/);
    const chamadas = linhas(log);
    assert.ok(chamadas.includes('rmi phati-t1-teste-app:latest'));
    assert.ok(!chamadas.some((c) => c.startsWith('rmi phati-t2')), 'recente não sai');
    assert.ok(!chamadas.some((c) => c.includes('phati-app_azul')), 'slot fora do padrão não é tocado');
    assert.ok(!chamadas.some((c) => /^rmi\b.*\s-f\b/.test(c)), 'sem rmi -f');
    assert.ok(!chamadas.some((c) => c.includes('volume')), 'nunca volume');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza: falha de listagem de imagens de teste para com erro (sem remoção parcial escondida)', () => {
  const dir = pasta('imagens-falha-');
  try {
    const bin = dublê(dir, 'docker-falha', 'if [[ "$1" == images ]]; then exit 1; fi\nexit 0');
    const r = spawnSync('bash', [unix(LIMPEZA)], { encoding: 'utf8', env: { ...process.env, DOCKER: bin } });
    assert.notEqual(r.status, 0, 'listagem que falha tem que parar a limpeza');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Pgrep de mentira na frente do PATH: `corpo` decide o rc (o script chama `pgrep -x cargo` e `pgrep -x rustc`).
function comPgrep(dir, corpo) {
  dublê(dir, 'pgrep', corpo);
  return { ...process.env, PATH: `${dir}:${process.env.PATH}` };
}
function rodarTargetCom(args, env) {
  return spawnSync('bash', [unix(TARGET_SH), ...args], { encoding: 'utf8', env });
}

test('ativo(): pgrep que falha com rc 2 (não é "não achou") para a limpeza com erro e a unidade velha fica', () => {
  const dir = pasta('target-pgrep-erro-');
  try {
    const alvo = alvoFalso(dir);
    const velha = unidade(alvo, 'velha');
    envelhece(velha, 5);
    const r = rodarTargetCom([alvo], comPgrep(dir, 'exit 2'));
    assert.equal(r.status, 1, 'rc de pgrep 2 tem que sair 1, não passar como livre');
    assert.match(r.stderr, /erro: pgrep falhou ao procurar cargo \(rc 2\)/);
    assert.ok(existe(velha), 'com a verificação quebrada nada pode sair');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ativo(): rustc ativo (pgrep acha só rustc, rc 0) faz a limpeza sair sem apagar', () => {
  const dir = pasta('target-rustc-');
  try {
    const alvo = alvoFalso(dir);
    const velha = unidade(alvo, 'velha');
    envelhece(velha, 5);
    const r = rodarTargetCom([alvo], comPgrep(dir, '[ "$2" = rustc ] && exit 0\nexit 1'));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /cargo ou rustc ativo: nada feito/);
    assert.ok(existe(velha), 'com rustc rodando nada pode sair');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ativo(): nenhum cargo nem rustc (pgrep rc 1 para todos) deixa a limpeza seguir e apagar a unidade velha', () => {
  const dir = pasta('target-livre-');
  try {
    const alvo = alvoFalso(dir);
    const velha = unidade(alvo, 'velha');
    envelhece(velha, 5);
    const r = rodarTargetCom([alvo], comPgrep(dir, 'exit 1'));
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existe(velha), 'sem processo rodando a unidade de 5 dias sai');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('barras finais: link/ e link// são symlink e saem 2 sem apagar; alvo real com barra final é limpo', () => {
  const dir = pasta('target-barra-');
  try {
    const alvo = alvoFalso(dir);
    const velha = unidade(alvo, 'velha');
    envelhece(velha, 5);
    const link = path.join(dir, 'link');
    fs.symlinkSync(alvo, link);
    // pgrep de mentira com rc 1 (nenhum cargo): isola o teste de processos reais na máquina (cargo rodando sai "nada feito").
    const env = comPgrep(dir, 'exit 1');
    for (const sufixo of ['/', '//']) {
      const r = rodarTargetCom([link + sufixo], env);
      assert.equal(r.status, 2, `link${sufixo} tem que ser recusado`);
      assert.match(r.stderr, /é symlink/);
    }
    assert.ok(existe(velha), 'a recusa do link não pode apagar');
    const ok = rodarTargetCom([alvo + '/'], env);
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(!existe(velha), 'alvo real com barra final é limpo normalmente');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// date de mentira: 'tudo' falha sempre; 'criada' falha só com data de criação `lixo*` (o resto é date de verdade); 'real' é o date de verdade.
function dateDublê(dir, modo) {
  return dublê(
    dir,
    'date',
    `if [[ "${modo}" == tudo ]]; then echo "date quebrou" >&2; exit 1; fi\nif [[ "${modo}" == criada && "$2" == lixo* ]]; then echo "date quebrou" >&2; exit 1; fi\nexec /usr/bin/date "$@"`,
  );
}

test('limpeza docker: date que falha não remove imagem de teste, avisa, roda o resto e sai 1 (fail-closed)', () => {
  const dir = pasta('limpeza-date-');
  try {
    const d = dockerImagensDublê(dir);
    dateDublê(dir, 'tudo');
    const r = rodarLimpeza({
      ...comPgrep(dir, 'exit 1'),
      DOCKER: d.bin,
      DOCKER_LOG: d.log,
      DOCKER_LISTA: 'phati-t1-teste-app:latest',
      DOCKER_CRIADAS: `phati-t1-teste-app:latest=${new Date(Date.now() - 300 * 3600e3).toISOString()}`,
      DOCKER_EM_USO: '',
    });
    assert.equal(r.status, 1, 'date falho tem que sair 1');
    assert.match(r.stderr, /AVISO: date -d falhou; nenhum contêiner nem imagem de teste removidos/);
    const chamadas = linhas(d.log);
    assert.ok(!chamadas.some((c) => c.startsWith('rmi')), 'com date falho nenhum rmi');
    assert.ok(chamadas.includes('builder prune -f --filter until=168h'), 'o resto da limpeza roda');
    assert.ok(chamadas.includes('system df'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza docker: data de criação ilegível mantém só aquela imagem, avisa, sai 1 (fail-closed no rc); a legível e velha sai', () => {
  const dir = pasta('limpeza-criada-');
  try {
    const d = dockerImagensDublê(dir);
    dateDublê(dir, 'criada');
    const velha = new Date(Date.now() - 300 * 3600e3).toISOString();
    const r = rodarLimpeza({
      ...comPgrep(dir, 'exit 1'),
      DOCKER: d.bin,
      DOCKER_LOG: d.log,
      DOCKER_LISTA: 'phati-t1-teste-app:latest phati-t2-teste-app:latest',
      DOCKER_CRIADAS: `phati-t1-teste-app:latest=lixo-sem-data phati-t2-teste-app:latest=${velha}`,
      DOCKER_EM_USO: '',
    });
    // Antes o laço rodava num pipe (subshell) e a falha não chegava ao rc: a expectativa era 0. Agora o rc é 1.
    assert.equal(r.status, 1, 'data ilegível tem que chegar ao rc do script');
    assert.match(r.stderr, /AVISO: data de criação ilegível em phati-t1-teste-app:latest/);
    const chamadas = linhas(d.log);
    assert.ok(!chamadas.some((c) => c.startsWith('rmi phati-t1')), 'data ilegível não pode virar remoção');
    assert.ok(chamadas.includes('rmi phati-t2-teste-app:latest'), 'a legível e velha continua saindo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('limpeza docker: a recusa do rmi (imagem em uso) aparece no stderr da limpeza, não é descartada', () => {
  const dir = pasta('limpeza-rmi-');
  try {
    const d = dockerImagensDublê(dir);
    dateDublê(dir, 'real');
    const velha = new Date(Date.now() - 300 * 3600e3).toISOString();
    const r = rodarLimpeza({
      ...comPgrep(dir, 'exit 1'),
      DOCKER: d.bin,
      DOCKER_LOG: d.log,
      DOCKER_LISTA: 'phati-t3-teste-app:latest',
      DOCKER_CRIADAS: `phati-t3-teste-app:latest=${velha}`,
      DOCKER_EM_USO: 'phati-t3-teste-app:latest',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /mantida-recusada-pelo-docker=phati-t3-teste-app:latest/);
    assert.match(r.stderr, /conflict: in use/, 'o motivo do Docker tem que aparecer');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
