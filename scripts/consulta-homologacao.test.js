'use strict';
// Contrato da consulta de leitura da homologação: nome da lista, argumentos, SQL só de leitura, saída só de contagens,
// e a escolha do caminho (local na VM com o compose de implantação, ssh fora dela). No local, o destino vem do PgBouncer
// com a precedência do entrypoint (`/cfg/banco-destino` vence `PHATI_BANCO_DESTINO`).
// Roda com: node --test scripts/consulta-homologacao.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'consulta-homologacao.sh');
const NOME = 'revisoes_com_datas_divergentes';
const ARQUIVO_SQL = path.join(__dirname, 'consultas', 'revisoes_com_datas_divergentes.sql');

// `ssh` e `docker` de mentira no PATH. `ssh` grava os argumentos e o SQL da entrada padrão e devolve `saida`.
// `docker` simula a VM: FAKE_LOCAL=sim (compose de implantação), sem_implantacao (só compose.yaml) ou nao (sem contêiner).
// FAKE_DESTINO e FAKE_DESTINO2 são o PHATI_BANCO_DESTINO dos PgBouncers pgb1 e pgb2 (ausente = banco). FAKE_SEM_BANCO e
// FAKE_SEM_PGB2 tiram o contêiner `banco` e `pgb2`; FAKE_BANCO_NOVO=sim cria o contêiner `banco_novo`. FAKE_EXEC_RC é o rc
// do `docker exec` da consulta; FAKE_CFG_RC o rc da leitura de /cfg/banco-destino. O conteúdo de /cfg/banco-destino de cada
// PgBouncer é o arquivo `cfg-<pgb1|pgb2>` no diretório do teste (ausente = o arquivo não existe no volume).
const SAIDA_OK = 'revisoes_total|3\nrevisoes_divergentes|1\nvigentes_total|2\nvigentes_divergentes|0\n';

function ambiente(saida = SAIDA_OK, rc = 0, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consulta-hom-'));
  const fake = path.join(dir, 'bin');
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(dir, 'saida'), saida);
  // O comando do destino (`for s in pgb1`) roda de verdade, com o docker de mentira, como faria o shell da VM.
  // Os demais comandos (a consulta) gravam o SQL da entrada padrão e devolvem `saida`.
  // FAKE_TROCA_DESTINO: o banco troca no meio da consulta. Ao enviar o SQL (não na leitura do destino), os arquivos de
  // /cfg dos dois PgBouncers passam a valer o novo destino; a releitura depois da consulta tem de ver a troca.
  const TROCA = `if [[ -n "\${FAKE_TROCA_DESTINO:-}" ]]; then printf '%s\\n' "$FAKE_TROCA_DESTINO" > "${dir}/cfg-pgb1"; printf '%s\\n' "$FAKE_TROCA_DESTINO" > "${dir}/cfg-pgb2"; fi`;
  fs.writeFileSync(path.join(fake, 'ssh'), `#!/usr/bin/env bash
printf '%s\\n' "$@" >> "${dir}/args"
if [[ "$2" == *"for s in pgb1"* ]]; then exec sh -c "$2"; fi
${TROCA}
cat > "${dir}/sql"
cat "${dir}/saida"
exit ${rc}
`, { mode: 0o755 });
  fs.writeFileSync(path.join(fake, 'docker'), `#!/usr/bin/env bash
echo "$*" >> "${dir}/docker-args"
case "$1" in
  ps)
    svc=""
    for a in "$@"; do case "$a" in *service=*) svc="\${a##*service=}" ;; esac; done
    if [[ "$*" == *" -q "* ]]; then
      [[ "$FAKE_LOCAL" == sim || "$FAKE_REMOTO" == sim ]] || exit 0
    else
      [[ "$FAKE_LOCAL" == sim || "$FAKE_LOCAL" == sem_implantacao ]] || exit 0
    fi
    [[ "$svc" == banco && -n "$FAKE_SEM_BANCO" ]] && exit 0
    [[ "$svc" == pgb2 && -n "$FAKE_SEM_PGB2" ]] && exit 0
    [[ "$svc" == banco_novo && -z "$FAKE_BANCO_NOVO" ]] && exit 0
    if [[ "$*" == *" -q "* ]]; then
      echo "id-$svc"
    elif [[ "$FAKE_LOCAL" == sim ]]; then
      echo "phati|/opt/phati/repo/servidor/compose.yaml,/opt/phati/repo/servidor/compose.implantacao.yaml"
    else
      echo "phati|/opt/phati/repo/servidor/compose.yaml"
    fi
    ;;
  inspect)
    [[ -n "\${FAKE_INSPECT_RC:-}" ]] && exit "\${FAKE_INSPECT_RC}"
    d="\${FAKE_DESTINO-banco}"
    [[ "$2" == id-pgb2 ]] && d="\${FAKE_DESTINO2-\$d}"
    echo "PHATI_BANCO_DESTINO=$d"
    ;;
  exec)
    if [[ "$*" == *"/cfg/banco-destino"* ]]; then
      [[ -n "\${FAKE_CFG_RC:-}" ]] && exit "\${FAKE_CFG_RC}"
      f="${dir}/cfg-\${2#id-}"
      if [[ -s "$f" ]]; then cat "$f"; else echo __AUSENTE__; fi
      exit 0
    fi
    ${TROCA}
    cat > "${dir}/sql"
    cat "${dir}/saida"
    exit \${FAKE_EXEC_RC:-0}
    ;;
esac
`, { mode: 0o755 });
  return { dir, env: { ...process.env, FAKE_REMOTO: 'sim', ...extra, PATH: `${fake}${path.delimiter}${process.env.PATH}` } };
}

function rodar(args, amb = ambiente()) {
  return spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: amb.env });
}

const chamou = (amb) => fs.existsSync(path.join(amb.dir, 'args'));
const lerDocker = (amb) => fs.readFileSync(path.join(amb.dir, 'docker-args'), 'utf8');
const lerSql = (amb) => fs.readFileSync(path.join(amb.dir, 'sql'), 'utf8');
const lerRemoto = (amb) => fs.readFileSync(path.join(amb.dir, 'args'), 'utf8');
const cfgPgb = (amb, pgb, conteudo) => fs.writeFileSync(path.join(amb.dir, `cfg-${pgb}`), conteudo);
const LOCAL = { FAKE_LOCAL: 'sim', FAKE_DESTINO: 'banco', FAKE_DESTINO2: 'banco' };

test('caminho feliz: nome da lista devolve só as contagens e roda uma vez no ssh', () => {
  const amb = ambiente();
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, SAIDA_OK);
  assert.equal(lerRemoto(amb).split('\n')[0], 'maruko');
});

test('o nome não vai ao comando remoto: ele só escolhe o SQL local', () => {
  const amb = ambiente();
  rodar([NOME], amb);
  assert.ok(!lerRemoto(amb).includes(NOME), 'nome apareceu no comando remoto');
});

test('ssh: o compose remoto usa o projeto phati, o mesmo da implantação', () => {
  const amb = ambiente();
  rodar([NOME], amb);
  assert.match(lerRemoto(amb), /docker compose -p phati /);
});

test('nome desconhecido é recusado antes de qualquer conexão', () => {
  const amb = ambiente();
  const r = rodar(['revisoes_qualquer'], amb);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /fora da lista/);
  assert.equal(chamou(amb), false);
});

test('arquivo da consulta ausente é recusado com mensagem própria, rc 2, sem ssh', () => {
  // Cópia do script numa pasta sem consultas/: o arquivo real não é tocado.
  const amb = ambiente();
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'consulta-sem-sql-'));
  fs.mkdirSync(path.join(pasta, 'consultas'));
  fs.copyFileSync(SCRIPT, path.join(pasta, 'consulta-homologacao.sh'));
  const r = spawnSync('bash', [path.join(pasta, 'consulta-homologacao.sh'), NOME], { encoding: 'utf8', env: amb.env });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /arquivo da consulta ausente/);
  assert.doesNotMatch(r.stderr, /fora da lista/);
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
  const sql = lerSql(amb);
  assert.match(sql, /^BEGIN READ ONLY;/m);
  assert.match(sql, /^COMMIT;/m);
  assert.match(sql, /SELECT/);
  assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|VACUUM|SET)\b/i);
});

test('o SQL enviado é o arquivo da consulta, entre BEGIN READ ONLY e COMMIT (mesmo arquivo que o teste Python executa)', () => {
  const amb = ambiente();
  rodar([NOME], amb);
  const sql = lerSql(amb);
  const arquivo = fs.readFileSync(ARQUIVO_SQL, 'utf8').trimEnd();
  assert.ok(sql.includes(arquivo), 'SQL enviado não contém o arquivo da consulta');
  assert.match(sql, /^BEGIN READ ONLY;\n/);
  assert.match(sql, /COMMIT;\s*$/);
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
  const sql = lerSql(amb);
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
  assert.match(lerDocker(amb), /exec -i id-banco sh -c /);
  assert.match(lerSql(amb), /^BEGIN READ ONLY;/m);
});

test('local: banco_novo medido no PgBouncer vai ao contêiner banco_novo', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sim', FAKE_DESTINO: 'banco_novo', FAKE_DESTINO2: 'banco_novo', FAKE_BANCO_NOVO: 'sim' });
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

test('local: /cfg/banco-destino prevalece sobre PHATI_BANCO_DESTINO (ambiente ainda com banco antigo)', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sim', FAKE_DESTINO: 'banco', FAKE_DESTINO2: 'banco', FAKE_BANCO_NOVO: 'sim' });
  cfgPgb(amb, 'pgb1', 'banco_novo\n');
  cfgPgb(amb, 'pgb2', 'banco_novo\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(lerDocker(amb), /exec -i id-banco_novo /);
  assert.doesNotMatch(lerDocker(amb), /exec -i id-banco /);
});

test('local: /cfg/banco-destino ausente cai no PHATI_BANCO_DESTINO', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sim', FAKE_DESTINO: 'banco_novo', FAKE_DESTINO2: 'banco_novo', FAKE_BANCO_NOVO: 'sim' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(lerDocker(amb), /exec -i id-banco_novo /);
});

test('local: /cfg/banco-destino com valor fora da lista é recusado antes da consulta', () => {
  const amb = ambiente(SAIDA_OK, 0, LOCAL);
  cfgPgb(amb, 'pgb1', 'outro\n');
  cfgPgb(amb, 'pgb2', 'outro\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /fora da lista/);
  assert.doesNotMatch(lerDocker(amb), /exec -i/);
});

test('local: PgBouncers concordam só se o arquivo também bater: um arquivo com banco_novo contra env banco é divergente', () => {
  const amb = ambiente(SAIDA_OK, 0, { ...LOCAL, FAKE_BANCO_NOVO: 'sim' });
  cfgPgb(amb, 'pgb1', 'banco_novo\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /divergentes/);
  assert.doesNotMatch(lerDocker(amb), /exec -i/);
});

test('local: leitura de /cfg/banco-destino que falha (PgBouncer sem leitura) é recusada sem consulta', () => {
  const amb = ambiente(SAIDA_OK, 0, { ...LOCAL, FAKE_CFG_RC: '1' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /destino ilegível/);
  assert.doesNotMatch(lerDocker(amb), /exec -i/);
});

test('local: PgBouncers divergentes são recusados sem consulta', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sim', FAKE_DESTINO: 'banco', FAKE_DESTINO2: 'banco_novo' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /divergentes/);
  assert.doesNotMatch(lerDocker(amb), /exec -i/);
  assert.equal(chamou(amb), false);
});

test('local: destino fora da lista é recusado antes do docker exec', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sim', FAKE_DESTINO: 'outro', FAKE_DESTINO2: 'outro' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /fora da lista/);
  assert.doesNotMatch(lerDocker(amb), /exec -i/);
});

test('local: contêiner do banco ativo ausente é recusado sem consulta', () => {
  const amb = ambiente(SAIDA_OK, 0, { ...LOCAL, FAKE_SEM_BANCO: 'sim' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /ausente/);
  assert.doesNotMatch(lerDocker(amb), /exec -i/);
});

test('local: só banco_novo existe (limpar-destino removeu banco): acha a implantação e consulta banco_novo, sem ssh', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sim', FAKE_SEM_BANCO: 'sim', FAKE_BANCO_NOVO: 'sim', FAKE_DESTINO: 'banco_novo', FAKE_DESTINO2: 'banco_novo' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, SAIDA_OK);
  assert.equal(chamou(amb), false);
  assert.match(lerDocker(amb), /exec -i id-banco_novo /);
});

test('local: PgBouncer pgb2 ausente é recusado (pgb1 sozinho não basta)', () => {
  const amb = ambiente(SAIDA_OK, 0, { ...LOCAL, FAKE_SEM_PGB2: 'sim' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /pgb2 sem contêiner/);
  assert.doesNotMatch(lerDocker(amb), /exec -i/);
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

test('sem nenhum compose local (nem banco, nem PgBouncer) usa ssh', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'nao' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lerRemoto(amb).split('\n')[0], 'maruko');
  assert.doesNotMatch(lerDocker(amb), /exec -i/);
});

test('ssh: destino vem dos PgBouncers (DEST=banco), a consulta roda uma vez e não lê banco-ativo', () => {
  const amb = ambiente();
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(lerRemoto(amb), /^DEST=banco$/m);
  assert.doesNotMatch(lerRemoto(amb), /banco-ativo/);
});

test('ssh: /cfg/banco-destino prevalece sobre PHATI_BANCO_DESTINO', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_DESTINO: 'banco', FAKE_DESTINO2: 'banco' });
  cfgPgb(amb, 'pgb1', 'banco_novo\n');
  cfgPgb(amb, 'pgb2', 'banco_novo\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(lerRemoto(amb), /^DEST=banco_novo$/m);
  assert.doesNotMatch(lerRemoto(amb), /^DEST=banco$/m);
});

test('ssh: /cfg/banco-destino ausente cai no PHATI_BANCO_DESTINO', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_DESTINO: 'banco_novo', FAKE_DESTINO2: 'banco_novo' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(lerRemoto(amb), /^DEST=banco_novo$/m);
});

test('ssh: PgBouncers divergentes (arquivo de pgb1 contra variável de pgb2) são recusados sem consulta', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_DESTINO: 'banco', FAKE_DESTINO2: 'banco' });
  cfgPgb(amb, 'pgb1', 'banco_novo\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /divergentes/);
  assert.doesNotMatch(lerRemoto(amb), /DEST=/);
});

test('ssh: /cfg/banco-destino com valor fora da lista é recusado sem consulta', () => {
  const amb = ambiente();
  cfgPgb(amb, 'pgb1', 'outro\n');
  cfgPgb(amb, 'pgb2', 'outro\n');
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /fora da lista/);
  assert.doesNotMatch(lerRemoto(amb), /DEST=/);
});

test('ssh: pgb2 sem contêiner é recusado sem consulta', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_SEM_PGB2: 'sim' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /pgb2 sem contêiner/);
  assert.doesNotMatch(lerRemoto(amb), /DEST=/);
});

test('ssh: leitura de /cfg/banco-destino que falha é recusada sem consulta', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_CFG_RC: '1' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /destino ilegível/);
  assert.doesNotMatch(lerRemoto(amb), /DEST=/);
});

test('ssh: sem nenhum PgBouncer no projeto phati, recusa sem consulta', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_REMOTO: 'nao' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3);
  assert.doesNotMatch(lerRemoto(amb), /DEST=/);
});

test('compose sem o arquivo de implantação não é tratado como local: usa ssh', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'sem_implantacao' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lerRemoto(amb).split('\n')[0], 'maruko');
  assert.doesNotMatch(lerDocker(amb), /exec -i/);
});

test('local: falha do docker inspect sai 3 com mensagem, e não cai no padrão banco nem consulta', () => {
  const amb = ambiente(SAIDA_OK, 0, { ...LOCAL, FAKE_INSPECT_RC: '1' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /inspect falhou/);
  assert.equal(r.stdout, '');
  assert.doesNotMatch(lerDocker(amb), /exec -i/);
});

test('local: inspect bem-sucedido sem PHATI_BANCO_DESTINO segue para banco (o padrão, sem falha)', () => {
  const amb = ambiente(SAIDA_OK, 0, { ...LOCAL, FAKE_DESTINO: '', FAKE_DESTINO2: '' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(lerDocker(amb), /exec -i id-banco /);
});

test('falha do cat no arquivo da consulta recusa antes de qualquer conexão (rc 2, sem ssh)', () => {
  const amb = ambiente();
  const catBin = path.join(amb.dir, 'cat-falho');
  fs.mkdirSync(catBin);
  fs.writeFileSync(path.join(catBin, 'cat'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
  const env = { ...amb.env, PATH: `${catBin}${path.delimiter}${amb.env.PATH}` };
  const r = spawnSync('bash', [SCRIPT, NOME], { encoding: 'utf8', env });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /arquivo da consulta ilegível/);
  assert.equal(r.stdout, '');
  assert.equal(chamou(amb), false, 'houve tentativa de conexão');
});

test('arquivo da consulta que é diretório (não regular) é recusado como ausente, sem ssh', () => {
  // Cópia do script numa pasta em que o SQL é um diretório: o arquivo real não é tocado.
  const amb = ambiente();
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'consulta-sql-dir-'));
  fs.mkdirSync(path.join(pasta, 'consultas', `${NOME}.sql`), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(pasta, 'consulta-homologacao.sh'));
  const r = spawnSync('bash', [path.join(pasta, 'consulta-homologacao.sh'), NOME], { encoding: 'utf8', env: amb.env });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /arquivo da consulta ausente/);
  assert.equal(chamou(amb), false);
});

// Releitura do destino depois da consulta: se o banco trocou no meio, recusa (rc 3) e não imprime nada.
test('local: banco que troca durante a consulta é recusado (rc 3), sem linha impressa', () => {
  const amb = ambiente(SAIDA_OK, 0, { ...LOCAL, FAKE_TROCA_DESTINO: 'banco_novo', FAKE_BANCO_NOVO: 'sim' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /destino mudou durante a consulta/);
  assert.equal(r.stdout, '');
});

test('ssh: banco que troca durante a consulta é recusado (rc 3), sem linha impressa', () => {
  const amb = ambiente(SAIDA_OK, 0, { FAKE_LOCAL: 'nao', FAKE_DESTINO: 'banco', FAKE_DESTINO2: 'banco', FAKE_TROCA_DESTINO: 'banco_novo' });
  const r = rodar([NOME], amb);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /destino mudou durante a consulta/);
  assert.equal(r.stdout, '');
});

test('destino estável entre a leitura e a releitura continua imprimindo a contagem (local e ssh)', () => {
  for (const extra of [LOCAL, { FAKE_LOCAL: 'nao', FAKE_DESTINO: 'banco', FAKE_DESTINO2: 'banco' }]) {
    const amb = ambiente(SAIDA_OK, 0, extra);
    const r = rodar([NOME], amb);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, SAIDA_OK);
  }
});
