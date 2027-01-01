'use strict';

// Identidade do projeto pelo git common dir: igual no checkout principal e em qualquer worktree,
// diferente entre repositórios. Sem git, cai no caminho resolvido (compatível com estado por pasta).
const fs = require('node:fs');
const path = require('node:path');

function gitCommonDir(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    const g = path.join(dir, '.git');
    let st;
    try { st = fs.statSync(g); } catch { st = null; }
    if (st && st.isDirectory()) return g;
    if (st && st.isFile()) {
      try {
        const m = fs.readFileSync(g, 'utf8').match(/^gitdir:\s*(.+)$/m);
        if (m) {
          const gitdir = path.resolve(dir, m[1].trim());
          try {
            const comum = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim();
            if (comum) return path.resolve(gitdir, comum);
          } catch { /* sem commondir: usa o próprio gitdir */ }
          return gitdir;
        }
      } catch { /* .git ilegível: cai no caminho do diretório */ }
    }
    const pai = path.dirname(dir);
    if (pai === dir) return null;
    dir = pai;
  }
}

// Chave do projeto: git common dir do cwd; sem .git subindo do cwd, usa o repositório onde o hook mora
// (sessões externas, como as do Orca com cwd fora de repositório, compartilham a chave do projeto).
function chaveProjeto(cwd) {
  return gitCommonDir(cwd) || gitCommonDir(__dirname) || path.resolve(cwd);
}

// true só para diretório existente dentro do checkout do projeto ou de um worktree dele (mesmo git common dir);
// sem identidade git em nenhum dos lados, vale o prefixo do caminho. Clone ou submódulo aninhado tem identidade
// própria e fica de fora.
function dentroDoProjeto(cwd, raiz) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return false;
  let realCwd;
  let realRaiz;
  try {
    realCwd = fs.realpathSync(cwd);
    realRaiz = fs.realpathSync(raiz);
    if (!fs.statSync(realCwd).isDirectory()) return false;
  } catch {
    return false;
  }
  const comumCwd = gitCommonDir(realCwd);
  const comumRaiz = gitCommonDir(realRaiz);
  if (comumCwd || comumRaiz) return Boolean(comumCwd && comumRaiz && comumCwd === comumRaiz);
  return realCwd === realRaiz || realCwd.startsWith(`${realRaiz}${path.sep}`);
}

module.exports = { gitCommonDir, chaveProjeto, dentroDoProjeto };
