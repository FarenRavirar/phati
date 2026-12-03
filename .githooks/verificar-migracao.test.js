'use strict';
// Suíte do verificar-migracao. Roda com: npm run testes:node -- --filter=@phati/githooks

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ehMigracao, decidir, principal } = require('./verificar-migracao.js');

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
