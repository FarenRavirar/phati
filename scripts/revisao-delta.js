#!/usr/bin/env node
// Revisão pré-commit por delta (AGENTS.md §Git). Da 2ª revisão em diante, o revisor-pre-commit revisa só o que
// mudou desde a última revisão (`git diff <árvore revisada> <árvore atual>`), em vez do diff inteiro do stage.
//
// Registro: <git-dir>/revisao-pre-commit/ultima-revisao.json, com a árvore revisada (`git write-tree`), o HEAD,
// o hash do skills-lock.json, os achados bloqueantes abertos e `revisaoCompleta`. Gravado pelo hook
// SubagentStop (.claude/hooks/revisor-registro-stop.js) ao fim de TODA revisão que leu as skills do lock,
// aprovada ou bloqueada. Nunca grava o marcador de aprovação: esse continua com scripts/revisao-pre-commit.js.
//
// Modo (`planejar`, rc 0 sempre que há repositório): `delta` só se o registro é válido, o HEAD e o lock são os
// mesmos, a árvore registrada existe, e nenhum achado aberto está em arquivo sem mudança desde a revisão. Senão,
// `completa`. Registro ausente, ilegível, de outro HEAD ou de outro lock cai em `completa`.
//
// Achado aberto: o relatório lista cada bloqueante em uma linha
//   `achado: <arquivo>[:<linha>] | <skill> | <motivo> | bloqueante: sim`
// e cada achado do delta que foi corrigido em `corrigido: <arquivo>`. Achado da revisão anterior cujo arquivo
// está no delta e não aparece em `corrigido:` nem em `achado:` continua aberto (bloqueia). A correção é conferida
// pelo revisor (ele lê o delta); o hook só exige que ela seja declarada.
//
// Uso (na raiz do repositório): node scripts/revisao-delta.js planejar
//
// shortcut: o achado é ligado ao arquivo, não à linha. Achado aberto em arquivo sem mudança força revisão completa,
//   então a ligação grosseira nunca libera achado que não mudou; o custo é só a revisão mais larga.
// shortcut: a árvore registrada é a do stage no fim da revisão (write-tree no hook). Stage mudado depois disso
//   cai no hash do marcador (scripts/revisao-pre-commit.js), que nega.
// Falha fechada: registro corrompido, de outro HEAD ou de outro lock, ou git que falha, dá `completa`.

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { git, raizRepo, hashLock, PATHSPEC_SEM_CONFIG } = require(path.join(__dirname, 'revisao-pre-commit.js'));

const NOME_REGISTRO = 'ultima-revisao.json';
const HEX_ARVORE = /^[0-9a-f]{40,64}$/;
// `achado: arquivo[:linha] | skill | motivo | bloqueante: sim` (o arquivo não tem espaço nem barra vertical).
const ACHADO = /^achado:\s*([^\s|]+?)(?::\d+)?\s*\|\s*([^|\n]+?)\s*\|\s*([^|\n]+?)\s*\|\s*bloqueante:\s*sim\s*$/gm;
const CORRIGIDO = /^corrigido:\s*([^\s|]+?)(?::\d+)?\s*$/gm;

const completa = (motivo) => ({ modo: 'completa', motivo });

// Diretório git do worktree (absoluto), ou null.
function gitDirDe(raiz) {
  const r = git(raiz, ['rev-parse', '--git-dir']);
  if (r.status !== 0) return null;
  return path.resolve(raiz, r.out.toString('utf8').trim());
}

function caminhoRegistro(raiz) {
  const gitDir = gitDirDe(raiz);
  return gitDir ? path.join(gitDir, 'revisao-pre-commit', NOME_REGISTRO) : null;
}

// Árvore do stage (`git write-tree`), ou { erro }.
function treeAtual(raiz) {
  const r = git(raiz, ['write-tree']);
  if (r.status !== 0) return { erro: 'git write-tree falhou (stage com conflito?)' };
  const tree = r.out.toString('utf8').trim();
  return HEX_ARVORE.test(tree) ? { tree } : { erro: 'git write-tree devolveu saída inesperada' };
}

// HEAD atual, ou null (repositório sem commit).
function headAtual(raiz) {
  const r = git(raiz, ['rev-parse', '-q', '--verify', 'HEAD']);
  return r.status === 0 ? r.out.toString('utf8').trim() : null;
}

function arvoreExiste(raiz, tree) {
  return git(raiz, ['cat-file', '-e', `${tree}^{tree}`]).status === 0;
}

// Arquivos de código que mudaram entre duas árvores (sem renomeação: remoção e inclusão contam como dois; config de
// agente fica de fora, como no marcador). Null se o git falha.
function arquivosMudados(raiz, base, atual) {
  const r = git(raiz, ['diff', '--name-only', '-z', '--no-renames', base, atual, ...PATHSPEC_SEM_CONFIG]);
  if (r.status !== 0) return null;
  return r.out.toString('utf8').split('\0').filter(Boolean);
}

// Forma do registro, ou null se ilegível ou fora da forma. Registro inválido nunca vira base de delta.
function formaValida(r) {
  return Boolean(r) && typeof r === 'object'
    && (r.head === null || typeof r.head === 'string')
    && (r.lockHash === null || typeof r.lockHash === 'string')
    && typeof r.tree === 'string' && HEX_ARVORE.test(r.tree)
    && Array.isArray(r.achadosAbertos) && r.achadosAbertos.every((a) => a && typeof a.arquivo === 'string' && a.arquivo)
    && typeof r.revisaoCompleta === 'boolean';
}

function lerRegistro(raiz) {
  const arquivo = caminhoRegistro(raiz);
  if (!arquivo) return null;
  try {
    const r = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    return formaValida(r) ? r : null;
  } catch {
    return null;
  }
}

// Gravação atômica (tmp + rename). Falha de escrita devolve false: o hook não grava marcador sem registro.
function gravarRegistro(raiz, registro) {
  const arquivo = caminhoRegistro(raiz);
  if (!arquivo) return false;
  try {
    fs.mkdirSync(path.dirname(arquivo), { recursive: true });
    const tmp = `${arquivo}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(registro, null, 2)}\n`);
    fs.renameSync(tmp, arquivo);
    return true;
  } catch {
    return false;
  }
}

// Modo da próxima revisão: delta (com a árvore base e os achados abertos) ou completa (com o motivo).
function planejarRevisao(raiz) {
  const atual = treeAtual(raiz);
  if (atual.erro) return completa(atual.erro);
  const reg = lerRegistro(raiz);
  if (!reg) return completa('sem registro válido da revisão anterior');
  if (reg.revisaoCompleta) return completa('revisão anterior sem contagem exata de achados: revisão completa');
  if (reg.head !== headAtual(raiz)) return completa('HEAD mudou desde a última revisão');
  if (reg.lockHash !== hashLock(raiz)) return completa('skills-lock.json mudou desde a última revisão');
  if (!arvoreExiste(raiz, reg.tree)) return completa('árvore da última revisão ausente no repositório');
  const arquivos = arquivosMudados(raiz, reg.tree, atual.tree);
  if (arquivos === null) return completa('git diff da árvore revisada falhou');
  const semMudanca = reg.achadosAbertos.filter((a) => !arquivos.includes(a.arquivo));
  if (semMudanca.length) {
    return completa(`achado aberto em arquivo sem mudança desde a revisão: ${semMudanca.map((a) => a.arquivo).join(', ')}`);
  }
  return { modo: 'delta', base: reg.tree, atual: atual.tree, arquivos, achadosAbertos: reg.achadosAbertos };
}

// Achados bloqueantes (`achado:`) e arquivos corrigidos (`corrigido:`) do relatório do revisor.
function lerRelatorio(texto) {
  const abertos = [...texto.matchAll(ACHADO)].map((m) => ({ arquivo: m[1], skill: m[2], motivo: m[3] }));
  const corrigidos = new Set([...texto.matchAll(CORRIGIDO)].map((m) => m[1]));
  return { abertos, corrigidos };
}

// Registro desta revisão. `bloqueantes` é o N da linha `bloqueantes: N` (null se ausente). Achado da revisão
// anterior no delta que o relatório não declarou nem corrigido continua aberto. Revisão completa segue os
// achados que o relatório lista (o revisor relê tudo).
function consolidarRevisao(raiz, plano, texto, bloqueantes) {
  const atual = treeAtual(raiz);
  if (atual.erro) return { erro: atual.erro };
  const rel = lerRelatorio(texto);
  const carregados = plano.modo === 'delta'
    ? plano.achadosAbertos.filter((a) => !rel.corrigidos.has(a.arquivo) && !rel.abertos.some((b) => b.arquivo === a.arquivo))
    : [];
  return {
    registro: {
      head: headAtual(raiz),
      tree: atual.tree,
      lockHash: hashLock(raiz),
      achadosAbertos: [...rel.abertos, ...carregados],
      revisaoCompleta: bloqueantes === null || (bloqueantes > 0 && rel.abertos.length < bloqueantes),
      data: new Date().toISOString(),
    },
  };
}

function main(argv) {
  if (argv[0] !== 'planejar') {
    console.error('uso: node scripts/revisao-delta.js planejar');
    return 2;
  }
  const raiz = raizRepo(process.cwd());
  if (!raiz) {
    console.error('revisão por delta: fora de repositório git');
    return 2;
  }
  console.log(JSON.stringify(planejarRevisao(raiz), null, 2));
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { planejarRevisao, consolidarRevisao, lerRegistro, gravarRegistro, lerRelatorio, treeAtual, caminhoRegistro };
