#!/usr/bin/env node
// Suíte do lembrete-migracao. Roda só este arquivo com: node --test .claude/hooks/lembrete-migracao.test.js
// O hook acha a raiz por `__dirname`, então cada teste copia o hook para um repositório temporário com
// `servidor/comum/` e migrações de exemplo, e roda a cópia (o resultado não depende das migrações reais).

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  analisar, interpretar, mensagemSpec, shaDeployado, conferirDeploy, migracaoAnterior, MIGRACAO, SPEC,
} = require('./lembrete-migracao.js');

const HOOKS = __dirname;
const SERVIDOR_REAL = path.resolve(__dirname, '..', '..', 'servidor', 'comum');

const ADITIVA = "migrations.AddField(model_name='a', name='b', field=models.TextField(null=True))";
const REMOCAO = "migrations.RemoveField(model_name='a', name='b')";

function fonte(operacao) {
  return `from django.db import migrations, models\n\nclass Migration(migrations.Migration):\n    operations = [\n        ${operacao},\n    ]\n`;
}

function montarRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lembrete-migracao-'));
  fs.mkdirSync(path.join(repo, '.claude', 'hooks'), { recursive: true });
  for (const nome of ['lembrete-migracao.js', 'ler-payload.js']) {
    fs.copyFileSync(path.join(HOOKS, nome), path.join(repo, '.claude', 'hooks', nome));
  }
  fs.mkdirSync(path.join(repo, 'servidor', 'comum'), { recursive: true });
  for (const nome of ['__init__.py', 'compat_migracao.py']) {
    fs.copyFileSync(path.join(SERVIDOR_REAL, nome), path.join(repo, 'servidor', 'comum', nome));
  }
  return repo;
}

function gravar(repo, caminho, conteudo) {
  const destino = path.join(repo, caminho);
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  fs.writeFileSync(destino, conteudo, 'utf8');
  return destino;
}

function rodar(repo, entrada) {
  const processo = spawnSync(process.execPath, [path.join(repo, '.claude', 'hooks', 'lembrete-migracao.js')], {
    input: JSON.stringify(entrada),
    encoding: 'utf8',
  });
  assert.equal(processo.status, 0, processo.stderr);
  assert.doesNotMatch(processo.stdout, /permissionDecision|"decision"/, 'o lembrete nunca nega nem bloqueia');
  const saida = processo.stdout.trim();
  return saida ? JSON.parse(saida).hookSpecificOutput.additionalContext : null;
}

test('reconhece migração de app e caminho de spec, inclusive pelo caminho real em phati-specs', () => {
  assert.match('servidor/catalogo/migrations/0003_tipo.py', MIGRACAO);
  assert.doesNotMatch('servidor/catalogo/migrations/__init__.py', MIGRACAO);
  assert.doesNotMatch('servidor/catalogo/models.py', MIGRACAO);
  assert.match('specs/014-catalogo/spec.md', SPEC);
  assert.match('/home/ubuntu/phati-specs/specs/014-catalogo/plan.md', SPEC);
  assert.doesNotMatch('specs/014-catalogo/README.md', SPEC);
  assert.doesNotMatch('specs/backlog.md', SPEC);
});

test('Edit em migração aditiva injeta "compatível" e não nega', () => {
  const repo = montarRepo();
  const arquivo = gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  const texto = rodar(repo, { tool_name: 'Edit', tool_input: { file_path: arquivo } });
  assert.match(texto, /compatível com a versão no ar \(verificador rc 0\)/);
});

test('Write em migração reprovada injeta a linha e a instrução de torná-la aditiva', () => {
  const repo = montarRepo();
  const arquivo = gravar(repo, 'servidor/app/migrations/0002_b.py', fonte(REMOCAO));
  const texto = rodar(repo, { tool_name: 'Write', tool_input: { file_path: arquivo } });
  assert.match(texto, /REPROVADA pelo verificador \(rc 1\)/);
  assert.match(texto, /RemoveField: remove coluna/);
  assert.match(texto, /Torne-a aditiva/);
});

test('migração marcada com rc 3 injeta o aviso de parada do site e aprovação', () => {
  const repo = montarRepo();
  const marcada = fonte(REMOCAO).replace('class Migration', '# bluegreen: incompativel-por-design\nclass Migration');
  const arquivo = gravar(repo, 'servidor/app/migrations/0003_c.py', marcada);
  const texto = rodar(repo, { tool_name: 'Edit', tool_input: { file_path: arquivo } });
  assert.match(texto, /exige parada do site e aprovação do mantenedor/);
});

test('arquivo que não é migração nem spec não injeta nada', () => {
  const repo = montarRepo();
  const arquivo = gravar(repo, 'servidor/app/models.py', 'x = 1\n');
  assert.equal(rodar(repo, { tool_name: 'Edit', tool_input: { file_path: arquivo } }), null);
});

test('migração fora de servidor/ não é verificada', () => {
  const repo = montarRepo();
  const arquivo = gravar(repo, 'outro/app/migrations/0001_a.py', fonte(REMOCAO));
  assert.equal(rodar(repo, { tool_name: 'Edit', tool_input: { file_path: arquivo } }), null);
});

test('spec que cita migração injeta o lembrete de aditiva', () => {
  const repo = montarRepo();
  const arquivo = gravar(repo, 'specs/014-catalogo/spec.md', 'Requisito: criar a tabela de tipos.\n');
  const texto = rodar(repo, { tool_name: 'Edit', tool_input: { file_path: arquivo, new_string: 'A migração adiciona a coluna x.' } });
  assert.match(texto, /Mudança de esquema citada/);
  assert.match(texto, /toda mudança de esquema é aditiva/);
});

test('spec que cita só "migrações" injeta o lembrete de aditiva', () => {
  const repo = montarRepo();
  const arquivo = gravar(repo, 'specs/014-catalogo/spec.md', 'As migrações organizam o banco.\n');
  const texto = rodar(repo, { tool_name: 'Write', tool_input: { file_path: arquivo, content: 'As migrações organizam o banco.\n' } });
  assert.match(texto, /Mudança de esquema citada/);
  assert.match(texto, /toda mudança de esquema é aditiva/);
});

test('spec que cita só "migração" injeta o lembrete de aditiva', () => {
  const repo = montarRepo();
  const arquivo = gravar(repo, 'specs/014-catalogo/spec.md', 'A migração organiza o banco.\n');
  const texto = rodar(repo, { tool_name: 'Write', tool_input: { file_path: arquivo, content: 'A migração organiza o banco.\n' } });
  assert.match(texto, /Mudança de esquema citada/);
  assert.match(texto, /toda mudança de esquema é aditiva/);
});

test('spec que não cita esquema não injeta nada', () => {
  const repo = montarRepo();
  const arquivo = gravar(repo, 'specs/014-catalogo/spec.md', 'Requisito: o usuário vê o mapa.\n');
  assert.equal(rodar(repo, { tool_name: 'Write', tool_input: { file_path: arquivo, content: 'Requisito: o usuário vê o mapa.\n' } }), null);
});

test('plan.md que cita coluna sem a seção de compatibilidade avisa a falta; com a seção, não avisa', () => {
  const repo = montarRepo();
  const sem = 'Plano: adiciona a coluna nova.\n';
  const com = `${sem}\n${'## Compatibilidade da migração com a versão no ar'}\nResultado do verificador: rc 0.\n`;
  const arquivo = gravar(repo, 'specs/014-catalogo/plan.md', sem);
  assert.match(rodar(repo, { tool_name: 'Write', tool_input: { file_path: arquivo, content: sem } }), /não tem a seção/);
  assert.doesNotMatch(mensagemSpec('specs/014-catalogo/plan.md', com) || '', /não tem a seção/);
});

test('makemigrations sem --check injeta o lembrete e o comando do verificador', () => {
  const repo = montarRepo();
  gravar(repo, 'servidor/app/migrations/0001_nova.py', fonte(ADITIVA));
  const texto = rodar(repo, { tool_name: 'Bash', tool_input: { command: 'rtk python manage.py makemigrations app' } });
  assert.match(texto, /makemigrations rodou/);
  assert.match(texto, /python3 -m comum\.compat_migracao app\/migrations\/0001_nova\.py/);
});

test('makemigrations --check e --dry-run não injetam nada; outro comando também não', () => {
  const repo = montarRepo();
  assert.equal(rodar(repo, { tool_name: 'Bash', tool_input: { command: 'python manage.py makemigrations --check --dry-run' } }), null);
  assert.equal(rodar(repo, { tool_name: 'Bash', tool_input: { command: 'python manage.py makemigrations --dry-run' } }), null);
  assert.equal(rodar(repo, { tool_name: 'Bash', tool_input: { command: 'ls servidor' } }), null);
});

test('payload inválido ou vazio sai 0 em silêncio', () => {
  const repo = montarRepo();
  const processo = spawnSync(process.execPath, [path.join(repo, '.claude', 'hooks', 'lembrete-migracao.js')], {
    input: 'isto não é json', encoding: 'utf8',
  });
  assert.equal(processo.status, 0);
  assert.equal(processo.stdout, '');
});

test('analisar sem tool_input e com ferramenta fora da lista devolve null', () => {
  assert.equal(analisar({ tool_name: 'Read' }), null);
  assert.equal(analisar({ tool_name: 'Edit' }), null);
});

test('interpretar: rc 0, 1, 2, 3 e rc ausente têm texto próprio e nunca nega', () => {
  assert.match(interpretar(0), /compatível/);
  assert.match(interpretar(1, 'REPROVADA x'), /REPROVADA/);
  assert.match(interpretar(2, 'ERRO x'), /rc 2/);
  assert.match(interpretar(3, 'FORA_DO_FLUXO x'), /incompativel-por-design/);
  assert.match(interpretar(null, 'ENOENT'), /não rodou/);
});

function depsDoRepo(repo, extra = {}) {
  return { raiz: repo, servidor: path.join(repo, 'servidor'), ...extra };
}

test('shaDeployado lê o headSha do último run success e devolve null quando gh falha, volta vazio ou vem inválido', () => {
  assert.equal(shaDeployado(() => ({ ok: true, stdout: '[{"headSha":"abc123"}]' })), 'abc123');
  assert.equal(shaDeployado(() => ({ ok: false, stdout: '' })), null);
  assert.equal(shaDeployado(() => ({ ok: true, stdout: '[]' })), null);
  assert.equal(shaDeployado(() => ({ ok: true, stdout: '[{}]' })), null);
  assert.equal(shaDeployado(() => ({ ok: true, stdout: 'não é json' })), null);
});

test('conferirDeploy: deployada, não deployada e indeterminado (sem SHA, SHA ausente no clone)', () => {
  const shaDeploy = () => 'sha-ativo';
  assert.equal(conferirDeploy('servidor/app/migrations/0001_a.py', {
    shaDeployado: shaDeploy, shaExiste: () => true, contemNoSha: () => true,
  }).estado, 'deployada');
  assert.equal(conferirDeploy('servidor/app/migrations/0001_a.py', {
    shaDeployado: shaDeploy, shaExiste: () => true, contemNoSha: () => false,
  }).estado, 'nao_deployada');
  assert.equal(conferirDeploy('servidor/app/migrations/0001_a.py', { shaDeployado: () => null }).estado, 'indeterminado');
  const ausente = conferirDeploy('servidor/app/migrations/0001_a.py', { shaDeployado: shaDeploy, shaExiste: () => false });
  assert.equal(ausente.estado, 'indeterminado');
  assert.match(ausente.motivo, /não existe neste clone/);
});

// Regressão: falha ao ler a árvore do SHA (objeto ausente ou erro do git) não é prova de ausência.
test('conferirDeploy: objeto ausente ou erro do git ao ler a árvore é indeterminado, nunca nao_deployada', () => {
  const repo = montarRepo();
  spawnSync('git', ['-C', repo, 'init', '-q'], { encoding: 'utf8' });
  const semObjeto = conferirDeploy('servidor/app/migrations/0001_a.py', {
    raiz: repo,
    shaDeployado: () => '0'.repeat(40),
    shaExiste: () => true,
  });
  assert.equal(semObjeto.estado, 'indeterminado');
  assert.match(semObjeto.motivo, /árvore/);
  const erroGit = conferirDeploy('servidor/app/migrations/0001_a.py', {
    raiz: repo,
    shaDeployado: () => 'sha-ativo',
    shaExiste: () => true,
    rodarComando: () => ({ ok: false, status: 128, stdout: '', stderr: 'fatal: not a tree object' }),
  });
  assert.equal(erroGit.estado, 'indeterminado');
  assert.match(erroGit.motivo, /árvore/);
});

test('migracaoAnterior devolve a migração imediatamente anterior pela ordem numérica', () => {
  const repo = montarRepo();
  const pasta = path.join('servidor', 'app', 'migrations');
  const anteriores = ['0001_a.py', '0002_b.py', '0010_c.py'].map((nome) => gravar(repo, path.join(pasta, nome), fonte(ADITIVA)));
  assert.equal(migracaoAnterior(anteriores[1]), anteriores[0]);
  assert.equal(migracaoAnterior(anteriores[2]), anteriores[1]);
  assert.equal(migracaoAnterior(anteriores[0]), null);
});

// Regressão: migração de outro repositório (worktree fora da raiz do hook) era lida como caminho absoluto no
// `git cat-file`, e a migração já deployada aparecia como não deployada. A conferência tem de usar o repositório da migração.
test('migração de worktree fora da raiz do hook é conferida no próprio repositório (regressão)', () => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'lembrete-worktree-'));
  const git = (...argumentos) => spawnSync('git', ['-C', worktree, ...argumentos], { encoding: 'utf8' });
  assert.equal(git('init', '-q').status, 0);
  fs.mkdirSync(path.join(worktree, 'servidor', 'comum'), { recursive: true });
  for (const nome of ['__init__.py', 'compat_migracao.py']) {
    fs.copyFileSync(path.join(SERVIDOR_REAL, nome), path.join(worktree, 'servidor', 'comum', nome));
  }
  const anterior = gravar(worktree, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  gravar(worktree, 'servidor/app/migrations/0002_b.py', fonte(ADITIVA));
  git('add', '-A');
  assert.equal(git('-c', 'user.email=t@t.t', '-c', 'user.name=t', 'commit', '-q', '-m', 'deploy').status, 0);
  const sha = git('rev-parse', 'HEAD').stdout.trim();
  assert.match(sha, /^[0-9a-f]{40}$/);
  const deps = { shaDeployado: () => sha };
  const editada = analisar({ tool_name: 'Edit', tool_input: { file_path: anterior } }, deps);
  assert.notEqual(editada && editada.decision, 'block');
  assert.match(editada.texto, /já está no deploy ativo/);
  // Migração nova (não commitada) sobre a 0002, já deployada: não bloqueia e não diz que não conferiu.
  const nova = gravar(worktree, 'servidor/app/migrations/0003_c.py', fonte(ADITIVA));
  const comNova = analisar({ tool_name: 'Edit', tool_input: { file_path: nova } }, deps);
  assert.notEqual(comNova && comNova.decision, 'block');
  assert.doesNotMatch((comNova && comNova.texto) || '', /Não conferi/);
});

test('migração nova com a anterior não deployada bloqueia mandando apagar a nova e editar a anterior', () => {
  const repo = montarRepo();
  gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  const nova = gravar(repo, 'servidor/app/migrations/0002_b.py', fonte(ADITIVA));
  const resultado = analisar(
    { tool_name: 'Edit', tool_input: { file_path: nova } },
    depsDoRepo(repo, { rastreado: false, conferirDeploy: () => ({ estado: 'nao_deployada', sha: 'sha-ativo' }) }),
  );
  assert.equal(resultado.decision, 'block');
  assert.match(resultado.reason, /A migração anterior \(servidor\/app\/migrations\/0001_a\.py\) não está no deploy/);
  assert.match(resultado.reason, /Apague servidor\/app\/migrations\/0002_b\.py e edite servidor\/app\/migrations\/0001_a\.py/);
});

test('editar a última migração ainda não deployada não bloqueia', () => {
  const repo = montarRepo();
  gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  const ultima = gravar(repo, 'servidor/app/migrations/0002_b.py', fonte(ADITIVA));
  const resultado = analisar(
    { tool_name: 'Edit', tool_input: { file_path: ultima } },
    depsDoRepo(repo, { rastreado: true, conferirDeploy: () => ({ estado: 'nao_deployada' }) }),
  );
  assert.notEqual(resultado && resultado.decision, 'block');
});

test('editar migração já deployada avisa para criar uma nova, sem bloquear', () => {
  const repo = montarRepo();
  const arquivo = gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  const resultado = analisar(
    { tool_name: 'Edit', tool_input: { file_path: arquivo } },
    depsDoRepo(repo, { rastreado: true, conferirDeploy: () => ({ estado: 'deployada', sha: 'sha-ativo' }) }),
  );
  assert.notEqual(resultado && resultado.decision, 'block');
  assert.match(resultado.texto, /já está no deploy ativo/);
  assert.match(resultado.texto, /crie uma migração nova/);
});

test('migração nova sem conseguir conferir o deploy não bloqueia e avisa que não conferiu', () => {
  const repo = montarRepo();
  gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  const nova = gravar(repo, 'servidor/app/migrations/0002_b.py', fonte(ADITIVA));
  const resultado = analisar(
    { tool_name: 'Edit', tool_input: { file_path: nova } },
    depsDoRepo(repo, {
      rastreado: false,
      conferirDeploy: () => ({ estado: 'indeterminado', motivo: 'gh não devolveu o SHA' }),
    }),
  );
  assert.notEqual(resultado && resultado.decision, 'block');
  assert.match(resultado.texto, /Não conferi se a migração anterior/);
  assert.match(resultado.texto, /gh não devolveu o SHA/);
});

test('migração nova com a anterior deployada não bloqueia nem avisa falta de conferência', () => {
  const repo = montarRepo();
  gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  const nova = gravar(repo, 'servidor/app/migrations/0002_b.py', fonte(ADITIVA));
  const resultado = analisar(
    { tool_name: 'Edit', tool_input: { file_path: nova } },
    depsDoRepo(repo, { rastreado: false, conferirDeploy: () => ({ estado: 'deployada', sha: 'sha-ativo' }) }),
  );
  assert.notEqual(resultado && resultado.decision, 'block');
  assert.doesNotMatch((resultado && resultado.texto) || '', /Não conferi/);
});

test('primeira migração do app não consulta deploy nem bloqueia', () => {
  const repo = montarRepo();
  const primeira = gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  const resultado = analisar(
    { tool_name: 'Write', tool_input: { file_path: primeira } },
    depsDoRepo(repo, { rastreado: false, conferirDeploy: () => { throw new Error('não devia consultar'); } }),
  );
  assert.notEqual(resultado && resultado.decision, 'block');
});

test('makemigrations com migração nova sobre anterior não deployada bloqueia', () => {
  const repo = montarRepo();
  gravar(repo, 'servidor/app/migrations/0001_a.py', fonte(ADITIVA));
  gravar(repo, 'servidor/app/migrations/0002_b.py', fonte(ADITIVA));
  const resultado = analisar(
    { tool_name: 'Bash', tool_input: { command: 'python manage.py makemigrations app' } },
    depsDoRepo(repo, {
      conferirDeploy: (relativo) => (relativo.endsWith('0001_a.py')
        ? { estado: 'nao_deployada', sha: 'sha-ativo' }
        : { estado: 'deployada', sha: 'sha-ativo' }),
    }),
  );
  assert.equal(resultado.decision, 'block');
  assert.match(resultado.reason, /Apague servidor\/app\/migrations\/0002_b\.py e edite servidor\/app\/migrations\/0001_a\.py/);
});
