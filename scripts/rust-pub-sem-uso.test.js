'use strict';
// Testes da trava rust-pub-sem-uso: repositórios git temporários, sem rede e sem mock do git.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, 'rust-pub-sem-uso.js');
const USA = 'pub fn usa() -> u8 {\n    1\n}\n';
const A = 'crates/dominio/src/a.rs';
const B = 'crates/dominio/src/b.rs';

function git(dir, ...args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
}

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-sem-uso-'));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'teste@example.invalid');
  git(dir, 'config', 'user.name', 'teste');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
}

function escreve(dir, relativo, conteudo) {
  const alvo = path.join(dir, relativo);
  fs.mkdirSync(path.dirname(alvo), { recursive: true });
  fs.writeFileSync(alvo, conteudo);
}

function rodar(dir, ...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' });
  return { rc: r.status, saida: r.stdout + r.stderr };
}

// Cria o repositório, grava os arquivos, põe no stage e roda a trava sobre o stage.
function stage(arquivos) {
  const dir = repo();
  for (const [rel, conteudo] of Object.entries(arquivos)) escreve(dir, rel, conteudo);
  git(dir, 'add', '-A');
  return { dir, ...rodar(dir) };
}

// Repositório com um commit base que contém `conteudo` em `caminho`; devolve o diretório.
function repoComBase(caminho, conteudo) {
  const dir = repo();
  escreve(dir, caminho, conteudo);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

// Espera rc 0 (passa) ou rc 1 (reprova); padrão opcional sobre a saída.
function esperaRc(r, rc, padrao) {
  assert.equal(r.rc, rc, r.saida);
  if (padrao) assert.match(r.saida, padrao);
}

// `usa()` sem uso em produção: reprova quando o outro arquivo só o usa em `b`.
function reprovaUsa(caminhoB, conteudoB) {
  esperaRc(stage({ [A]: USA, [caminhoB]: conteudoB }), 1, /pub fn usa sem uso/);
}

test('item pub sem uso em produção reprova com arquivo, linha e nome', () => {
  esperaRc(stage({ [A]: 'pub fn sobra() -> u8 {\n    1\n}\n' }), 1, /crates\/dominio\/src\/a\.rs:1: pub fn sobra sem uso/);
});

test('todos os tipos de item pub são checados', () => {
  const r = stage({
    'crates/x/src/a.rs': [
      'pub async fn f1() {}',
      'pub const fn f2() {}',
      'pub const C1: u8 = 1;',
      'pub static S1: u8 = 1;',
      'pub struct S2;',
      'pub enum E1 {}',
      'pub trait T1 {}',
      'pub type Ty1 = u8;',
      '',
    ].join('\n'),
  });
  esperaRc(r, 1);
  for (const nome of ['f1', 'f2', 'C1', 'S1', 'S2', 'E1', 'T1', 'Ty1']) {
    assert.match(r.saida, new RegExp(`pub \\w+ ${nome} sem uso`), nome);
  }
});

test('item usado em código de produção de outro arquivo passa', () => {
  esperaRc(stage({ [A]: USA, [B]: 'pub(crate) fn chama() -> u8 {\n    usa()\n}\n' }), 0);
});

test('uso só em #[cfg(test)] reprova', () => {
  reprovaUsa(B, '#[cfg(test)]\nmod testes {\n    use crate::a::usa;\n    fn t() {\n        usa();\n    }\n}\n');
});

test('uso só em crates/*/tests reprova', () => {
  reprovaUsa('crates/dominio/tests/t.rs', 'fn t() {\n    usa();\n}\n');
});

test('uso só em comentário ou string reprova', () => {
  reprovaUsa(B, '// usa()\npub(crate) fn x() -> &\'static str {\n    "usa() aqui"\n}\n');
});

test('item antigo, não mexido no diff, passa', () => {
  const dir = repoComBase(A, 'pub fn antigo() -> u8 {\n    1\n}\n');
  escreve(dir, B, 'pub(crate) fn y() {}\n');
  git(dir, 'add', '-A');
  esperaRc(rodar(dir), 0);
});

test('pub(crate) e arquivo fora de crates/*/src passam', () => {
  esperaRc(stage({ [A]: 'pub(crate) fn sobra() {}\n', 'scripts/x.rs': 'pub fn sobra() {}\n' }), 0);
});

test('exceção com ORDEM-DO-MANTENEDOR e data real passa', () => {
  esperaRc(stage({ [A]: '// ORDEM-DO-MANTENEDOR: 2026-12-26\npub fn sobra() {}\n' }), 0);
});

test('exceção sem data, ou com data inexistente, reprova', () => {
  esperaRc(stage({ [A]: '// ORDEM-DO-MANTENEDOR: depois\npub fn sobra() {}\n' }), 1);
  esperaRc(stage({ [A]: '// ORDEM-DO-MANTENEDOR: 2026-02-30\npub fn sobra() {}\n' }), 1);
});

test('modo base (CI): item novo sem uso reprova contra <base>...HEAD', () => {
  const dir = repoComBase(A, 'pub(crate) fn x() {}\n');
  const base = git(dir, 'rev-parse', 'HEAD').trim();
  escreve(dir, B, 'pub fn sobra() {}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'item novo');
  esperaRc(rodar(dir, base), 1, /crates\/dominio\/src\/b\.rs:1: pub fn sobra sem uso/);
});

test('base inválida (opção do git ou espaço) falha fechada com rc 2 e não roda o diff', () => {
  const dir = repoComBase(A, 'pub(crate) fn x() {}\n');
  for (const base of ['--output=/tmp/pub-sem-uso-vazado', 'dev main', '-p']) {
    const r = rodar(dir, base);
    assert.equal(r.rc, 2, r.saida);
    assert.match(r.saida, /rust-pub-sem-uso: base inválida/);
  }
});

test('impl X e impl T for X não contam como uso', () => {
  const r = stage({
    [A]: 'pub struct X;\nimpl X {\n    pub fn n() {}\n}\n',
    [B]: 'pub struct Y;\npub trait T {}\nimpl T for Y {}\n',
  });
  esperaRc(r, 1);
  assert.match(r.saida, /pub struct X sem uso/);
  assert.match(r.saida, /pub struct Y sem uso/);
});

test('recursão dentro do próprio corpo não conta como uso', () => {
  esperaRc(stage({ [A]: 'pub fn fat(n: u8) -> u8 {\n    if n == 0 { 1 } else { n * fat(n - 1) }\n}\n' }), 1, /pub fn fat sem uso/);
});

test('uso de tipo em função comum conta (caminho feliz do impl)', () => {
  esperaRc(stage({ [A]: 'pub struct X;\n', [B]: 'pub(crate) fn usa() -> X {\n    X\n}\n' }), 0);
});

test('#[cfg(all(test, ...))] é código de teste: uso só ali reprova', () => {
  reprovaUsa(B, '#[cfg(all(test, feature = "x"))]\nmod testes {\n    fn t() {\n        usa();\n    }\n}\n');
});

test('union pub sem uso reprova', () => {
  esperaRc(stage({ [A]: 'pub union U {\n    a: u32,\n}\n' }), 1, /pub union U sem uso/);
});

test('erro de git falha fechado com rc 2', () => {
  const fora = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-sem-uso-fora-'));
  const r = rodar(fora);
  assert.equal(r.rc, 2, r.saida);
  assert.match(r.saida, /rust-pub-sem-uso:/);
});

test('nome como argumento de bloco impl conta como uso (impl Into, impl Iterator, impl From)', () => {
  const casos = [
    'pub(crate) fn f(a: impl Into<X>) {\n    let _ = a.into();\n}\n',
    'pub(crate) fn f() -> impl Iterator<Item = X> {\n    std::iter::empty()\n}\n',
    'pub(crate) struct E;\nimpl From<X> for E {\n    fn from(_: X) -> Self {\n        E\n    }\n}\n',
  ];
  for (const b of casos) {
    const r = stage({ [A]: 'pub struct X;\n', [B]: b });
    assert.equal(r.rc, 0, `${b}\n${r.saida}`);
  }
});

test('bloco impl cujo tipo é o nome não conta como uso (impl X, impl<T> X<T>, impl Tr for X, unsafe impl)', () => {
  const casos = [
    'impl X<T> {\n    pub(crate) fn f(&self) {}\n}\n',
    'impl<T> X<T> {\n    pub(crate) fn f(&self) {}\n}\n',
    'impl<T: Clone> Tr for X<T> {}\n',
    'unsafe impl<T> Send for X<T> {}\n',
  ];
  for (const b of casos) {
    const r = stage({ [A]: 'pub struct X<T>(pub T);\n', [B]: 'pub(crate) trait Tr {}\n' + b });
    assert.equal(r.rc, 1, `${b}\n${r.saida}`);
    assert.match(r.saida, /pub struct X sem uso/, b);
  }
});

test('cfg: só #[cfg(test)] e #[cfg(all(...))] com test são teste; o resto é produção', () => {
  const teste = ['#[cfg(test)]', '#[cfg(all(unix, test))]', '#[cfg(all(test, unix))]'];
  const producao = ['#[cfg(any(test, unix))]', '#[cfg(not(test))]', '#[cfg(not(windows))]', '#[cfg(all(unix, not(test)))]', '#[cfg(feature = "test")]'];
  for (const atributo of teste) {
    const r = stage({ [A]: USA, [B]: `${atributo}\nmod t {\n    fn x() {\n        usa();\n    }\n}\n` });
    assert.equal(r.rc, 1, `${atributo}\n${r.saida}`);
  }
  for (const atributo of producao) {
    const r = stage({ [A]: USA, [B]: `${atributo}\nmod p {\n    pub(crate) fn x() {\n        usa();\n    }\n}\n` });
    assert.equal(r.rc, 0, `${atributo}\n${r.saida}`);
  }
});

test('; dentro de [u8; 4] na assinatura não encerra o bloco: recursão não conta como uso', () => {
  esperaRc(stage({ [A]: 'pub fn recursivo(_: [u8; 4]) -> u8 {\n    recursivo([0; 4])\n}\n' }), 1, /pub fn recursivo sem uso/);
});
