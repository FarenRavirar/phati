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

// docker de mentira: anota cada chamada; sai com $DOCKER_RC (padrão 0) só quando o subcomando é o de $DOCKER_FALHA (se houver).
function dockerDublê(dir) {
  const log = path.join(dir, 'docker.log');
  const bin = dublê(
    dir,
    'docker-duble',
    'echo "$*" >> "$DOCKER_LOG"\nif [[ -n "${DOCKER_FALHA:-}" && "$*" == *"$DOCKER_FALHA"* ]]; then exit 1; fi\nexit 0',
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

test('limpeza: roda container, image e builder prune com until=168h, sem volume, e termina com system df', () => {
  const dir = pasta('limpeza-feliz-');
  try {
    const d = dockerDublê(dir);
    const r = rodarLimpeza({ DOCKER: d.bin, DOCKER_LOG: d.log });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(linhas(d.log), [
      'container prune -f --filter until=168h',
      'image prune -f --filter until=168h',
      'builder prune -f --filter until=168h',
      'system df',
    ]);
    assert.ok(!linhas(d.log).some((l) => /volume/.test(l)), 'nenhum volume tocado');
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
    assert.deepEqual(linhas(d.log), ['container prune -f --filter until=168h', 'image prune -f --filter until=168h']);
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
