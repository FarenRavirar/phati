#!/usr/bin/env node
// Suíte do formatar-rust. Rodar: `node --test formatar-rust.test.js` dentro de .claude/hooks.
// Cada teste cria um repositório git temporário com rustfmt.toml (edição 2024) e roda o rustfmt real.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { analisar, formatar, argumentosDoProjeto } = require('./formatar-rust.js');

const HOOK = path.join(__dirname, 'formatar-rust.js');
const MAL_FORMATADO = 'fn   f( ) {  }\n';
const FORMATADO = 'fn f() {}\n';

function repo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'formatar-rust-')));
  spawnSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, 'rustfmt.toml'), 'edition = "2024"\n');
  return dir;
}

function escrever(arquivo, conteudo) {
  fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  fs.writeFileSync(arquivo, conteudo);
  return arquivo;
}

function lerArquivo(arquivo) {
  return fs.readFileSync(arquivo, 'utf8');
}

test('formata .rs mal formatado do repositório, sem mudar o que já está formatado', () => {
  const raiz = repo();
  const arquivo = escrever(path.join(raiz, 'src', 'lib.rs'), MAL_FORMATADO);
  const resultado = formatar(arquivo, { raiz });
  assert.equal(resultado.status, 'formatado');
  assert.equal(lerArquivo(arquivo), FORMATADO);
  assert.equal(formatar(arquivo, { raiz }).status, 'ja_formatado');
  assert.equal(lerArquivo(arquivo), FORMATADO);
});

test('erro de sintaxe avisa, não bloqueia e deixa o arquivo intacto', () => {
  const raiz = repo();
  const arquivo = escrever(path.join(raiz, 'src', 'quebrado.rs'), 'fn x( {\n');
  const resultado = formatar(arquivo, { raiz });
  assert.equal(resultado.status, 'aviso');
  assert.match(resultado.mensagem, /rustfmt recusou src\/quebrado\.rs \(rc 1\); arquivo intacto/);
  assert.equal(lerArquivo(arquivo), 'fn x( {\n');
});

test('rustfmt ausente avisa e deixa o arquivo intacto', () => {
  const raiz = repo();
  const arquivo = escrever(path.join(raiz, 'src', 'lib.rs'), MAL_FORMATADO);
  const resultado = formatar(arquivo, { raiz, rustfmt: '/nao/existe/rustfmt' });
  assert.equal(resultado.status, 'aviso');
  assert.match(resultado.mensagem, /rustfmt não rodou em src\/lib\.rs \(ENOENT\)/);
  assert.equal(lerArquivo(arquivo), MAL_FORMATADO);
});

test('arquivo de outra extensão fica intacto', () => {
  const raiz = repo();
  const arquivo = escrever(path.join(raiz, 'notas.txt'), MAL_FORMATADO);
  assert.equal(formatar(arquivo, { raiz }).status, 'ignorado');
  assert.equal(lerArquivo(arquivo), MAL_FORMATADO);
});

test('caminho com espaço e ponto e vírgula é formatado', () => {
  const raiz = repo();
  const arquivo = escrever(path.join(raiz, 'src', 'a b;c.rs'), MAL_FORMATADO);
  assert.equal(formatar(arquivo, { raiz }).status, 'formatado');
  assert.equal(lerArquivo(arquivo), FORMATADO);
});

test('arquivo dentro de target/ fica intacto', () => {
  const raiz = repo();
  const arquivo = escrever(path.join(raiz, 'target', 'gerado.rs'), MAL_FORMATADO);
  assert.equal(formatar(arquivo, { raiz }).status, 'ignorado');
  assert.equal(lerArquivo(arquivo), MAL_FORMATADO);
});

test('só o arquivo editado muda: o filho de `mod` fica intacto', () => {
  const raiz = repo();
  const pai = escrever(path.join(raiz, 'src', 'pai.rs'), 'mod filho;\nfn main(){}\n');
  const filho = escrever(path.join(raiz, 'src', 'filho.rs'), MAL_FORMATADO);
  assert.equal(formatar(pai, { raiz }).status, 'formatado');
  assert.equal(lerArquivo(filho), MAL_FORMATADO);
});

test('worktree do mesmo repositório é formatado; outro repositório fica intacto', () => {
  const raiz = repo();
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', raiz, 'commit', '-q', '--allow-empty', '-m', 'base']);
  const worktree = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-'))), 'wt');
  spawnSync('git', ['-C', raiz, 'worktree', 'add', '-q', worktree]);
  const noWorktree = escrever(path.join(worktree, 'src', 'lib.rs'), MAL_FORMATADO);
  assert.equal(formatar(noWorktree, { raiz }).status, 'formatado');
  const outro = repo();
  const noOutro = escrever(path.join(outro, 'src', 'lib.rs'), MAL_FORMATADO);
  assert.equal(formatar(noOutro, { raiz }).status, 'ignorado');
  assert.equal(lerArquivo(noOutro), MAL_FORMATADO);
});

test('fora de qualquer repositório fica intacto', () => {
  const pasta = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sem-git-')));
  const arquivo = escrever(path.join(pasta, 'lib.rs'), MAL_FORMATADO);
  assert.equal(formatar(arquivo, { raiz: repo() }).status, 'ignorado');
  assert.equal(lerArquivo(arquivo), MAL_FORMATADO);
});

test('arquivo inexistente é ignorado sem lançar', () => {
  const raiz = repo();
  assert.equal(formatar(path.join(raiz, 'src', 'nao-existe.rs'), { raiz }).status, 'ignorado');
});

test('argumentos do projeto trazem o rustfmt.toml e a edição; sem arquivo, nada', () => {
  const raiz = repo();
  assert.deepEqual(argumentosDoProjeto(raiz), ['--config-path', path.join(raiz, 'rustfmt.toml'), '--edition', '2024']);
  const semCfg = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sem-cfg-')));
  assert.deepEqual(argumentosDoProjeto(semCfg), []);
});

test('analisar ignora outra ferramenta, payload sem caminho e entrada inválida', () => {
  assert.equal(analisar({ tool_name: 'Read', tool_input: { file_path: '/x/lib.rs' } }), null);
  assert.equal(analisar({ tool_name: 'Edit', tool_input: {} }), null);
  assert.equal(analisar({ tool_name: 'Write', tool_input: { file_path: 7 } }), null);
  assert.equal(analisar(null), null);
  assert.equal(analisar('texto'), null);
});

test('analisar formata via Write com caminho do repositório', () => {
  const raiz = repo();
  const arquivo = escrever(path.join(raiz, 'src', 'w.rs'), MAL_FORMATADO);
  assert.equal(analisar({ tool_name: 'Write', tool_input: { file_path: arquivo } }, { raiz }).status, 'formatado');
  assert.equal(lerArquivo(arquivo), FORMATADO);
});

test('hook: payload vazio ou inválido sai com rc 0 e sem saída', () => {
  for (const entrada of ['', 'nao-e-json{']) {
    const r = spawnSync('node', [HOOK], { input: entrada, encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
});

// O hook acha a raiz por __dirname: a cópia dele vai para um repositório temporário, que vira o projeto.
function projetoComHook() {
  const raiz = repo();
  fs.mkdirSync(path.join(raiz, '.claude', 'hooks'), { recursive: true });
  for (const nome of ['formatar-rust.js', 'ler-payload.js']) {
    fs.copyFileSync(path.join(__dirname, nome), path.join(raiz, '.claude', 'hooks', nome));
  }
  return raiz;
}

function dispararHook(raiz, entrada) {
  return spawnSync('node', [path.join(raiz, '.claude', 'hooks', 'formatar-rust.js')], {
    input: JSON.stringify(entrada), encoding: 'utf8',
  });
}

test('hook: erro de sintaxe emite additionalContext de aviso com rc 0', () => {
  const raiz = projetoComHook();
  const arquivo = escrever(path.join(raiz, 'src', 'x.rs'), 'fn x( {\n');
  const r = dispararHook(raiz, { tool_name: 'Edit', tool_input: { file_path: arquivo } });
  assert.equal(r.status, 0);
  const saida = JSON.parse(r.stdout);
  assert.equal(saida.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(saida.hookSpecificOutput.additionalContext, /\[formatar-rust\] rustfmt recusou src\/x\.rs/);
  assert.equal(lerArquivo(arquivo), 'fn x( {\n');
});

test('hook: arquivo formatado com sucesso não emite saída', () => {
  const raiz = projetoComHook();
  const arquivo = escrever(path.join(raiz, 'src', 'ok.rs'), MAL_FORMATADO);
  const r = dispararHook(raiz, { tool_name: 'Write', tool_input: { file_path: arquivo } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(lerArquivo(arquivo), FORMATADO);
});
