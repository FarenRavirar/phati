#!/usr/bin/env node
// lembrete-migracao — PostToolUse(Edit|Write|Bash): mantém a regra de migração aditiva perto do agente e impede
// migração duplicada (a nova sobre uma anterior ainda não deployada).
//
// Regra (spec 009 R4 e R5; AGENTS.md §Código): toda mudança de esquema é aditiva. Coluna nula ou com db_default; nada de
// remover, renomear ou estreitar na mesma entrega; a remoção física vai para entrega posterior.
//   - Edit/Write em `servidor/<app>/migrations/NNNN_*.py`: roda `python3 -m comum.compat_migracao` no arquivo e injeta o
//     resultado (reprovada: linhas e a instrução de torná-la aditiva). Se o arquivo é migração nova (não rastreado) e a
//     migração anterior do mesmo app NÃO está no SHA do último deploy com sucesso, bloqueia: apagar a nova e editar a
//     anterior. Editar a última não deployada segue livre; editar migração já deployada avisa para criar uma nova. Sem
//     conseguir consultar gh/rede/SHA no clone, não bloqueia e avisa que não conferiu.
//   - Bash com `makemigrations` (sem `--check`/`--dry-run`): injeta o lembrete, o comando do verificador e aplica a mesma
//     conferência de deploy às migrações recém-gravadas.
//   - Edit/Write em `specs/NNN-*/{spec,plan,tasks}.md` (também pelo caminho real em phati-specs): se o texto cita migração,
//     coluna ou tabela, injeta o lembrete; no plan.md sem a seção de compatibilidade, avisa a falta.
//
// Deploy consultado: `gh run list --workflow implantar --status success --limit 1 --json headSha` (com timeout) e
// `git cat-file -e <sha>:<caminho>` para saber se a migração existe naquele commit.
//
// Decisão: hook PostToolUse que injeta additionalContext e usa decision "block" só para a migração duplicada · fonte:
// https://code.claude.com/docs/en/hooks (PostToolUse: additionalContext e decision "block" com reason) · escalável: a
// mesma conferência de deploy e o verificador de `servidor/comum/compat_migracao.py` para todo app, sem regra nova ·
// robusto: falha aberta (gh/rede/SHA ausente não bloqueia), com timeout e sem dado de fora da raiz · dinâmico: o SHA do
// último deploy com sucesso e o `git cat-file` decidem, sem lista de migrações.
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
const CITA_ESQUEMA = /\b(migra[çc][ãaõe](?:es?|o)|migrations?|colunas?|tabelas?|db_table|AddField|RemoveField|RenameField|AlterField|CreateModel|DeleteModel)\b/i;
const MAKEMIGRATIONS = /\bmakemigrations\b/;
const SO_CONFERE = /--check|--dry-run/;
const TIMEOUT_VERIFICADOR_MS = 20000;
const TIMEOUT_GH_MS = 8000;
const TIMEOUT_GIT_MS = 8000;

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
function verificar(arquivo, servidor = SERVIDOR) {
  const relativo = path.relative(servidor, arquivo).split(path.sep).join('/');
  if (relativo.startsWith('..') || path.isAbsolute(relativo)) return null;
  const resultado = spawnSync('python3', ['-m', 'comum.compat_migracao', relativo], {
    cwd: servidor,
    env: { ...process.env, PYTHONPATH: servidor, PYTHONIOENCODING: 'utf-8' },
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

// Executa um comando sem herdar stdin e com timeout; nunca lança.
function rodarComando(programa, argumentos, opcoes = {}) {
  const resultado = spawnSync(programa, argumentos, {
    cwd: opcoes.cwd || RAIZ,
    env: process.env,
    encoding: 'utf8',
    timeout: opcoes.timeout || TIMEOUT_GIT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (resultado.error || resultado.status !== 0) {
    return { ok: false, status: resultado.status, stdout: String(resultado.stdout || ''), stderr: String(resultado.stderr || '') };
  }
  return { ok: true, stdout: String(resultado.stdout || ''), stderr: String(resultado.stderr || '') };
}

// SHA do último run do workflow `implantar` com conclusão success; null quando não deu para consultar.
function shaDeployado(rodar = rodarComando) {
  const resultado = rodar(
    'gh',
    ['run', 'list', '--workflow', 'implantar', '--status', 'success', '--limit', '1', '--json', 'headSha'],
    { timeout: TIMEOUT_GH_MS },
  );
  if (!resultado.ok) return null;
  try {
    const lista = JSON.parse(resultado.stdout);
    if (!Array.isArray(lista) || !lista[0] || typeof lista[0].headSha !== 'string' || lista[0].headSha === '') return null;
    return lista[0].headSha;
  } catch {
    return null;
  }
}

function gitTemObjeto(sha, raiz, rodar) {
  return rodar('git', ['-C', raiz, 'cat-file', '-e', `${sha}^{commit}`], {}).ok;
}

// Lê a árvore do commit no SHA: só a listagem bem-sucedida prova presença ou ausência do caminho.
// Erro do git, objeto ausente ou árvore ilegível devolvem `indeterminado` (nunca `nao_deployada`).
function gitTemCaminho(sha, relativo, raiz, rodar) {
  const resultado = rodar('git', ['-C', raiz, 'ls-tree', '-z', sha, '--', `:(literal)${relativo}`], {});
  if (!resultado.ok) {
    return { estado: 'indeterminado', motivo: `git não conseguiu ler a árvore de ${sha.slice(0, 12)}` };
  }
  return { estado: resultado.stdout ? 'presente' : 'ausente' };
}

// Estado de deploy de um caminho: 'deployada', 'nao_deployada' ou 'indeterminado' (gh, rede, SHA ou árvore ausente no clone).
function conferirDeploy(relativo, deps = {}) {
  if (typeof relativo !== 'string' || relativo === '') return { estado: 'indeterminado', motivo: 'caminho da migração desconhecido' };
  const raiz = deps.raiz || RAIZ;
  const rodar = deps.rodarComando || rodarComando;
  const sha = deps.shaDeployado ? deps.shaDeployado(rodar) : shaDeployado(rodar);
  if (!sha) return { estado: 'indeterminado', motivo: 'gh não devolveu o SHA do último deploy com sucesso (sem gh, sem rede ou sem run)' };
  const existe = deps.shaExiste ? deps.shaExiste(sha) : gitTemObjeto(sha, raiz, rodar);
  if (!existe) return { estado: 'indeterminado', sha, motivo: `o SHA ${sha.slice(0, 12)} do deploy não existe neste clone` };
  const contem = deps.contemNoSha ? deps.contemNoSha(sha, relativo) : gitTemCaminho(sha, relativo, raiz, rodar);
  if (typeof contem === 'boolean') return { estado: contem ? 'deployada' : 'nao_deployada', sha };
  if (contem && contem.estado === 'presente') return { estado: 'deployada', sha };
  if (contem && contem.estado === 'ausente') return { estado: 'nao_deployada', sha };
  return {
    estado: 'indeterminado',
    sha,
    motivo: (contem && contem.motivo) || `não foi possível confirmar se ${relativo} existe no deploy ${sha.slice(0, 12)}`,
  };
}

function conferir(relativo, deps) {
  return (deps.conferirDeploy || conferirDeploy)(relativo, deps);
}

// Raiz do repositório a que a migração pertence: o prefixo antes de `servidor/<app>/migrations/`. Worktree fora de
// phati-dev tem a própria raiz; usar a do hook (RAIZ, por __dirname) fazia o caminho virar absoluto no `git cat-file`.
function raizDaMigracao(arquivo) {
  const caminho = path.resolve(arquivo).split(path.sep).join('/');
  const casa = /^(.*)\/servidor\/[^/]+\/migrations\/[0-9][^/]*\.py$/.exec(caminho);
  return casa ? (casa[1] || '/') : null;
}

function raizDe(arquivo, deps = {}) {
  return deps.raiz || raizDaMigracao(arquivo) || RAIZ;
}

function relativoAoRepo(arquivo, raiz = RAIZ) {
  const relativo = path.relative(raiz, path.resolve(arquivo)).split(path.sep).join('/');
  return relativo.startsWith('..') || path.isAbsolute(relativo) ? null : relativo;
}

// Migrações de um app em ordem numérica (0001, 0002, ...), pela pasta da migração dada.
function migracoesDoApp(arquivo) {
  let nomes = [];
  try { nomes = fs.readdirSync(path.dirname(arquivo)); } catch { return []; }
  return nomes
    .filter((nome) => /^[0-9][^/]*\.py$/.test(nome))
    .sort((a, b) => {
      const numero = (nome) => Number.parseInt(nome, 10) || 0;
      return numero(a) === numero(b) ? a.localeCompare(b) : numero(a) - numero(b);
    })
    .map((nome) => path.join(path.dirname(arquivo), nome));
}

function migracaoAnterior(arquivo) {
  const lista = migracoesDoApp(arquivo);
  const indice = lista.findIndex((caminho) => path.resolve(caminho) === path.resolve(arquivo));
  return indice > 0 ? lista[indice - 1] : null;
}

function arquivoRastreado(relativo, deps = {}) {
  if (typeof deps.rastreado === 'boolean') return deps.rastreado;
  if (!relativo) return false;
  const raiz = deps.raiz || RAIZ;
  const rodar = deps.rodarComando || rodarComando;
  return rodar('git', ['-C', raiz, 'ls-files', '--error-unmatch', '--', relativo], {}).ok;
}

function shaCurto(sha) {
  return sha ? ` ${String(sha).slice(0, 12)}` : '';
}

// Migração nova: a anterior do app precisa estar deployada; senão a mudança entra na anterior, não numa nova.
function avaliarNova(arquivo, deps) {
  const raiz = raizDe(arquivo, deps);
  const anterior = migracaoAnterior(arquivo);
  if (!anterior) return { partes: [], bloqueios: [] };
  const relativo = relativoAoRepo(arquivo, raiz) || arquivo;
  const anteriorRelativo = relativoAoRepo(anterior, raiz) || anterior;
  const estado = conferir(anteriorRelativo, { ...deps, raiz });
  if (estado.estado === 'nao_deployada') {
    return {
      partes: [],
      bloqueios: [`A migração anterior (${anteriorRelativo}) não está no deploy ativo${shaCurto(estado.sha)}. Apague `
        + `${relativo} e edite ${anteriorRelativo}: criar outra migração enquanto a anterior não foi deployada duplica a `
        + `mudança. ${TEXTO_ADITIVA}`],
    };
  }
  if (estado.estado === 'indeterminado') {
    return {
      partes: [`Não conferi se a migração anterior (${anteriorRelativo}) já está no deploy: ${estado.motivo}. `
        + 'Não bloqueei; confira antes de criar outra migração.'],
      bloqueios: [],
    };
  }
  return { partes: [], bloqueios: [] };
}

// Edição de migração existente: já deployada só muda em migração nova; não deployada (a última) segue livre.
function avaliarEdicao(arquivo, deps) {
  const raiz = raizDe(arquivo, deps);
  const relativo = relativoAoRepo(arquivo, raiz) || arquivo;
  const estado = conferir(relativo, { ...deps, raiz });
  if (estado.estado === 'deployada') {
    return [`A migração ${relativo} já está no deploy ativo${shaCurto(estado.sha)}. Não edite migração já deployada: `
      + `crie uma migração nova para a mudança. ${TEXTO_ADITIVA}`];
  }
  if (estado.estado === 'indeterminado') {
    return [`Não conferi se ${relativo} já está no deploy: ${estado.motivo}. Não bloqueei.`];
  }
  return [];
}

// Migrações escritas nos últimos minutos: o `makemigrations` acabou de gravá-las.
function migracoesRecentes(servidor = SERVIDOR) {
  const agora = Date.now();
  const achadas = [];
  let apps = [];
  try { apps = fs.readdirSync(servidor, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return achadas; }
  for (const app of apps) {
    const pasta = path.join(servidor, app, 'migrations');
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

// Núcleo: devolve { decision, reason } para bloqueio, { texto } para lembrete, ou null quando não há nada a dizer.
function analisar(entrada, deps = {}) {
  const ferramenta = entrada.tool_name;
  const entradaFerramenta = entrada.tool_input || {};
  const servidor = deps.servidor || SERVIDOR;
  if (ferramenta === 'Bash') {
    const comando = entradaFerramenta.command;
    if (typeof comando !== 'string' || !MAKEMIGRATIONS.test(comando) || SO_CONFERE.test(comando)) return null;
    const recentes = (deps.migracoesRecentes || migracoesRecentes)(servidor);
    const alvos = recentes.length ? recentes.map((m) => `servidor/${m}`).join(' ') : 'servidor/<app>/migrations/<NNNN>_<nome>.py';
    const comandoVerificador = `cd servidor && python3 -m comum.compat_migracao ${recentes.length ? recentes.join(' ') : '<app>/migrations/<NNNN>_<nome>.py'}`;
    const partes = [
      `makemigrations rodou. ${TEXTO_ADITIVA}`,
      `Comando do verificador (rc 0 antes de fechar a tarefa): ${comandoVerificador}`,
      `(arquivos: ${alvos})`,
    ];
    const bloqueios = [];
    for (const recente of recentes) {
      const avaliacao = avaliarNova(path.join(servidor, recente), deps);
      partes.push(...avaliacao.partes);
      bloqueios.push(...avaliacao.bloqueios);
    }
    if (bloqueios.length) return { decision: 'block', reason: [...partes, ...bloqueios].join('\n') };
    return { texto: partes.join('\n') };
  }
  if (ferramenta !== 'Edit' && ferramenta !== 'Write') return null;
  const alvo = entradaFerramenta.file_path;
  if (typeof alvo !== 'string') return null;
  const caminho = alvo.replace(/\\/g, '/');
  if (MIGRACAO.test(caminho)) {
    const raiz = raizDe(alvo, deps);
    const partes = [];
    const servidorDaMigracao = deps.servidor || path.join(raiz, 'servidor');
    const verificado = verificar(alvo, servidorDaMigracao);
    if (verificado) partes.push(verificado);
    const relativo = relativoAoRepo(alvo, raiz);
    const nova = !arquivoRastreado(relativo, { ...deps, raiz });
    const avaliacao = nova ? avaliarNova(alvo, deps) : { partes: avaliarEdicao(alvo, deps), bloqueios: [] };
    partes.push(...avaliacao.partes);
    if (avaliacao.bloqueios.length) return { decision: 'block', reason: [...partes, ...avaliacao.bloqueios].join('\n\n') };
    return partes.length ? { texto: partes.join('\n\n') } : null;
  }
  if (SPEC.test(caminho)) {
    let conteudo = typeof entradaFerramenta.content === 'string' ? entradaFerramenta.content : null;
    if (conteudo === null) {
      try { conteudo = fs.readFileSync(alvo, 'utf8'); } catch { return null; }
    }
    const texto = mensagemSpec(caminho, conteudo);
    return texto ? { texto } : null;
  }
  return null;
}

module.exports = {
  analisar,
  interpretar,
  mensagemSpec,
  shaDeployado,
  conferirDeploy,
  migracaoAnterior,
  MIGRACAO,
  SPEC,
};

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try { entrada = JSON.parse(raw); } catch { process.exit(0); }
    if (!entrada || typeof entrada !== 'object') process.exit(0);
    try {
      const resultado = analisar(entrada);
      if (resultado && resultado.decision) process.stdout.write(`${JSON.stringify(resultado)}\n`);
      else if (resultado && resultado.texto) process.stdout.write(`${contexto(resultado.texto)}\n`);
    } catch { /* falha aberta: lembrete nunca quebra a edição */ }
    process.exit(0);
  });
}
