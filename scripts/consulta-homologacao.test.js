'use strict';
// Contrato da consulta de leitura da homologação: nome da lista, argumentos, SQL só de leitura, saída só de contagens,
// e a escolha do caminho (local na VM com o compose de implantação, ssh fora dela).
// Roda com: node --test scripts/consulta-homologacao.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'consulta-homologacao.sh');
const NOME = 'revisoes_com_datas_divergentes';

// `ssh` e `docker` de mentira no PATH. `ssh` grava os argumentos e o SQL da entrada padrão e devolve `saida`.
// `docker` simula a VM: FAKE_LOCAL=sim (compose de implantação), sem_implantacao (só compose.yaml) ou nao (sem contêiner).
// FAKE_DESTINO e FAKE_DESTINO2 são o PHATI_BANCO_DESTINO dos PgBouncers pgb1 e pgb2; FAKE_SEM_BANCO e FAKE_SEM_PGB2 tiram o
// contêiner; FAKE_EXEC_RC é o rc do `docker exec`.
const SAIDA_OK = 'revisoes_total|3\nrevisoes_divergentes|1\nvigentes_total|2\nvigentes_divergentes|0\n';

function ambiente(saida = SAIDA_OK, rc = 0, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consulta-hom-'));
  const fake = path.join(dir, 'bin');
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(dir, 'saida'), saida);
  fs.writeFileSync(path.join(fake, 'ssh'), `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${dir}/args"
cat > "${dir}/sql"
cat "${dir}/saida"
exit ${rc}
`, { mode: 0o755 });
  fs.writeFileSync(path.join(fake, 'docker'), `#!/usr/bin/env bash
echo "$*" >> "${dir}/docker-args"
case "$1" in
  ps)
    if [[ "$*" == *" -q "* ]]; then
      for a in "$@"; do case "$a" in *service=*) svc="\${a##*service=}" ;; esac; done
      [[ "$FAKE_LOCAL" == sim ]] || exit 0
      [[ "$svc" == banco && -n "$FAKE_SEM_BANCO" ]] && exit 0
      [[ "$svc" == pgb2 && -n "$FAKE_SEM_PGB2" ]] && exit 0
      echo "id-$svc"
    elif [[ "$FAKE_LOCAL" == sim ]]; then
      echo "phati|/opt/phati/repo/servidor/compose.yaml,/opt/phati/repo/servidor/compose.implantacao.yaml"
    elif [[ "$FAKE_LOCAL" == sem_implantacao ]]; then
      echo "phati|/opt/phati/repo/servidor/compose.yaml"
    fi
    ;;
  inspect)
    d="\${FAKE_DESTINO-banco}"
    [[ "$2" == id-pgb2 ]] && d="\${FAKE_DESTINO2-\$d}"
    echo "PHATI_BANCO_DESTINO=$d"
    ;;
  exec)
    cat > "${dir}/sql"
    cat "${dir}/saida"
    exit \${FAKE_EXEC_RC:-0}
    ;;
esac
`, { mode: 0o755 });
  return { dir, env: { ...process.env, ...extra, PATH: `${fake}${path.delimiter}${process.env.PATH}` } };
}

function rodar(args, amb = ambiente()) {
  return spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: amb.env });
}

const chamou = (amb) => fs.existsSync(path.join(amb.dir, 'args'));
const lerDocker = (amb) => fs.readFileSync(path.join(amb.dir, 'docker-args'), 'utf8');
const lerSql = (amb) => fs.readFileSync(path.join(amb.dir, 'sql'), 'utf8');
const LOCAL = { FAKE_LOCAL: 'sim', FAKE_DESTINO: 'banco', FAKE_DESTINO2: 'banco' };

test('caminho feliz: nome da lista devolve só as contagens e roda uma vez no ssh', () => {
  const amb = ambiente();
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, SAIDA_OK);
  assert.equal(fs.readFileSync(path.join(amb.dir, 'args'), 'utf8').split('\n')[0], 'maruko');
});

test('o nome não vai ao comando remoto: ele só escolhe o SQL local', () => {
  const amb = ambiente();
  rodar([NOME], amb);
  const remoto = fs.readFileSync(path.join(amb.dir, 'args'), 'utf8');
  assert.ok(!remoto.includes(NOME), 'nome apareceu no comando remoto');
});

test('nome desconhecido é recusado antes de qualquer conexão', () => {
  const amb = ambiente();
  const r = rodar(['revisoes_qualquer'], amb);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /fora da lista/);
  assert.equal(chamou(amb), false);
});

test('nome com injeção de comando é recusado sem chamar o ssh', () => {
  const amb = ambiente();
  const r = rodar([`${NOME}; rm -rf /`], amb);
  assert.equal(r.status, 2);
  assert.equal(chamou(amb), false);
});

test('sem nome é recusado com uso', () => {
  const amb = ambiente();
  const r = rodar([], amb);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /uso:/);
  assert.equal(chamou(amb), false);
});

test('argumento extra é recusado mesmo com nome válido', () => {
  const amb = ambiente();
  const r = rodar([NOME, 'outra'], amb);
  assert.equal(r.status, 2);
  assert.equal(chamou(amb), false);
});

test('o SQL enviado é só leitura: transação READ ONLY, SELECT e sem verbo de escrita', () => {
  const amb = ambiente();
  rodar([NOME], amb);
  const sql = fs.readFileSync(path.join(amb.dir, 'sql'), 'utf8');
  assert.match(sql, /^BEGIN READ ONLY;/m);
  assert.match(sql, /^COMMIT;/m);
  assert.match(sql, /SELECT/);
  assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|VACUUM|SET)\b/i);
});

test('saída com coluna sensível (e-mail) é recusada, e o conteúdo não aparece no stderr', () => {
  const amb = ambiente('revisoes_total|3\nemail|pessoa@exemplo.org\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 4);
  assert.equal(r.stdout, '');
  assert.doesNotMatch(r.stderr, /pessoa@exemplo\.org/);
});

test('chave fora das quatro contagens é recusada (lista exata)', () => {
  const amb = ambiente('revisoes_total|3\nrevisoes_sem_itens|0\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 4);
  assert.equal(r.stdout, '');
});

test('a consulta devolve as quatro chaves e filtra vigente pelo estado', () => {
  const amb = ambiente();
  rodar([NOME], amb);
  const sql = fs.readFileSync(path.join(amb.dir, 'sql'), 'utf8');
  for (const chave of ['revisoes_total', 'revisoes_divergentes', 'vigentes_total', 'vigentes_divergentes']) {
    assert.match(sql, new RegExp(`'${chave}\\|'`));
  }
  assert.match(sql, /estado = 'vigente'/);
});

test('saída com geometria ou texto livre é recusada', () => {
  const amb = ambiente('revisoes_total|3\nfazenda|Fazenda Sol Nascente\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 4);
  assert.equal(r.stdout, '');
});

test('falha do ssh propaga o rc e não imprime saída', () => {
  const amb = ambiente('', 255);
  const r = rodar([NOME], amb);
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, '');
});

test('local: com o compose de implantação, consulta no contêiner do banco ativo e não usa ssh', () => {
  const amb = ambiente(SAIDA_OK, 0, LOCAL);
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, SAIDA_OK);
  assert.equal(chamou(amb), false);
  assert.match(lerDocker(amb), /^exec -i id-banco sh -c /m);
  assert.match(lerSql(amb), /^BEGIN READ ONLY;/m);
});

test('local: banco_novo medido no PgBouncer vai ao contêiner banco_novo', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sim', FAKE_DESTINO: 'banco_novo', FAKE_DESTINO2: 'banco_novo' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(lerDocker(amb), /exec -i id-banco_novo /);
});

test('local: PHATI_BANCO_DESTINO vazio conta como banco, o padrão do compose', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sim', FAKE_DESTINO: '', FAKE_DESTINO2: '' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(lerDocker(amb), /exec -i id-banco /);
});

test('local: PgBouncers divergentes são recusados sem consulta', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sim', FAKE_DESTINO: 'banco', FAKE_DESTINO2: 'banco_novo' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /divergentes/);
  assert.doesNotMatch(lerDocker(amb), /exec/);
  assert.equal(chamou(amb), false);
});

test('local: destino fora da lista é recusado antes do docker exec', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sim', FAKE_DESTINO: 'outro', FAKE_DESTINO2: 'outro' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /fora da lista/);
  assert.doesNotMatch(lerDocker(amb), /exec/);
});

test('local: contêiner do banco ativo ausente é recusado sem consulta', () => {
  const amb = ambiente(SAIDA_OK, 0, { ...LOCAL, FAKE_SEM_BANCO: 'sim' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /ausente/);
  assert.doesNotMatch(lerDocker(amb), /exec/);
});

test('local: PgBouncer pgb2 ausente é recusado (pgb1 sozinho não basta)', () => {
  const amb = ambiente(SAIDA_OK, 0, { ...LOCAL, FAKE_SEM_PGB2: 'sim' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /pgb2 sem contêiner/);
  assert.doesNotMatch(lerDocker(amb), /exec/);
});

test('local: falha do docker exec propaga o rc e não imprime saída', () => {
  const amb = ambiente('', 0, { ...LOCAL, FAKE_EXEC_RC: '1' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
});

test('local: saída fora do formato de contagem é recusada mesmo vinda do contêiner', () => {
  const amb = ambiente('revisoes_total|3\nemail|pessoa@exemplo.org\n', 0, LOCAL);
  const r = rodar([NOME], amb);
  assert.equal(r.status, 4);
  assert.equal(r.stdout, '');
  assert.doesNotMatch(r.stderr, /pessoa@exemplo\.org/);
});

test('compose sem o arquivo de implantação não é tratado como local: usa ssh', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sem_implantacao' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(amb.dir, 'args'), 'utf8').split('\n')[0], 'maruko');
  assert.doesNotMatch(lerDocker(amb), /exec/);
});
