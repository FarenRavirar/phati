#!/usr/bin/env node
// lembrete-migracao — PostToolUse(Edit|Write|Bash): mantém a regra de migração aditiva perto do agente, sem nunca negar.
//
// Regra (spec 009 R4 e R5; AGENTS.md §Código): toda mudança de esquema é aditiva. Coluna nula ou com db_default; nada de
// remover, renomear ou estreitar na mesma entrega; a remoção física vai para entrega posterior.
//   - Edit/Write em `servidor/<app>/migrations/NNNN_*.py`: roda `python3 -m comum.compat_migracao` no arquivo e injeta o
//     resultado (reprovada: linhas e a instrução de torná-la aditiva).
//   - Edit/Write em `specs/NNN-*/{spec,plan,tasks}.md` (também pelo caminho real em phati-specs): se o texto cita migração,
//     coluna ou tabela, injeta o lembrete; no plan.md sem a seção de compatibilidade, avisa a falta.
//   - Bash com `makemigrations` (sem `--check`/`--dry-run`): injeta o lembrete e o comando do verificador.
//
// Decisão: hook PostToolUse que só injeta additionalContext · fonte: https://code.claude.com/docs/en/hooks (PostToolUse
// additionalContext) · escalável: reusa o verificador de `servidor/comum/compat_migracao.py`, sem regra nova · robusto:
// falha aberta, nunca deny, sem dado de fora da raiz · dinâmico: o rc do verificador decide, sem lista de migrações.
//
// Raiz por `__dirname`: `.claude/hooks/` fica dois níveis abaixo da raiz do repositório.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const RAIZ = path.resolve(__dirname, '..', '..');
const SERVIDOR = path.join(RAIZ, 'servidor');
const SECAO_COMPATIBILIDADE = '## Compatibilidade da migração com a versão no ar';
const TEXTO_ADITIVA = 'toda mudança de esquema é aditiva (coluna nula ou com db_default; nada de remover, renomear ou estreitar '
  + 'na mesma entrega; a remoção física vai para entrega posterior, depois que nenhuma pilha usar).';

const MIGRACAO = /(^|\/)servidor\/[^/]+\/migrations\/[0-9][^/]*\.py$/;
const SPEC = /(^|\/)specs\/\d{3}-[^/]+\/(spec|plan|tasks)\.md$/;
const CITA_ESQUEMA = /\b(migra[çc][ãaõe]es?|migrations?|colunas?|tabelas?|db_table|AddField|RemoveField|RenameField|AlterField|CreateModel|DeleteModel)\b/i;
const MAKEMIGRATIONS = /\bmakemigrations\b/;
const SO_CONFERE = /--check|--dry-run/;
const TIMEOUT_VERIFICADOR_MS = 20000;

// Traduz o rc do verificador em texto para o agente. Nunca decide bloqueio: é lembrete.
function interpretar(rc, saida = '') {
  const trecho = String(saida).trim();
  if (rc === 0) return 'Migração compatível com a versão no ar (verificador rc 0).';
  if (rc === 1) {
    return `Migração REPROVADA pelo verificador (rc 1):\n${trecho}\nTorne-a aditiva: ${TEXTO_ADITIVA}`;
  }
  if (rc === 3) {
    return `Migração marcada com "# bluegreen: incompativel-por-design" (rc 3): exige parada do site e aprovação do mantenedor.\n${trecho}`;
  }
  if (rc === 2) return `Verificador sem resposta válida (rc 2): ${trecho || 'erro de uso, leitura ou sintaxe'}`;
  return `Verificador não rodou (python3 ausente ou sem resposta): a migração não foi verificada. ${trecho}`.trim();
}

// Roda o verificador sobre a migração, com cwd em `servidor/` (o CLI só analisa dentro dele).
function verificar(arquivo) {
  const relativo = path.relative(SERVIDOR, arquivo).split(path.sep).join('/');
  if (relativo.startsWith('..') || path.isAbsolute(relativo)) return null;
  const resultado = spawnSync('python3', ['-m', 'comum.compat_migracao', relativo], {
    cwd: SERVIDOR,
    env: { ...process.env, PYTHONPATH: SERVIDOR, PYTHONIOENCODING: 'utf-8' },
    encoding: 'utf8',
    timeout: TIMEOUT_VERIFICADOR_MS,
  });
  if (resultado.error) return interpretar(null, resultado.error.code || '');
  return interpretar(resultado.status, `${resultado.stdout || ''}${resultado.stderr || ''}`);
}

function mensagemSpec(caminho, conteudo) {
  const partes = [];
  if (CITA_ESQUEMA.test(conteudo)) partes.push(`Mudança de esquema citada (AGENTS.md §Código, spec 009 R4): ${TEXTO_ADITIVA}`);
  if (path.basename(caminho) === 'plan.md' && CITA_ESQUEMA.test(conteudo) && !conteudo.includes(SECAO_COMPATIBILIDADE)) {
    partes.push(`O plano cita esquema e não tem a seção "${SECAO_COMPATIBILIDADE}".`);
  }
  return partes.length ? partes.join('\n') : null;
}

// Migrações escritas nos últimos minutos: o `makemigrations` acabou de gravá-las.
function migracoesRecentes() {
  const agora = Date.now();
  const achadas = [];
  let apps = [];
  try { apps = fs.readdirSync(SERVIDOR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return achadas; }
  for (const app of apps) {
    const pasta = path.join(SERVIDOR, app, 'migrations');
    let nomes = [];
    try { nomes = fs.readdirSync(pasta); } catch { continue; }
    for (const nome of nomes) {
      if (!/^[0-9].*\.py$/.test(nome)) continue;
      try {
        if (agora - fs.statSync(path.join(pasta, nome)).mtimeMs < 10 * 60 * 1000) achadas.push(`${app}/migrations/${nome}`);
      } catch { /* segue */ }
    }
  }
  return achadas;
}

function contexto(texto) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: texto } });
}

// Núcleo: devolve o texto a injetar, ou null quando não há nada a lembrar.
function analisar(entrada) {
  const ferramenta = entrada.tool_name;
  const entradaFerramenta = entrada.tool_input || {};
  if (ferramenta === 'Bash') {
    const comando = entradaFerramenta.command;
    if (typeof comando !== 'string' || !MAKEMIGRATIONS.test(comando) || SO_CONFERE.test(comando)) return null;
    const recentes = migracoesRecentes();
    const alvos = recentes.length ? recentes.map((m) => `servidor/${m}`).join(' ') : 'servidor/<app>/migrations/<NNNN>_<nome>.py';
    const comandoVerificador = `cd servidor && python3 -m comum.compat_migracao ${recentes.length ? recentes.join(' ') : '<app>/migrations/<NNNN>_<nome>.py'}`;
    return `makemigrations rodou. ${TEXTO_ADITIVA}\nComando do verificador (rc 0 antes de fechar a tarefa): ${comandoVerificador}\n(arquivos: ${alvos})`;
  }
  if (ferramenta !== 'Edit' && ferramenta !== 'Write') return null;
  const alvo = entradaFerramenta.file_path;
  if (typeof alvo !== 'string') return null;
  const caminho = alvo.replace(/\\/g, '/');
  if (MIGRACAO.test(caminho)) return verificar(alvo);
  if (SPEC.test(caminho)) {
    let conteudo = typeof entradaFerramenta.content === 'string' ? entradaFerramenta.content : null;
    if (conteudo === null) {
      try { conteudo = fs.readFileSync(alvo, 'utf8'); } catch { return null; }
    }
    return mensagemSpec(caminho, conteudo);
  }
  return null;
}

module.exports = { analisar, interpretar, mensagemSpec, MIGRACAO, SPEC };

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try { entrada = JSON.parse(raw); } catch { process.exit(0); }
    if (!entrada || typeof entrada !== 'object') process.exit(0);
    try {
      const texto = analisar(entrada);
      if (texto) process.stdout.write(`${contexto(texto)}\n`);
    } catch { /* falha aberta: lembrete nunca bloqueia */ }
    process.exit(0);
  });
}
