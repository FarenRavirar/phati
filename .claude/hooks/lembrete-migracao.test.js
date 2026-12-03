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
const { analisar, interpretar, mensagemSpec, MIGRACAO, SPEC } = require('./lembrete-migracao.js');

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
