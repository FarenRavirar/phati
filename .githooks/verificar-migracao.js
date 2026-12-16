#!/usr/bin/env node
'use strict';
// Barreira de pré-commit das migrações (spec 009 R4 e R5; AGENTS.md §Código).
//
// Pega as migrações adicionadas ou modificadas no índice e roda `python3 -m comum.compat_migracao` sobre o conteúdo do
// índice (o blob), não sobre o disco. Copia para um diretório temporário só essas migrações, como estão no índice e com o
// mesmo caminho relativo: o verificador não lê as migrações vizinhas. `--no-renames` faz a migração renomeada aparecer como
// adição (AM), senão um rename alterado sairia como R e escaparia da checagem. rc 1 e 2 bloqueiam; rc 3 passa com aviso
// (marcador de caminho antigo: exige parada do site e aprovação do mantenedor). python3 ausente bloqueia (falha fechada).
// Sem migração no commit, sai 0 sem chamar o python.
//
// Migração SQL do sqlx (spec 019 T1.10): `crates/<c>/migrations/*.sql`. Migração SQL já existente e modificada é recusada
// (sqlx aplicada é imutável: cria-se outra no lugar).

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { conferirDeploy, shaDeployado } = require('../.claude/hooks/lembrete-migracao.js');

const MIGRACAO = /^servidor\/[^/]+\/migrations\/[0-9][^/]*\.py$/;
const MIGRACAO_SQL = /^crates\/[^/]+\/migrations\/[^/]+\.sql$/;
const MARCADOR_SQL = '-- bluegreen: incompativel-por-design';
// Padrões destrutivos, procurados no texto CRU do SQL (comentário, string e corpo $$ incluídos: na dúvida, reprova).
// Quem precisa de uma instrução destrutiva usa o marcador no cabeçalho do arquivo (ver `cabecalhoIsenta`).
const PADROES_SQL = [
  [/\bDROP\s+TABLE\b/, 'DROP TABLE'],
  [/\bDROP\s+COLUMN\b/, 'DROP COLUMN'],
  [/\bDROP\s+SCHEMA\b/, 'DROP SCHEMA'],
  [/\bDROP\s+TYPE\b/, 'DROP TYPE'],
  [/\bDROP\s+FUNCTION\b/, 'DROP FUNCTION'],
  [/\bDROP\s+MATERIALIZED\s+VIEW\b/, 'DROP MATERIALIZED VIEW'],
  [/\bDROP\s+SEQUENCE\b/, 'DROP SEQUENCE'],
  [/\bDROP\s+EXTENSION\b/, 'DROP EXTENSION'],
  [/\bDROP\s+DOMAIN\b/, 'DROP DOMAIN'],
  [/\bDROP\s+ROLE\b/, 'DROP ROLE'],
  [/\bDROP\s+DATABASE\b/, 'DROP DATABASE'],
  [/\bDELETE\s+FROM\b/, 'DELETE FROM'],
  [/\bTRUNCATE\b/, 'TRUNCATE'],
  [/\bRENAME\b/, 'RENAME'],
  [/\bALTER\s+(?:COLUMN\s+)?(?:"[^"]+"|\S+)\s+(?:SET\s+DATA\s+)?TYPE\b/, 'ALTER COLUMN ... TYPE'],
  [/\bDROP\s+POLICY\b/, 'DROP POLICY'],
  [/\bDROP\s+CONSTRAINT\b/, 'DROP CONSTRAINT'],
  [/\bDROP\s+NOT\s+NULL\b/, 'DROP NOT NULL'],
  [/\bCREATE\s+POLICY\b[\s\S]*?\bUSING\s*\(\s*TRUE\s*\)/, 'CREATE POLICY USING (true)'],
  [/\bCREATE\s+POLICY\b[\s\S]*?\bWITH\s+CHECK\s*\(\s*TRUE\s*\)/, 'CREATE POLICY WITH CHECK (true)'],
  [/\bALTER\s+POLICY\b[\s\S]*?\bUSING\s*\(\s*TRUE\s*\)/, 'ALTER POLICY USING (true)'],
  [/\bALTER\s+POLICY\b[\s\S]*?\bWITH\s+CHECK\s*\(\s*TRUE\s*\)/, 'ALTER POLICY WITH CHECK (true)'],
  [/\bSET\s+SESSION_REPLICATION_ROLE\s*=\s*REPLICA\b/, 'SET session_replication_role = replica'],
  // RLS é a barreira de acesso do projeto (AGENTS.md §Código): tirar a política ou desligar o RLS reprova.
  [/\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/, 'DISABLE ROW LEVEL SECURITY'],
  [/\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/, 'NO FORCE ROW LEVEL SECURITY'],
  [/\bDISABLE\s+TRIGGER\b/, 'DISABLE TRIGGER'],
  [/\bDISABLE\s+RULE\b/, 'DISABLE RULE'],
  [/\bNO\s+FORCE\b(?!\s+ROW\s+LEVEL\s+SECURITY\b)/, 'NO FORCE'],
];
// DROP seguido de um desses já é coberto por um padrão da lista acima (com nome próprio).
const DROP_CONHECIDO = /^\s+(?:TABLE|COLUMN|SCHEMA|TYPE|FUNCTION|MATERIALIZED\s+VIEW|SEQUENCE|EXTENSION|DOMAIN|ROLE|DATABASE|POLICY|CONSTRAINT|NOT\s+NULL)\b/i;
// Única exceção de DROP, e só dentro de ALTER TABLE: tirar o default não apaga dado.
const DROP_PERMITIDO = /^\s+DEFAULT\b/i;
const ALTER_TABLE = /\bALTER\s+TABLE\b/i;
const NAO_ANALISAVEL = 'SQL não analisável: string sem fechamento';
// Coluna nova: ADD [COLUMN [IF NOT EXISTS]] nome, com nome simples ou entre aspas. Restrição (ADD CONSTRAINT, PRIMARY...) não é coluna.
const ADD_COLUNA = /^ADD\s+(?:COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?)?(?!(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b)(?:"|\w)/i;
// DEFAULT NULL não é default: a coluna continua sem valor para a versão no ar.
const DEFAULT_REAL = /\bDEFAULT\b(?!\s+NULL\b)/i;
const TAMANHO_MAXIMO_SAIDA = 256 * 1024 * 1024;

// Cópia do SQL do mesmo tamanho com o conteúdo de comentário, string e identificador entre aspas trocado por espaço
// (quebra de linha mantida, então índice e número de linha continuam valendo). Serve só à análise de ações; os padrões
// destrutivos leem o texto cru. Corpo `$$` não é mascarado (é código para a análise). Sem fechamento de comentário de
// bloco, string ou identificador: entra em `problemas` com o índice de abertura (falha fechada).
function mascararSql(conteudo) {
  const chars = conteudo.split('');
  const apagar = (inicio, fim) => {
    for (let k = inicio; k < fim; k += 1) if (chars[k] !== '\n') chars[k] = ' ';
  };
  const problemas = [];
  let i = 0;
  while (i < conteudo.length) {
    if (conteudo.startsWith('--', i)) {
      const fim = conteudo.indexOf('\n', i);
      const limite = fim === -1 ? conteudo.length : fim;
      apagar(i, limite);
      i = limite;
    } else if (conteudo.startsWith('/*', i)) {
      let profundidade = 1;
      let fim = i + 2;
      while (fim < conteudo.length && profundidade > 0) {
        if (conteudo.startsWith('/*', fim)) { profundidade += 1; fim += 2; }
        else if (conteudo.startsWith('*/', fim)) { profundidade -= 1; fim += 2; }
        else fim += 1;
      }
      if (profundidade > 0) {
        problemas.push(i);
        fim = conteudo.length;
      }
      apagar(i, fim);
      i = fim;
    } else if (conteudo[i] === "'") {
      // E-string (E'...'): a barra escapa a próxima char. Em string comum a barra é literal.
      const eString = /(^|[^A-Za-z0-9_])[Ee]$/.test(conteudo.slice(Math.max(0, i - 2), i));
      let j = i + 1;
      while (j < conteudo.length && !(conteudo[j] === "'" && conteudo[j + 1] !== "'")) {
        if (conteudo[j] === "'") j += 2;
        else if (eString && conteudo[j] === '\\') j += 2;
        else j += 1;
      }
      if (j >= conteudo.length) problemas.push(i);
      apagar(i + 1, Math.min(j, conteudo.length));
      i = j + 1;
    } else if (conteudo[i] === '"') {
      let j = i + 1;
      while (j < conteudo.length && !(conteudo[j] === '"' && conteudo[j + 1] !== '"')) j += conteudo[j] === '"' ? 2 : 1;
      if (j >= conteudo.length) problemas.push(i);
      apagar(i + 1, Math.min(j, conteudo.length));
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return { mascarado: chars.join(''), problemas };
}

// Número da linha (1 a N) do índice `indice` no texto.
function linhaDe(conteudo, indice) {
  return conteudo.slice(0, indice).split('\n').length;
}

// Marcador isenta a migração inteira, mas só como linha de comentário no cabeçalho: antes de qualquer SQL.
function cabecalhoIsenta(conteudo) {
  for (const linha of conteudo.split('\n')) {
    const texto = linha.trim();
    if (texto === '') continue;
    if (!texto.startsWith('--')) return false;
    if (texto.startsWith(MARCADOR_SQL)) return true;
  }
  return false;
}

// Divide as ações de ALTER TABLE por vírgula fora de parênteses (`numeric(10,2)` não divide).
function dividirAcoes(texto) {
  const acoes = [];
  let profundidade = 0;
  let inicio = 0;
  for (let k = 0; k < texto.length; k += 1) {
    const c = texto[k];
    if (c === '(') profundidade += 1;
    else if (c === ')') profundidade = Math.max(0, profundidade - 1);
    else if (c === ',' && profundidade === 0) {
      acoes.push({ texto: texto.slice(inicio, k), inicio });
      inicio = k + 1;
    }
  }
  acoes.push({ texto: texto.slice(inicio), inicio });
  return acoes;
}

// Só o texto fora de parênteses: `CHECK (x IS NOT NULL)` e `numeric(10,2)` não contam como NOT NULL ou DEFAULT da coluna.
function nivelZero(texto) {
  let profundidade = 0;
  let saida = '';
  for (const c of texto) {
    if (c === '(') {
      profundidade += 1;
      saida += ' ';
    } else if (c === ')') {
      profundidade = Math.max(0, profundidade - 1);
      saida += ' ';
    } else {
      saida += profundidade === 0 ? c : ' ';
    }
  }
  return saida;
}

// Achados de uma migração sqlx: `[{ nome, linha }]`, uma entrada por nome (a primeira ocorrência). Marcador no cabeçalho
// isenta o arquivo todo; fora disso, nada é isento (falha fechada).
function achadosSqlComLinha(conteudo) {
  if (cabecalhoIsenta(conteudo)) return [];
  const { mascarado, problemas } = mascararSql(conteudo);
  const achados = new Map();
  const registrar = (nome, indice) => {
    if (!achados.has(nome)) achados.set(nome, linhaDe(conteudo, indice));
  };
  for (const indice of problemas) registrar(NAO_ANALISAVEL, indice);
  for (const [indiceTexto, texto] of [conteudo, mascarado].entries()) {
    for (const [padrao, nome] of PADROES_SQL) {
      // No texto cru, `\\x27DROP` também é começo de palavra destrutiva; não há pareamento de aspas.
      const fonte = indiceTexto === 0 ? padrao.source.replace(/^\\b/, '(?:\\b|(?<=\\\\x27))') : padrao.source;
      for (const m of texto.matchAll(new RegExp(fonte, 'gi'))) registrar(nome, m.index);
    }
  }
  for (const m of conteudo.matchAll(/\bDROP\b/gi)) {
    const depois = conteudo.slice(m.index + 'DROP'.length);
    if (DROP_CONHECIDO.test(depois) || DROP_CONHECIDO.test(depois.replace(/\/\*[\s\S]*?\*\//g, ' '))) continue;
    const inicio = conteudo.lastIndexOf(';', m.index) + 1;
    const emAlter = ALTER_TABLE.test(mascarado.slice(inicio, m.index));
    if (emAlter && DROP_PERMITIDO.test(depois)) continue;
    registrar(emAlter ? 'DROP COLUMN' : 'DROP', m.index);
  }
  for (const m of mascarado.matchAll(/\bALTER\s+TABLE\b/gi)) {
    // Vai até o `;` seguinte: ALTER TABLE dentro de corpo $$ também é analisado.
    const fim = mascarado.indexOf(';', m.index);
    const instrucao = mascarado.slice(m.index, fim === -1 ? mascarado.length : fim);
    const identificador = '(?:"[^"]*"|[^\\s,;().]+)';
    const prefixo = new RegExp(`^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${identificador}(?:\\s*\\.\\s*${identificador})*\\s*`, 'i').exec(instrucao);
    const corpo = prefixo ? prefixo[0].length : 'ALTER TABLE'.length;
    for (const acao of dividirAcoes(instrucao.slice(corpo))) {
      const plano = nivelZero(acao.texto).trim();
      const indice = m.index + corpo + acao.inicio + (acao.texto.length - acao.texto.trimStart().length);
      const colunaObrigatoria = /\b(?:NOT\s+NULL|PRIMARY\s+KEY)\b/i.test(plano);
      if (ADD_COLUNA.test(plano) && colunaObrigatoria && !DEFAULT_REAL.test(plano)) {
        registrar('ADD COLUMN NOT NULL sem DEFAULT', indice);
      }
      if (/\bSET\s+NOT\s+NULL\b/i.test(plano) && !DEFAULT_REAL.test(plano)) registrar('SET NOT NULL sem DEFAULT', indice);
    }
  }
  return [...achados].map(([nome, linha]) => ({ nome, linha }));
}

// Só os nomes (sem linha), para quem compara o conjunto de achados.
function achadosSql(conteudo) {
  return achadosSqlComLinha(conteudo).map(({ nome }) => nome);
}

function ehMigracao(caminho) {
  return MIGRACAO.test(caminho.replace(/\\/g, '/'));
}

// Decide pelo rc do verificador. `erro` é o código do spawn (ENOENT quando o python não existe).
function decidir({ status, erro, saida = '' }) {
  if (erro) {
    return { bloqueia: true, mensagem: `python3 ausente ou não executável (${erro}): as migrações não podem ser verificadas.` };
  }
  if (status === 0) return { bloqueia: false, mensagem: '' };
  if (status === 3) {
    return {
      bloqueia: false,
      mensagem: `AVISO: migração marcada com "# bluegreen: incompativel-por-design" exige parada do site e aprovação do mantenedor.\n${saida}`,
    };
  }
  return { bloqueia: true, mensagem: saida || `o verificador saiu com rc ${status}` };
}

function git(argumentos, cwd, codificacao) {
  return execFileSync('git', argumentos, { cwd, encoding: codificacao, maxBuffer: TAMANHO_MAXIMO_SAIDA });
}

function listar(cwd, argumentos) {
  return git(argumentos, cwd, 'utf8').split('\0').filter(Boolean);
}

function existeRef(raiz, ref) {
  try {
    git(['rev-parse', '--verify', `${ref}^{commit}`], raiz, 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

// Uma execução consulta o GitHub uma vez. A ausência do caminho no SHA do deploy é a única prova conclusiva
// que permite editar SQL aditivo ainda não aplicado; falha de consulta, SHA ausente ou caminho presente bloqueiam.
function provaSqlNaoAplicado(raiz, arquivos) {
  let consultado = false;
  let sha = null;
  const shaUmaVez = (rodar) => {
    if (!consultado) {
      consultado = true;
      sha = shaDeployado(rodar);
    }
    return sha;
  };
  return arquivos.map((arquivo) => ({
    arquivo,
    estado: conferirDeploy(arquivo, { raiz, shaDeployado: shaUmaVez }),
  }));
}

// Copia para um diretório temporário só as migrações `alvos`, como estão no índice, e roda o verificador sobre elas.
function verificarNoIndice(raiz, alvos, python) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-migracoes-'));
  try {
    for (const arquivo of alvos) {
      const destino = path.join(dir, arquivo);
      fs.mkdirSync(path.dirname(destino), { recursive: true });
      fs.writeFileSync(destino, git(['show', `:${arquivo}`], raiz, 'buffer'));
    }
    const resultado = spawnSync(python, ['-m', 'comum.compat_migracao', ...alvos], {
      cwd: dir,
      env: { ...process.env, PYTHONPATH: path.join(raiz, 'servidor'), PYTHONIOENCODING: 'utf-8' },
      encoding: 'utf8',
    });
    return decidir({
      status: resultado.status,
      erro: resultado.error && resultado.error.code,
      saida: `${resultado.stdout || ''}${resultado.stderr || ''}`,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Com `base` (uso do CI, sem stage; mesmo molde de verificar-par-teste.js): migrações de `base...HEAD`, lidas em HEAD.
// Só SQL: a parte python (compat_migracao) segue no pré-commit, que lê o índice.
function principal(python = 'python3', base = null) {
  const raiz = git(['rev-parse', '--show-toplevel'], process.cwd(), 'utf8').trim();
  const baseMesclada = base || process.env.PHATI_BASE || 'origin/dev';
  const comparaComBase = Boolean(base) || existeRef(raiz, baseMesclada);
  const diferenca = (filtro) => (base
    ? listar(raiz, ['diff', '--name-only', '--no-renames', `--diff-filter=${filtro}`, '-z', `${baseMesclada}...HEAD`])
    : comparaComBase
      ? listar(raiz, ['diff', '--cached', '--merge-base', baseMesclada, '--name-only', '--no-renames', `--diff-filter=${filtro}`, '-z'])
      : listar(raiz, ['diff', '--cached', '--name-only', '--no-renames', `--diff-filter=${filtro}`, '-z']));
  const alterados = diferenca('AM');
  const sqlModificado = diferenca('M').filter((c) => MIGRACAO_SQL.test(c.replace(/\\/g, '/')));
  const sqlApagado = diferenca('D').filter((c) => MIGRACAO_SQL.test(c.replace(/\\/g, '/')));
  if (sqlApagado.length > 0) {
    process.stderr.write('COMMIT BLOQUEADO: migração SQL foi apagada ou renomeada. Migração do sqlx aplicada é imutável: não apague nem renomeie a migração (AGENTS.md §Código).\n');
    for (const arquivo of sqlApagado) process.stderr.write(`  ${arquivo}\n`);
    return 1;
  }
  const prefixo = base ? 'HEAD:' : ':';
  const sql = alterados.filter((c) => MIGRACAO_SQL.test(c.replace(/\\/g, '/')));
  const sqlComProblema = sql
    .map((arquivo) => ({ arquivo, achados: achadosSqlComLinha(git(['show', `${prefixo}${arquivo}`], raiz, 'utf8')) }))
    .filter((r) => r.achados.length > 0);
  if (sqlComProblema.length > 0) {
    process.stderr.write(`COMMIT BLOQUEADO: migração SQL destrutiva (AGENTS.md §Código). Torne-a aditiva ou marque o cabeçalho do arquivo com "${MARCADOR_SQL}" e aprovação do mantenedor.\n`);
    for (const r of sqlComProblema) {
      process.stderr.write(`  ${r.arquivo}: ${r.achados.map(({ nome, linha }) => `${nome} (linha ${linha})`).join(', ')}\n`);
    }
    return 1;
  }
  if (sqlModificado.length > 0) {
    const provas = provaSqlNaoAplicado(raiz, sqlModificado);
    const bloqueios = provas.filter(({ estado }) => estado.estado !== 'nao_deployada');
    if (bloqueios.length > 0) {
      process.stderr.write('COMMIT BLOQUEADO: edição de migração SQL sem prova conclusiva de ausência no deploy efetivo. SQL potencialmente aplicado ou estado indeterminado é imutável.\n');
      for (const { arquivo, estado } of bloqueios) {
        process.stderr.write(`  ${arquivo}: ${estado.estado}${estado.motivo ? ` (${estado.motivo})` : ''}\n`);
      }
      return 1;
    }
  }
  if (base) return 0;
  const migracoes = alterados.filter(ehMigracao);
  if (migracoes.length === 0) return 0;
  const decisao = verificarNoIndice(raiz, migracoes, python);
  if (!decisao.bloqueia) {
    if (decisao.mensagem) process.stderr.write(`${decisao.mensagem}\n`);
    return 0;
  }
  process.stderr.write('COMMIT BLOQUEADO: migração incompatível com a versão no ar (spec 009 R4 e R5). Torne a migração aditiva: coluna nula ou com db_default, sem remover, renomear nem estreitar na mesma entrega.\n');
  process.stderr.write(`${decisao.mensagem}\n`);
  return 1;
}

if (require.main === module) {
  try {
    process.exit(principal('python3', process.argv[2] || null));
  } catch (erro) {
    process.stderr.write(`COMMIT BLOQUEADO: a verificação de migrações falhou (${erro.message}).\n`);
    process.exit(1);
  }
}

module.exports = { ehMigracao, decidir, principal, achadosSql, achadosSqlComLinha, MIGRACAO_SQL, provaSqlNaoAplicado };
