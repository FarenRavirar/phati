'use strict';
// Suíte do verificar-migracao. Roda com: npm run testes:node -- --filter=@phati/githooks

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ehMigracao, decidir, principal, achadosSql, achadosSqlComLinha, MIGRACAO_SQL } = require('./verificar-migracao.js');

const RAIZ = path.resolve(__dirname, '..');
const SCRIPT = path.join(__dirname, 'verificar-migracao.js');

const ADITIVA = "migrations.AddField(model_name='a', name='b', field=models.TextField(null=True))";
const REMOCAO = "migrations.RemoveField(model_name='a', name='b')";

function fonte(...operacoes) {
  return `from django.db import migrations, models\n\nclass Migration(migrations.Migration):\n    operations = [\n${operacoes.map((o) => `        ${o},\n`).join('')}    ]\n`;
}

// Repositório temporário com o verificador copiado (o hook importa `comum` de `servidor/`).
function criarRepositorio() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'teste-migracao-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.mkdirSync(path.join(repo, 'servidor', 'comum'), { recursive: true });
  for (const nome of ['__init__.py', 'compat_migracao.py']) {
    fs.copyFileSync(path.join(RAIZ, 'servidor', 'comum', nome), path.join(repo, 'servidor', 'comum', nome));
  }
  return repo;
}

function gravar(repo, caminho, conteudo) {
  const destino = path.join(repo, caminho);
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  fs.writeFileSync(destino, conteudo, 'utf8');
}

function adicionar(repo, caminhos) {
  execFileSync('git', ['add', '--', ...caminhos], { cwd: repo });
}

function rodar(repo) {
  return spawnSync(process.execPath, [SCRIPT], { cwd: repo, encoding: 'utf8' });
}

function commitar(repo, mensagem) {
  execFileSync('git', ['-c', 'user.name=teste', '-c', 'user.email=teste@example.invalid', 'commit', '-q', '-m', mensagem], { cwd: repo });
}

function comDiretorio(repo, funcao) {
  const anterior = process.cwd();
  process.chdir(repo);
  try {
    return funcao();
  } finally {
    process.chdir(anterior);
  }
}

test('reconhece migração de app e ignora o resto', () => {
  assert.equal(ehMigracao('servidor/catalogo/migrations/0003_tipo.py'), true);
  assert.equal(ehMigracao('servidor/catalogo/migrations/__init__.py'), false);
  assert.equal(ehMigracao('servidor/catalogo/models.py'), false);
  assert.equal(ehMigracao('servidor/catalogo/testes/test_migracoes.py'), false);
  assert.equal(ehMigracao('servidor/catalogo/migrations/sub/0001_x.py'), false);
});

test('decide pelo rc: 0 passa, 1 e 2 bloqueiam, 3 passa com aviso', () => {
  assert.deepEqual(decidir({ status: 0 }), { bloqueia: false, mensagem: '' });
  assert.equal(decidir({ status: 1, saida: 'REPROVADA x' }).bloqueia, true);
  assert.equal(decidir({ status: 2, saida: 'ERRO x' }).bloqueia, true);
  const aviso = decidir({ status: 3, saida: 'FORA_DO_FLUXO x' });
  assert.equal(aviso.bloqueia, false);
  assert.match(aviso.mensagem, /AVISO: migração marcada/);
});

test('python ausente bloqueia (falha fechada) e rc sem resposta também', () => {
  const ausente = decidir({ status: null, erro: 'ENOENT' });
  assert.equal(ausente.bloqueia, true);
  assert.match(ausente.mensagem, /python3 ausente/);
  assert.equal(decidir({ status: null }).bloqueia, true);
});

test('commit sem migração sai 0 sem chamar o python', () => {
  const repo = criarRepositorio();
  gravar(repo, 'servidor/catalogo/models.py', 'x = 1\n');
  adicionar(repo, ['servidor/catalogo/models.py']);
  const sem_python = comDiretorio(repo, () => principal('/nao/existe/python3'));
  assert.equal(sem_python, 0);
});

test('migração aditiva staged passa pelo pré-commit', () => {
  const repo = criarRepositorio();
  gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  adicionar(repo, ['servidor/app/migrations/0001_a.py']);
  const resultado = rodar(repo);
  assert.equal(resultado.status, 0, resultado.stderr);
});

test('migração não aditiva staged bloqueia o commit e mostra a saída do verificador', () => {
  const repo = criarRepositorio();
  gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(REMOCAO));
  adicionar(repo, ['servidor/app/migrations/0001_a.py']);
  const resultado = rodar(repo);
  assert.equal(resultado.status, 1);
  assert.match(resultado.stderr, /COMMIT BLOQUEADO/);
  assert.match(resultado.stderr, /RemoveField: remove coluna/);
});

test('o verificador lê o índice: versão staged não aditiva bloqueia mesmo com disco aditivo', () => {
  const repo = criarRepositorio();
  gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(REMOCAO));
  adicionar(repo, ['servidor/app/migrations/0001_a.py']);
  gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  assert.equal(rodar(repo).status, 1);
});

test('migração marcada com rc 3 passa com aviso de parada do site', () => {
  const repo = criarRepositorio();
  const marcada = fonte(REMOCAO).replace('class Migration', '# bluegreen: incompativel-por-design\nclass Migration');
  gravar(repo, 'servidor/app/migrations/0001_a.py', marcada);
  adicionar(repo, ['servidor/app/migrations/0001_a.py']);
  const resultado = rodar(repo);
  assert.equal(resultado.status, 0);
  assert.match(resultado.stderr, /AVISO: migração marcada/);
});

const REMOCAO_TEMA = "migrations.RemoveConstraint(model_name='tema', name='tema_nome_unico_na_empresa')";

test('remoção revisada da 0003 passa no pré-commit, só no caminho exato', () => {
  const repo = criarRepositorio();
  gravar(repo, 'servidor/catalogo/migrations/0003_tipo_estudo_camada_esperada.py', fonte(REMOCAO_TEMA));
  adicionar(repo, ['servidor/catalogo/migrations/0003_tipo_estudo_camada_esperada.py']);
  assert.equal(rodar(repo).status, 0);
});

test('a mesma remoção fora do caminho revisado bloqueia o commit', () => {
  const repo = criarRepositorio();
  gravar(repo, 'servidor/outro/migrations/0003_tipo_estudo_camada_esperada.py', fonte(REMOCAO_TEMA));
  adicionar(repo, ['servidor/outro/migrations/0003_tipo_estudo_camada_esperada.py']);
  const resultado = rodar(repo);
  assert.equal(resultado.status, 1);
  assert.match(resultado.stderr, /RemoveConstraint: remove restrição/);
});

test('migração renomeada e alterada no índice é bloqueada, citando o arquivo de destino', () => {
  // Migração grande para o git detectar o rename (similaridade acima de 50%); a remoção entra só depois do rename.
  const preambulo = Array.from({ length: 80 }, (_, i) => `# linha de contexto ${i}, sem alteração\n`).join('');
  const repo = criarRepositorio();
  gravar(repo, 'servidor/app/migrations/0001_a.py', preambulo + fonte(ADITIVA));
  adicionar(repo, ['servidor/app/migrations/0001_a.py']);
  commitar(repo, 'base');
  execFileSync('git', ['mv', 'servidor/app/migrations/0001_a.py', 'servidor/app/migrations/0002_b.py'], { cwd: repo });
  gravar(repo, 'servidor/app/migrations/0002_b.py', preambulo + fonte(ADITIVA, REMOCAO));
  adicionar(repo, ['servidor/app/migrations/0002_b.py']);
  const resultado = rodar(repo);
  assert.equal(resultado.status, 1, resultado.stderr);
  assert.match(resultado.stderr, /servidor\/app\/migrations\/0002_b\.py:\d+ RemoveField: remove coluna/);
});

test('migração staged com python ausente bloqueia pelo principal (falha fechada)', () => {
  const repo = criarRepositorio();
  gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  adicionar(repo, ['servidor/app/migrations/0001_a.py']);
  assert.equal(comDiretorio(repo, () => principal('/nao/existe/python3')), 1);
});

// Migração SQL do sqlx (spec 019 T1.10): aditiva passa; cada caso destrutivo reprova; marcador exime a instrução.
const SQL_ADITIVO = [
  'CREATE TABLE fazenda (id bigint PRIMARY KEY, nome text NOT NULL);',
  'ALTER TABLE fazenda ADD COLUMN area_ha numeric NULL;',
  'ALTER TABLE fazenda ADD COLUMN ativa boolean NOT NULL DEFAULT true;',
  'CREATE INDEX fazenda_nome ON fazenda (nome);',
  'ALTER TABLE fazenda ALTER COLUMN ativa SET DEFAULT true;',
  'ALTER TABLE fazenda ALTER COLUMN ativa DROP DEFAULT;',
  '-- comentário sem palavras destrutivas',
  'ALTER TABLE fazenda ADD COLUMN apelido text;',
].join('\n');

test('SQL aditivo do sqlx não gera achado', () => {
  assert.deepEqual(achadosSql(SQL_ADITIVO), []);
});

test('cada caso destrutivo do sqlx gera o achado com o nome do padrão', () => {
  assert.deepEqual(achadosSql('DROP TABLE fazenda;'), ['DROP TABLE']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda DROP COLUMN area_ha;'), ['DROP COLUMN']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda RENAME TO propriedade;'), ['RENAME']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda RENAME COLUMN nome TO titulo;'), ['RENAME']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ALTER COLUMN area_ha TYPE integer;'), ['ALTER COLUMN ... TYPE']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ALTER COLUMN area_ha SET DATA TYPE integer;'), ['ALTER COLUMN ... TYPE']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ALTER COLUMN area_ha SET NOT NULL;'), ['SET NOT NULL sem DEFAULT']);
});

test('PADROES_SQL examina texto cru e mascarado, sem duplicar achado', () => {
  assert.deepEqual(achadosSql('DELETE -- limpa\nFROM t;'), ['DELETE FROM']);
  assert.deepEqual(achadosSql('DELETE /* x */ FROM t;'), ['DELETE FROM']);
  assert.deepEqual(achadosSql('ALTER TABLE t ALTER COLUMN a -- motivo\n TYPE bigint;'), ['ALTER COLUMN ... TYPE']);
  assert.deepEqual(achadosSql('ALTER TABLE t ALTER COLUMN "nome da coluna" TYPE int;'), ['ALTER COLUMN ... TYPE']);
});

test('SET NOT NULL é checado por ação: DEFAULT de outra ação não isenta', () => {
  assert.deepEqual(
    achadosSql('ALTER TABLE fazenda ALTER COLUMN ativa SET NOT NULL, ALTER COLUMN ativa SET DEFAULT true;'),
    ['SET NOT NULL sem DEFAULT'],
  );
});

test('instrução destrutiva com o marcador -- bluegreen: incompativel-por-design passa', () => {
  assert.deepEqual(achadosSql('-- bluegreen: incompativel-por-design\nALTER TABLE fazenda DROP COLUMN area_ha;'), []);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda DROP COLUMN area_ha; -- bluegreen: incompativel-por-design'), ['DROP COLUMN']);
});

test('marcador só isenta comentário que começa com ele no cabeçalho', () => {
  assert.deepEqual(achadosSql('-- motivo -- bluegreen: incompativel-por-design\nDROP TABLE t;'), ['DROP TABLE']);
  assert.deepEqual(achadosSql('-- bluegreen: incompativel-por-design aprovado\nDROP TABLE t;'), []);
});

test('marcador no fim da linha de uma instrução não vaza para a instrução seguinte', () => {
  assert.deepEqual(achadosSql('CREATE TABLE a(i int); -- bluegreen: incompativel-por-design\nDROP TABLE b;'), ['DROP TABLE']);
  assert.deepEqual(achadosSql('ALTER TABLE t DROP x -- bluegreen: incompativel-por-design\n;\nDROP TABLE b;'), ['DROP TABLE', 'DROP COLUMN']);
});

test('comentário de bloco também entra no texto cru', () => {
  assert.deepEqual(achadosSql('DROP /* c */ TABLE t;'), ['DROP TABLE']);
  assert.deepEqual(achadosSql('/* DROP TABLE t; */ CREATE TABLE a(i int);'), ['DROP TABLE']);
});

test('ponto e vírgula não isenta comentário de linha nem texto de string', () => {
  assert.deepEqual(achadosSql('-- drop; rename\nCREATE TABLE a(i int);'), ['RENAME', 'DROP']);
  assert.deepEqual(achadosSql("INSERT INTO t VALUES ('DROP TABLE x; RENAME');"), ['DROP TABLE', 'RENAME']);
  assert.deepEqual(achadosSql("INSERT INTO t VALUES ('DROP AGGREGATE a(int)');"), ['DROP']);
  assert.deepEqual(achadosSql('-- DROP AGGREGATE a(int);\nCREATE TABLE a(i int);'), ['DROP']);
});

test('DROP de coluna sem a palavra COLUMN é remoção e reprova', () => {
  assert.deepEqual(achadosSql('ALTER TABLE t DROP x;'), ['DROP COLUMN']);
  assert.deepEqual(achadosSql('ALTER TABLE t DROP IF EXISTS x;'), ['DROP COLUMN']);
  assert.deepEqual(achadosSql('ALTER TABLE t ADD COLUMN y int NULL, DROP x;'), ['DROP COLUMN']);
});

test('DROP CONSTRAINT e DROP NOT NULL são estreitamentos bloqueados; DROP DEFAULT é aditivo', () => {
  assert.deepEqual(achadosSql('ALTER TABLE t DROP CONSTRAINT c;'), ['DROP CONSTRAINT']);
  assert.deepEqual(achadosSql('ALTER TABLE t ALTER COLUMN x DROP DEFAULT;'), []);
  assert.deepEqual(achadosSql('ALTER TABLE t ALTER COLUMN x DROP NOT NULL;'), ['DROP NOT NULL']);
});

test('TRUNCATE e toda ação DROP reprovam, salvo DROP DEFAULT', () => {
  assert.deepEqual(achadosSql('TRUNCATE fazenda;'), ['TRUNCATE']);
  assert.deepEqual(achadosSql('DROP SCHEMA s CASCADE;'), ['DROP SCHEMA']);
  assert.deepEqual(achadosSql('DROP TYPE t;'), ['DROP TYPE']);
  for (const sql of [
    'DROP INDEX i;',
    'DROP VIEW v;',
    'DROP TRIGGER t ON fazenda;',
    'DROP PROCEDURE p;',
    'DROP FOREIGN TABLE t;',
    'DROP OWNED BY usuario;',
    'DROP AGGREGATE a(int);',
  ]) assert.deepEqual(achadosSql(sql), ['DROP'], sql);
  assert.deepEqual(achadosSql('ALTER TABLE t DROP CONSTRAINT c, DROP DEFAULT, DROP NOT NULL;'), ['DROP CONSTRAINT', 'DROP NOT NULL']);
});

test('migração SQL do sqlx staged: aditiva passa e destrutiva bloqueia pelo principal', () => {
  assert.equal(MIGRACAO_SQL.test('crates/banco/migrations/0002_fazenda.sql'), true);
  assert.equal(MIGRACAO_SQL.test('crates/banco/src/migracao.sql'), false);
  const repo = criarRepositorio();
  gravar(repo, 'crates/banco/migrations/0002_fazenda.sql', SQL_ADITIVO);
  adicionar(repo, ['crates/banco/migrations/0002_fazenda.sql']);
  const aditiva = rodar(repo);
  assert.equal(aditiva.status, 0, aditiva.stderr);
  gravar(repo, 'crates/banco/migrations/0002_fazenda.sql', 'ALTER TABLE fazenda DROP COLUMN area_ha;\n');
  adicionar(repo, ['crates/banco/migrations/0002_fazenda.sql']);
  const destrutiva = rodar(repo);
  assert.equal(destrutiva.status, 1);
  assert.match(destrutiva.stderr, /COMMIT BLOQUEADO: migração SQL destrutiva/);
  assert.match(destrutiva.stderr, /0002_fazenda\.sql: DROP COLUMN/);
});

test('migração SQL do sqlx staged: DROP TABLE e RENAME reprovam no arquivo; migração só aditiva passa (T0A.7)', () => {
  const casos = [
    ['DROP TABLE', 'DROP TABLE fazenda;\n', /0002_fazenda\.sql: DROP TABLE/],
    ['RENAME', 'ALTER TABLE fazenda RENAME TO propriedade;\n', /0002_fazenda\.sql: RENAME/],
  ];
  for (const [nome, sql, achado] of casos) {
    const repo = criarRepositorio();
    gravar(repo, 'crates/banco/migrations/0002_fazenda.sql', sql);
    adicionar(repo, ['crates/banco/migrations/0002_fazenda.sql']);
    const resultado = rodar(repo);
    assert.equal(resultado.status, 1, `${nome} deveria bloquear`);
    assert.match(resultado.stderr, /COMMIT BLOQUEADO: migração SQL destrutiva/, nome);
    assert.match(resultado.stderr, achado, nome);
  }
  const repo = criarRepositorio();
  gravar(repo, 'crates/banco/migrations/0002_fazenda.sql', SQL_ADITIVO);
  adicionar(repo, ['crates/banco/migrations/0002_fazenda.sql']);
  const aditiva = rodar(repo);
  assert.equal(aditiva.status, 0, aditiva.stderr);
});

test('migração SQL já existente modificada, apagada ou renomeada bloqueia', () => {
  const casos = [
    ['modificada', (repo) => {
      gravar(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE base (id integer);\n');
      adicionar(repo, ['crates/banco/migrations/0001_base.sql']);
      commitar(repo, 'base');
      gravar(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE base (id integer, nome text);\n');
      adicionar(repo, ['crates/banco/migrations/0001_base.sql']);
    }],
    ['apagada', (repo) => {
      gravar(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE base (id integer);\n');
      adicionar(repo, ['crates/banco/migrations/0001_base.sql']);
      commitar(repo, 'base');
      execFileSync('git', ['rm', '-q', 'crates/banco/migrations/0001_base.sql'], { cwd: repo });
    }],
    ['renomeada', (repo) => {
      gravar(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE base (id integer);\n');
      adicionar(repo, ['crates/banco/migrations/0001_base.sql']);
      commitar(repo, 'base');
      execFileSync('git', ['mv', 'crates/banco/migrations/0001_base.sql', 'crates/banco/migrations/0002_base.sql'], { cwd: repo });
    }],
  ];
  for (const [nome, preparar] of casos) {
    const repo = criarRepositorio();
    try {
      preparar(repo);
      const resultado = rodar(repo);
      assert.equal(resultado.status, 1, `${nome}: ${resultado.stderr}`);
      if (nome === 'modificada') {
        assert.match(resultado.stderr, /edição de migração SQL sem prova conclusiva/);
      } else {
        assert.match(resultado.stderr, /migração SQL foi apagada ou renomeada/);
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }
});

// Coluna nova obrigatória sem DEFAULT quebra a versão no ar: reprova. Com DEFAULT, ou nula, passa.
test('ADD COLUMN NOT NULL sem DEFAULT na mesma instrução é recusado', () => {
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ADD COLUMN area_ha numeric NOT NULL;'), ['ADD COLUMN NOT NULL sem DEFAULT']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ADD area_ha numeric NOT NULL;'), ['ADD COLUMN NOT NULL sem DEFAULT']);
});

test('ADD COLUMN NOT NULL com DEFAULT na mesma instrução passa', () => {
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ADD COLUMN ativa boolean NOT NULL DEFAULT true;'), []);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ADD COLUMN area_ha numeric NULL;'), []);
});

test('DEFAULT NULL não torna ADD COLUMN NOT NULL aditivo; DEFAULT só em comentário também não', () => {
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ADD COLUMN ativa boolean NOT NULL DEFAULT NULL;'), ['ADD COLUMN NOT NULL sem DEFAULT']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ADD COLUMN ativa boolean NOT NULL -- DEFAULT true\n;'), ['ADD COLUMN NOT NULL sem DEFAULT']);
});

test('ADD COLUMN NOT NULL com identificador entre aspas é reconhecido como coluna', () => {
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ADD "nome novo" text NOT NULL;'), ['ADD COLUMN NOT NULL sem DEFAULT']);
});

test('PRIMARY KEY em coluna adicionada conta como não nula sem DEFAULT', () => {
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ADD COLUMN codigo integer PRIMARY KEY;'), ['ADD COLUMN NOT NULL sem DEFAULT']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ADD COLUMN codigo integer PRIMARY KEY DEFAULT 0;'), []);
});

test('ADD COLUMN NOT NULL aceita tabela qualificada com partes entre aspas', () => {
  for (const tabela of ['public."fazenda"', '"public"."fazenda"']) {
    assert.deepEqual(
      achadosSql(`ALTER TABLE ${tabela} ADD COLUMN c int NOT NULL;`),
      ['ADD COLUMN NOT NULL sem DEFAULT'],
      tabela,
    );
  }
});

test('DEFAULT de uma ação não isenta NOT NULL sem DEFAULT de outra ação da mesma instrução', () => {
  assert.deepEqual(
    achadosSql('ALTER TABLE fazenda ADD COLUMN a int NOT NULL DEFAULT 1, ADD COLUMN b int NOT NULL;'),
    ['ADD COLUMN NOT NULL sem DEFAULT'],
  );
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ADD COLUMN a numeric(10,2) NOT NULL DEFAULT 0, ADD COLUMN b int NULL;'), []);
});

test('ADD CONSTRAINT com NOT NULL dentro não é coluna nova e passa', () => {
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ADD CONSTRAINT fazenda_area CHECK (area_ha IS NOT NULL);'), []);
});

test('CREATE TABLE com NOT NULL é tabela nova e passa', () => {
  assert.deepEqual(achadosSql('CREATE TABLE talhao (id bigint NOT NULL PRIMARY KEY);'), []);
});

test('ADD COLUMN NOT NULL sem DEFAULT staged bloqueia pelo principal', () => {
  const repo = criarRepositorio();
  gravar(repo, 'crates/banco/migrations/0003_area.sql', 'ALTER TABLE fazenda ADD COLUMN area_ha numeric NOT NULL;\n');
  adicionar(repo, ['crates/banco/migrations/0003_area.sql']);
  const resultado = rodar(repo);
  assert.equal(resultado.status, 1);
  assert.match(resultado.stderr, /0003_area\.sql: ADD COLUMN NOT NULL sem DEFAULT/);
});

test('stage compara com o merge-base e ignora migração que só mudou na base divergente', () => {
  const repo = criarRepositorio();
  try {
    gravar(repo, 'LEIAME.md', 'base\n');
    gravar(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE base (id integer);\n');
    adicionar(repo, ['LEIAME.md', 'crates/banco/migrations/0001_base.sql']);
    commitar(repo, 'base comum');
    execFileSync('git', ['branch', 'feat'], { cwd: repo });
    gravar(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE base (id integer, nome text);\n');
    adicionar(repo, ['crates/banco/migrations/0001_base.sql']);
    commitar(repo, 'mudança só na base');
    execFileSync('git', ['update-ref', 'refs/remotes/origin/dev', 'HEAD'], { cwd: repo });
    execFileSync('git', ['switch', '-q', 'feat'], { cwd: repo });
    gravar(repo, 'LEIAME.md', 'base\nfeat\n');
    adicionar(repo, ['LEIAME.md']);
    assert.equal(rodar(repo).status, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// Revisão: o marcador isenta a instrução em que aparece; em linha própria entre instruções, isenta a seguinte; `;` zera.
test('marcador em linha própria no meio de instrução isenta a instrução corrente, não a seguinte', () => {
  assert.deepEqual(
    achadosSql('ALTER TABLE t\n-- bluegreen: incompativel-por-design\nADD COLUMN y int NULL;\nDROP TABLE b;'),
    ['DROP TABLE'],
  );
  assert.deepEqual(
    achadosSql('ALTER TABLE t\n-- bluegreen: incompativel-por-design\nDROP COLUMN x;\nDROP TABLE b;'),
    ['DROP TABLE', 'DROP COLUMN'],
  );
});

test('marcador entre instruções isenta a próxima, e um ; no meio zera a marcação pendente', () => {
  assert.deepEqual(achadosSql('CREATE TABLE a(i int);\n-- bluegreen: incompativel-por-design\nDROP TABLE b;'), ['DROP TABLE']);
  assert.deepEqual(achadosSql('-- bluegreen: incompativel-por-design\n;\nDROP TABLE b;'), []);
});

// Revisão: identificador entre aspas duplas é tratado como string para o analisador (não vira comentário nem parte do prefixo).
test('identificador entre aspas duplas não quebra o prefixo e palavra destrutiva continua acusada', () => {
  assert.deepEqual(achadosSql('ALTER TABLE "a b" DROP x;'), ['DROP COLUMN']);
  assert.deepEqual(achadosSql('ALTER TABLE t ADD COLUMN "--x" int; DROP TABLE z;'), ['DROP TABLE']);
  assert.deepEqual(achadosSql('CREATE TABLE "DROP AGGREGATE" (id int);'), ['DROP']);
  assert.deepEqual(achadosSql('CREATE TABLE t ("rename" int, "truncate" int);'), ['TRUNCATE', 'RENAME']);
});

// Revisão: remoção de função, view materializada e sequência, e apagar linhas, quebram a versão no ar ou apagam dado.
test('DROP FUNCTION, DROP MATERIALIZED VIEW, DROP SEQUENCE, DROP VIEW e DELETE FROM reprovam', () => {
  assert.deepEqual(achadosSql('DROP FUNCTION f();'), ['DROP FUNCTION']);
  assert.deepEqual(achadosSql('DROP MATERIALIZED VIEW mv;'), ['DROP MATERIALIZED VIEW']);
  assert.deepEqual(achadosSql('DROP SEQUENCE s;'), ['DROP SEQUENCE']);
  assert.deepEqual(achadosSql('DELETE FROM fazenda;'), ['DELETE FROM']);
  assert.deepEqual(achadosSql('DROP VIEW v;'), ['DROP']);
});

// Revisão: qualquer DROP fora das exceções de ALTER TABLE reprova, inclusive em ação que não começa por DROP e em corpo $$.
test('DROP em ação que não começa por DROP reprova (DROP IDENTITY, DROP EXPRESSION)', () => {
  assert.deepEqual(achadosSql('ALTER TABLE t ALTER COLUMN id DROP IDENTITY;'), ['DROP COLUMN']);
  assert.deepEqual(achadosSql('ALTER TABLE t ALTER COLUMN x DROP EXPRESSION;'), ['DROP COLUMN']);
  assert.deepEqual(achadosSql('ALTER TABLE t ALTER COLUMN x DROP DEFAULT, ALTER COLUMN y DROP IDENTITY;'), ['DROP COLUMN']);
});

test('DROP em ALTER de outro objeto (TYPE, FOREIGN TABLE) reprova', () => {
  assert.deepEqual(achadosSql('ALTER TYPE x DROP ATTRIBUTE a;'), ['DROP']);
  assert.deepEqual(achadosSql('ALTER FOREIGN TABLE t DROP x;'), ['DROP']);
});

test('DROP dentro de corpo $$ reprova (DO $$ ... $$)', () => {
  assert.deepEqual(achadosSql('DO $$ BEGIN DROP VIEW v; END $$;'), ['DROP']);
  assert.deepEqual(achadosSql('DO $$ BEGIN ALTER TABLE t DROP x; END $$;'), ['DROP COLUMN']);
});

test('achado SQL cita a linha da primeira ocorrência', () => {
  assert.deepEqual(achadosSqlComLinha('CREATE TABLE a (id int);\n\nDROP TABLE b;'), [{ nome: 'DROP TABLE', linha: 3 }]);
});

test('DROP em comentário e identificador entre aspas reprova pelo texto cru', () => {
  assert.deepEqual(achadosSql('CREATE TABLE "DROP" (id int);'), ['DROP']);
  assert.deepEqual(achadosSql('-- DROP VIEW v;\nCREATE TABLE a (i int);'), ['DROP']);
});

test('aspa dupla em string ou comentário não esconde DROP seguinte', () => {
  assert.deepEqual(achadosSql(`INSERT INTO t VALUES ('"'); DROP VIEW v;`), ['DROP']);
  assert.deepEqual(achadosSql(`-- cano de 5"\nDROP INDEX i;`), ['DROP']);
  assert.deepEqual(achadosSql(`-- comentário com aspa, DO $$ BEGIN EXECUTE 'DROP TABLE x'; END $$;`), ['DROP TABLE']);
  assert.deepEqual(achadosSql(`-- comentário com aspa\nDO $$ BEGIN EXECUTE \\x27DROP TABLE x\\x27; END $$;\n-- comentário com aspa`), ['DROP TABLE']);
  assert.deepEqual(achadosSql(`-- comentário com aspa\nDO $$ BEGIN EXECUTE \\x27TRUNCATE fazenda\\x27; END $$;\n-- comentário com aspa`), ['TRUNCATE']);
  assert.deepEqual(achadosSql(`\\x27"\\x27 DROP VIEW v; \\x27"\\x27`), ['DROP']);
  assert.deepEqual(achadosSql('/* a /* b */ " */ DROP VIEW v;'), ['DROP']);
  assert.deepEqual(achadosSql(`-- comentário com aspa\nDROP INDEX i;`), ['DROP']);
});

test('ALTER POLICY USING true é bloqueado junto da política equivalente', () => {
  assert.deepEqual(achadosSql('ALTER POLICY p ON t USING (true);'), ['ALTER POLICY USING (true)']);
});

test('política RLS irrestrita e session_replication_role replica são bloqueadas', () => {
  assert.deepEqual(achadosSql('CREATE POLICY p ON tenant USING (true);'), ['CREATE POLICY USING (true)']);
  assert.deepEqual(achadosSql('CREATE POLICY p ON tenant WITH CHECK (true);'), ['CREATE POLICY WITH CHECK (true)']);
  assert.deepEqual(achadosSql('SET session_replication_role = replica;'), ['SET session_replication_role = replica']);
  assert.deepEqual(achadosSql('CREATE POLICY p ON tenant USING (tenant_id = current_setting(\'app.tenant\')::int);'), []);
});

test('comentários de bloco SQL aninhados não escondem DROP executável', () => {
  assert.deepEqual(achadosSql('/* externo /* interno */ -- */ DROP /* separador */ TABLE fazenda;'), ['DROP TABLE']);
  assert.deepEqual(achadosSql('/* externo /* interno */ DROP TABLE fazenda;'), ['SQL não analisável: string sem fechamento', 'DROP TABLE']);
});

// Revisão (spec 019): E-string (`E'...'`) escapa aspa por barra; string sem fechamento falha fechada.
test('E-string com aspa escapada por barra não engole o DROP seguinte', () => {
  assert.deepEqual(achadosSql("INSERT INTO t VALUES (E'\\''); DROP TABLE x;"), ['DROP TABLE']);
});

test('string comum com barra não é E-string: a aspa fecha e o DROP seguinte é lido', () => {
  assert.deepEqual(achadosSql("SELECT 'a\\'; DROP TABLE x;"), ['DROP TABLE']);
});

test('string sem fechamento é achado de não analisável (falha fechada)', () => {
  assert.deepEqual(achadosSql("SELECT 'abc"), ['SQL não analisável: string sem fechamento']);
  assert.deepEqual(achadosSql("SELECT 'abc''"), ['SQL não analisável: string sem fechamento']);
});

test('comentário de bloco e aspas duplas sem fechamento também falham fechados', () => {
  assert.deepEqual(achadosSql('SELECT 1 /* DROP TABLE x;'), ['SQL não analisável: string sem fechamento', 'DROP TABLE']);
  assert.deepEqual(achadosSql('SELECT "nome; DROP TABLE x;'), ['SQL não analisável: string sem fechamento', 'DROP TABLE']);
});

test('DROP EXTENSION, DROP DOMAIN, DROP ROLE e DROP DATABASE reprovam', () => {
  assert.deepEqual(achadosSql('DROP EXTENSION postgis;'), ['DROP EXTENSION']);
  assert.deepEqual(achadosSql('DROP DOMAIN dominio;'), ['DROP DOMAIN']);
  assert.deepEqual(achadosSql('DROP ROLE operador;'), ['DROP ROLE']);
  assert.deepEqual(achadosSql('DROP DATABASE dados;'), ['DROP DATABASE']);
});

// Revisão (spec 019, AGENTS.md §Código): o projeto depende de RLS, então tirar a política ou desligar o RLS reprova.
test('DROP POLICY, DISABLE ROW LEVEL SECURITY e NO FORCE ROW LEVEL SECURITY reprovam', () => {
  assert.deepEqual(achadosSql('DROP POLICY p_leitura ON fazenda;'), ['DROP POLICY']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda DISABLE ROW LEVEL SECURITY;'), ['DISABLE ROW LEVEL SECURITY']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda NO FORCE ROW LEVEL SECURITY;'), ['NO FORCE ROW LEVEL SECURITY']);
});

test('DISABLE TRIGGER, DISABLE RULE e NO FORCE reprovam', () => {
  assert.deepEqual(achadosSql('ALTER TABLE fazenda DISABLE TRIGGER confere;'), ['DISABLE TRIGGER']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda DISABLE RULE regra;'), ['DISABLE RULE']);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda NO FORCE;'), ['NO FORCE']);
});

test('ENABLE e FORCE ROW LEVEL SECURITY passam, mas política irrestrita reprova', () => {
  assert.deepEqual(achadosSql('ALTER TABLE fazenda ENABLE ROW LEVEL SECURITY;'), []);
  assert.deepEqual(achadosSql('ALTER TABLE fazenda FORCE ROW LEVEL SECURITY;'), []);
  assert.deepEqual(achadosSql('CREATE POLICY p_leitura ON fazenda FOR SELECT USING (tenant_id = current_user);'), []);
});

// Modo de base (uso do CI, sem stage): lê `base...HEAD` e o conteúdo de HEAD. Só SQL; python segue no pré-commit.
function commitarArquivo(repo, caminho, conteudo, mensagem) {
  gravar(repo, caminho, conteudo);
  adicionar(repo, [caminho]);
  commitar(repo, mensagem);
}

function rodarComBase(repo, base, ambiente = {}) {
  return spawnSync(process.execPath, [SCRIPT, base], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, ...ambiente },
  });
}

function ambienteGh(repo, saida) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-migracao-'));
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nprintf '%s' '${saida}'\n`, 'utf8');
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  return { PATH: `${bin}:${process.env.PATH}` };
}

function sha(repo) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
}

test('modo de base: SQL destrutivo de base...HEAD reprova; aditivo passa; o stage não conta', () => {
  const repo = criarRepositorio();
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE fazenda (id bigint);\n', 'base');
  execFileSync('git', ['branch', 'origem'], { cwd: repo });
  commitarArquivo(repo, 'crates/banco/migrations/0002_fazenda.sql', 'ALTER TABLE fazenda DROP COLUMN area_ha;\n', 'destrutiva');
  const destrutiva = rodarComBase(repo, 'origem');
  assert.equal(destrutiva.status, 1);
  assert.match(destrutiva.stderr, /0002_fazenda\.sql: DROP COLUMN/);

  execFileSync('git', ['reset', '-q', '--hard', 'origem'], { cwd: repo });
  commitarArquivo(repo, 'crates/banco/migrations/0002_fazenda.sql', 'ALTER TABLE fazenda ADD COLUMN area_ha numeric NULL;\n', 'aditiva');
  assert.equal(rodarComBase(repo, 'origem').status, 0);

  // Stage destrutivo, sem commit: o modo de base lê HEAD e não o vê.
  gravar(repo, 'crates/banco/migrations/0003_stage.sql', 'DROP TABLE x;\n');
  adicionar(repo, ['crates/banco/migrations/0003_stage.sql']);
  assert.equal(rodarComBase(repo, 'origem').status, 0);
});

test('modo de base: base inexistente falha fechada (rc diferente de 0)', () => {
  const repo = criarRepositorio();
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int);\n', 'base');
  assert.notEqual(rodarComBase(repo, 'nao-existe').status, 0);
});

test('modo staged compara migração nova ainda não mesclada com a base, não com HEAD', () => {
  const repo = criarRepositorio();
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int);\n', 'base');
  execFileSync('git', ['branch', 'origin/dev'], { cwd: repo });
  commitarArquivo(repo, 'crates/banco/migrations/0002_nova.sql', 'CREATE TABLE b (i int);\n', 'nova');
  gravar(repo, 'crates/banco/migrations/0002_nova.sql', 'CREATE TABLE b (i int, nome text);\n');
  adicionar(repo, ['crates/banco/migrations/0002_nova.sql']);
  const resultado = spawnSync(process.execPath, [SCRIPT], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, PHATI_BASE: 'origin/dev' },
  });
  assert.equal(resultado.status, 0, resultado.stderr);
});

test('modo de base libera edição SQL aditiva quando a migração não existe no SHA deployado', () => {
  const repo = criarRepositorio();
  commitarArquivo(repo, 'LEIAME.md', 'deploy\n', 'deploy efetivo');
  const deploy = sha(repo);
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int);\n', 'base');
  execFileSync('git', ['branch', 'origem'], { cwd: repo });
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int, nome text);\n', 'edição aditiva');
  const resultado = rodarComBase(repo, 'origem', ambienteGh(repo, `[{"headSha":"${deploy}"}]`));
  assert.equal(resultado.status, 0, resultado.stderr);
});

test('modo de base bloqueia edição SQL de migração potencialmente aplicada', () => {
  const repo = criarRepositorio();
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int);\n', 'deploy efetivo');
  const deploy = sha(repo);
  execFileSync('git', ['branch', 'origem'], { cwd: repo });
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int, nome text);\n', 'edição aditiva');
  const resultado = rodarComBase(repo, 'origem', ambienteGh(repo, `[{"headSha":"${deploy}"}]`));
  assert.equal(resultado.status, 1);
  assert.match(resultado.stderr, /potencialmente aplicado/);
});

test('modo de base bloqueia edição SQL sem evidência conclusiva de deploy', () => {
  const repo = criarRepositorio();
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int);\n', 'base');
  execFileSync('git', ['branch', 'origem'], { cwd: repo });
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int, nome text);\n', 'edição aditiva');
  const resultado = rodarComBase(repo, 'origem', ambienteGh(repo, '[]'));
  assert.equal(resultado.status, 1);
  assert.match(resultado.stderr, /estado indeterminado/);
});

test('modo de base mantém bloqueio destrutivo mesmo com prova de ausência no deploy', () => {
  const repo = criarRepositorio();
  commitarArquivo(repo, 'LEIAME.md', 'deploy\n', 'deploy efetivo');
  const deploy = sha(repo);
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int);\n', 'base');
  execFileSync('git', ['branch', 'origem'], { cwd: repo });
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int);\nDROP TABLE b;\n', 'destrutiva');
  const resultado = rodarComBase(repo, 'origem', ambienteGh(repo, `[{"headSha":"${deploy}"}]`));
  assert.equal(resultado.status, 1);
  assert.match(resultado.stderr, /DROP TABLE/);
});

test('modo de base mantém bloqueio de apagar SQL mesmo ausente no deploy', () => {
  const repo = criarRepositorio();
  commitarArquivo(repo, 'LEIAME.md', 'deploy\n', 'deploy efetivo');
  const deploy = sha(repo);
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int);\n', 'base');
  assert.notEqual(
    spawnSync('git', ['cat-file', '-e', `${deploy}:crates/banco/migrations/0001_base.sql`], { cwd: repo }).status,
    0,
    'o SHA do deploy não pode conter a migração',
  );
  execFileSync('git', ['branch', 'origem'], { cwd: repo });
  execFileSync('git', ['rm', '-q', 'crates/banco/migrations/0001_base.sql'], { cwd: repo });
  commitar(repo, 'apagada');
  const resultado = rodarComBase(repo, 'origem', ambienteGh(repo, `[{"headSha":"${deploy}"}]`));
  assert.equal(resultado.status, 1);
  assert.match(resultado.stderr, /apagada ou renomeada/);
});

test('modo de base bloqueia edição SQL quando o SHA do deploy não é objeto válido neste clone', () => {
  const repo = criarRepositorio();
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int);\n', 'base');
  execFileSync('git', ['branch', 'origem'], { cwd: repo });
  commitarArquivo(repo, 'crates/banco/migrations/0001_base.sql', 'CREATE TABLE a (i int, nome text);\n', 'edição aditiva');
  const resultado = rodarComBase(repo, 'origem', ambienteGh(repo, `[{"headSha":"${'0'.repeat(40)}"}]`));
  assert.equal(resultado.status, 1);
  assert.match(resultado.stderr, /estado indeterminado/);
});
