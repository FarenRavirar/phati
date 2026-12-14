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

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MIGRACAO = /^servidor\/[^/]+\/migrations\/[0-9][^/]*\.py$/;
// Migração SQL do sqlx (spec 019 T1.10): `crates/<c>/migrations/*.sql`. Não é python: a barreira lê o texto do índice.
const MIGRACAO_SQL = /^crates\/[^/]+\/migrations\/[^/]+\.sql$/;
const MARCADOR_SQL = "-- bluegreen: incompativel-por-design";
// Padrões destrutivos, em SQL maiúsculo sem comentário. Ordem e nome viram a mensagem.
const PADROES_SQL = [
  [/\bDROP\s+TABLE\b/, "DROP TABLE"],
  [/\bDROP\s+COLUMN\b/, "DROP COLUMN"],
  [/\bDROP\s+SCHEMA\b/, "DROP SCHEMA"],
  [/\bDROP\s+TYPE\b/, "DROP TYPE"],
  [/\bDROP\s+FUNCTION\b/, "DROP FUNCTION"],
  [/\bDROP\s+MATERIALIZED\s+VIEW\b/, "DROP MATERIALIZED VIEW"],
  [/\bDROP\s+SEQUENCE\b/, "DROP SEQUENCE"],
  [/\bDROP\s+EXTENSION\b/, "DROP EXTENSION"],
  [/\bDROP\s+DOMAIN\b/, "DROP DOMAIN"],
  [/\bDROP\s+ROLE\b/, "DROP ROLE"],
  [/\bDROP\s+DATABASE\b/, "DROP DATABASE"],
  [/\bDELETE\s+FROM\b/, "DELETE FROM"],
  [/\bTRUNCATE\b/, "TRUNCATE"],
  [/\bRENAME\b/, "RENAME"],
  [/\bALTER\s+(?:COLUMN\s+)?\S+\s+(?:SET\s+DATA\s+)?TYPE\b/, "ALTER COLUMN ... TYPE"],
  [/\bDROP\s+POLICY\b/, "DROP POLICY"],
  // RLS é a barreira de acesso do projeto (AGENTS.md §Código): tirar a política ou desligar o RLS reprova.
  [/\bDISABLE\s+ROW\s+LEVEL\s+SECURITY\b/, "DISABLE ROW LEVEL SECURITY"],
  [/\bNO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY\b/, "NO FORCE ROW LEVEL SECURITY"],
  [/\bDISABLE\s+TRIGGER\b/, "DISABLE TRIGGER"],
  [/\bDISABLE\s+RULE\b/, "DISABLE RULE"],
  [/\bNO\s+FORCE\b(?!\s+ROW\s+LEVEL\s+SECURITY\b)/, "NO FORCE"],
];
const NAO_ANALISAVEL_SEM_FECHAMENTO = "SQL não analisável: string sem fechamento";

// Separa o SQL em instruções (`;`) e devolve o código de cada uma, sem comentário de linha, sem comentário de bloco e
// sem o conteúdo de string nem o de identificador entre aspas (vira `"x"`, com espaço trocado por `_`). Marcador
// `-- bluegreen: incompativel-por-design` isenta a instrução em que aparece, se ela já tem código (mesmo em linha
// anterior); fora de instrução, com o `;` na mesma linha, isenta a que esse `;` fechou; em linha própria entre
// instruções, isenta a seguinte (pendente, zerado por qualquer `;`). shortcut: corpo `$$` (dollar quoting) não é
// reconhecido; a instrução com ele precisa do marcador ou de reescrita.
function instrucoesSql(conteudo) {
  const instrucoes = [];
  const problemas = [];
  let codigo = "";
  let marcada = false;
  let pendente = false;
  let fechadaNaLinha = null;
  const fecha = () => {
    instrucoes.push({ codigo, marcada });
    codigo = "";
    marcada = false;
  };
  // Primeiro código de instrução com marcador pendente: essa instrução é a isenta.
  const iniciaCodigo = () => {
    if (pendente && codigo.trim() === "") {
      marcada = true;
      pendente = false;
    }
  };
  let i = 0;
  while (i < conteudo.length) {
    if (conteudo.startsWith("--", i)) {
      const fim = conteudo.indexOf("\n", i);
      const fimDoComentario = fim === -1 ? conteudo.length : fim;
      if (conteudo.slice(i, fimDoComentario).includes(MARCADOR_SQL)) {
        if (codigo.trim() !== "") marcada = true;
        else if (fechadaNaLinha !== null) instrucoes[fechadaNaLinha].marcada = true;
        else pendente = true;
      }
      i = fimDoComentario;
    } else if (conteudo.startsWith("/*", i)) {
      const fim = conteudo.indexOf("*/", i + 2);
      if (fim === -1) problemas.push(NAO_ANALISAVEL_SEM_FECHAMENTO);
      codigo += " ";
      i = fim === -1 ? conteudo.length : fim + 2;
    } else if (conteudo[i] === "'") {
      // E-string (E'...', E sem identificador antes): a barra escapa a próxima char. Em string comum a barra é literal.
      const eString = /(^|[^A-Za-z0-9_])[Ee]$/.test(codigo);
      let j = i + 1;
      while (j < conteudo.length && !(conteudo[j] === "'" && conteudo[j + 1] !== "'")) {
        if (conteudo[j] === "'") j += 2;
        else if (eString && conteudo[j] === "\\") j += 2;
        else j += 1;
      }
      // Sem fechamento: falha fechada, o que sobrou dentro dela não pode passar como código.
      if (j >= conteudo.length) problemas.push(NAO_ANALISAVEL_SEM_FECHAMENTO);
      iniciaCodigo();
      codigo += "''";
      i = j + 1;
    } else if (conteudo[i] === '"') {
      // Identificador entre aspas: o conteúdo não é comentário nem quebra o prefixo do ALTER TABLE (espaço vira `_`).
      let j = i + 1;
      while (j < conteudo.length && !(conteudo[j] === '"' && conteudo[j + 1] !== '"')) j += conteudo[j] === '"' ? 2 : 1;
      if (j >= conteudo.length) problemas.push(NAO_ANALISAVEL_SEM_FECHAMENTO);
      iniciaCodigo();
      codigo += `"${conteudo.slice(i + 1, j).replace(/\s+/g, "_")}"`;
      i = j + 1;
    } else if (conteudo[i] === ";") {
      fechadaNaLinha = instrucoes.length;
      fecha();
      pendente = false;
      i += 1;
    } else if (conteudo[i] === "\n") {
      fechadaNaLinha = null;
      codigo += " ";
      i += 1;
    } else {
      const c = conteudo[i];
      if (!/\s/.test(c)) iniciaCodigo();
      codigo += c;
      i += 1;
    }
  }
  fecha();
  return { instrucoes: instrucoes.filter((instrucao) => instrucao.codigo.trim() !== ""), problemas };
}

// Ações de uma instrução: em ALTER TABLE, sem o prefixo `ALTER TABLE [IF EXISTS] [ONLY] nome`; separadas por vírgula
// fora de parênteses. shortcut: a vírgula de tipo como numeric(10,2) é detectada pelo parêntese, não por parser SQL.
function acoesSql(sql) {
  const corpo = sql.replace(/^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?\S+ ?/, "");
  return corpo.split(/,(?![^(]*\))/).map((acao) => acao.trim());
}

// Achados de uma migração sqlx (texto do índice), por instrução e por ação. Um DEFAULT de uma ação não isenta outra.
function achadosSql(conteudo) {
  const { instrucoes, problemas } = instrucoesSql(conteudo);
  const achados = new Set(problemas);
  for (const { codigo, marcada } of instrucoes) {
    if (marcada) continue;
    const sql = codigo.replace(/\s+/g, " ").trim().toUpperCase();
    for (const [padrao, nome] of PADROES_SQL) if (padrao.test(sql)) achados.add(nome);
    const alterTabela = /^ALTER TABLE\b/.test(sql);
    for (const acao of acoesSql(sql)) {
      // Qualquer DROP fora das exceções aditivas reprova, em qualquer posição da ação (DROP IDENTITY, corpo $$).
      // Identificador entre aspas não conta: já vem como "x" no codigo e é removido aqui.
      const semAspas = acao.replace(/"[^"]*"/g, '""');
      const restante = alterTabela ? semAspas.replace(/\bDROP (?:CONSTRAINT|DEFAULT|NOT NULL)\b/g, '') : semAspas;
      if (/\bDROP\b/.test(restante)) {
        const dropConhecido = /\bDROP\s+(?:TABLE|COLUMN|SCHEMA|TYPE|FUNCTION|MATERIALIZED\s+VIEW|SEQUENCE|EXTENSION|DOMAIN|ROLE|DATABASE|POLICY)\b/.test(acao);
        if (!dropConhecido) achados.add(alterTabela ? "DROP COLUMN" : "DROP");
      }
      if (/\bSET NOT NULL\b/.test(acao) && !/\bDEFAULT\b/.test(acao)) achados.add("SET NOT NULL sem DEFAULT");
      // Coluna nova obrigatória sem default quebra a versão no ar (AGENTS.md §Código: coluna nula ou com default).
      if (ADD_COLUNA.test(acao) && /\bNOT NULL\b/.test(acao) && !/\bDEFAULT\b/.test(acao)) achados.add("ADD COLUMN NOT NULL sem DEFAULT");
    }
  }
  return [...achados];
}
const ADD_COLUNA = /\bADD\s+(?:COLUMN\s+)?(?!(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b)\w/;
const TAMANHO_MAXIMO_SAIDA = 256 * 1024 * 1024;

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
  const alterados = base
    ? listar(raiz, ['diff', '--name-only', '--no-renames', '--diff-filter=AM', '-z', `${base}...HEAD`])
    : listar(raiz, ['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=AM', '-z']);
  const prefixo = base ? 'HEAD:' : ':';
  const sql = alterados.filter((c) => MIGRACAO_SQL.test(c.replace(/\\/g, '/')));
  const sqlComProblema = sql
    .map((arquivo) => ({ arquivo, achados: achadosSql(git(['show', `${prefixo}${arquivo}`], raiz, 'utf8')) }))
    .filter((r) => r.achados.length > 0);
  if (sqlComProblema.length > 0) {
    process.stderr.write('COMMIT BLOQUEADO: migração SQL destrutiva (AGENTS.md §Código). Torne-a aditiva ou marque a instrução com "' + MARCADOR_SQL + '" e aprovação do mantenedor.\n');
    for (const r of sqlComProblema) process.stderr.write(`  ${r.arquivo}: ${[...new Set(r.achados)].join(", ")}\n`);
    return 1;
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

module.exports = { ehMigracao, decidir, principal, achadosSql, MIGRACAO_SQL };
