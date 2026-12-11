#!/usr/bin/env node
// Atualização das skills do skills-lock.json (npm run skills:verificar / skills:atualizar).
//
// verificar: só lê. Para cada entrada do lock com fonte remota, compara o commit travado com o HEAD
// remoto da fonte (`git ls-remote`). Não altera nada.
// atualizar: usa o mecanismo nativo do CLI `skills` (`npx skills update <skills> -p -y`, doc em
// https://github.com/vercel-labs/skills, README "Update"). Roda numa cópia temporária (lock e
// .agents/skills das skills remotas), mostra o diff de cada SKILL.md e do lock (SHA antigo → novo) e só
// grava no repositório com `--aplicar`. Sem `--aplicar` nada muda no repositório.
// Depois de gravar, rode o revisor-pre-commit de novo: a origem registrada no marcador mudou.
//
// Entrada `source: "local"` (manutenção manual) não entra na atualização nem na consulta remota.
//
// Falha aberta: nenhuma. Erro de rede, de update ou de git nega (rc 1) e diz qual skill.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { lerLock, raizRepo } = require(path.join(__dirname, 'revisao-pre-commit.js'));

const SHA = /^[0-9a-f]{40}$/;

// Versão do CLI `skills` fixada (medida: `npx --yes skills@1.10.1 --version` = 1.10.1, em 2026-12-11).
// Trocar só com revisão do lock: a versão do CLI muda o que o update grava.
const CLI_SKILLS = 'skills@1.10.1';

// Variáveis que o npx e o gh precisam; o resto do ambiente não entra no CLI.
const VARS_PERMITIDAS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'GH_TOKEN', 'GH_CONFIG_DIR', 'GH_HOST', 'NPM_CONFIG_USERCONFIG', 'npm_config_cache', 'npm_config_userconfig'];

// HEAD remoto da fonte (owner/repo) via git ls-remote. Lança erro se falhar. Injetável nos testes.
function consultarRemoto(fonte) {
  const r = spawnSync('git', ['ls-remote', `https://github.com/${fonte}.git`, 'HEAD'], { encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw new Error(`git ls-remote falhou para ${fonte}: ${(r.stderr || '').trim()}`);
  const sha = (r.stdout || '').split(/\s+/)[0];
  if (!SHA.test(sha || '')) throw new Error(`HEAD de ${fonte} não lido: ${JSON.stringify(r.stdout)}`);
  return sha;
}

// Só leitura. Devolve uma linha por skill remota: { skill, fonte, atual, remoto, nova } ou { skill, erro }.
function verificarVersoes(raiz, consultar = consultarRemoto) {
  const lock = lerLock(raiz);
  if (!lock) return [{ skill: '(lock)', erro: 'skills-lock.json ausente ou ilegível' }];
  const linhas = [];
  for (const [skill, e] of Object.entries(lock)) {
    if (e.source === 'local') continue;
    try {
      const remoto = consultar(e.source);
      linhas.push({ skill, fonte: e.source, atual: e.commit, remoto, nova: remoto !== e.commit });
    } catch (erro) {
      linhas.push({ skill, fonte: e.source, erro: erro.message });
    }
  }
  return linhas;
}

// Ambiente do `npx skills`: sem telemetria (DISABLE_TELEMETRY e DO_NOT_TRACK).
// Ambiente mínimo do CLI: só as variáveis de VARS_PERMITIDAS que existem, mais telemetria desligada.
function envSemTelemetria(base) {
  const env = {};
  for (const k of VARS_PERMITIDAS) if (base[k] !== undefined) env[k] = base[k];
  return { ...env, DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' };
}

// Execução real do CLI `skills` na cópia temporária. Injetável nos testes (sem rede).
function executarUpdateNativo(dir, nomes) {
  const r = spawnSync('npx', ['--yes', CLI_SKILLS, 'update', ...nomes, '-p', '-y'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: envSemTelemetria(process.env) });
  return { status: r.status, saida: `${r.stdout || ''}${r.stderr || ''}` };
}

function diffArquivos(a, b, log) {
  const r = spawnSync('git', ['diff', '--no-index', '--', a, b], { encoding: 'utf8' });
  log(r.stdout && r.stdout.length ? r.stdout : '(sem diferença)');
}

// Atualiza na cópia temporária, mostra o diff e grava só com `aplicar`. Devolve { ok, motivo?, mudou, aplicado }.
function atualizarSkills({ raiz, aplicar = false, executarUpdate = executarUpdateNativo, log = console.log }) {
  const lockAntigo = lerLock(raiz);
  if (!lockAntigo) return { ok: false, motivo: 'skills-lock.json ausente ou ilegível', mudou: false, aplicado: false };
  const nomes = Object.keys(lockAntigo).filter((s) => lockAntigo[s].source !== 'local');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-atualizar-'));
  try {
    fs.copyFileSync(path.join(raiz, 'skills-lock.json'), path.join(tmp, 'skills-lock.json'));
    for (const s of nomes) {
      const origem = path.join(raiz, '.agents', 'skills', s);
      if (fs.existsSync(origem)) fs.cpSync(origem, path.join(tmp, '.agents', 'skills', s), { recursive: true });
    }
    if (nomes.length) {
      const r = executarUpdate(tmp, nomes);
      if (r.status !== 0) return { ok: false, motivo: `skills update falhou (rc ${r.status}): ${r.saida.trim().slice(-400)}`, mudou: false, aplicado: false };
    }
    const lockNovo = JSON.parse(fs.readFileSync(path.join(tmp, 'skills-lock.json'), 'utf8')).skills;
    const mudou = [];
    for (const s of nomes) {
      const antes = lockAntigo[s].commit;
      const depois = (lockNovo[s] || {}).commit;
      if (antes !== depois) mudou.push({ skill: s, antes, depois });
    }
    if (!mudou.length) {
      log('Nenhuma versão nova nas skills do lock. Nada a gravar.');
      return { ok: true, mudou: false, aplicado: false };
    }
    for (const m of mudou) log(`${m.skill}: ${m.antes} -> ${m.depois}`);
    log('--- skills-lock.json ---');
    diffArquivos(path.join(raiz, 'skills-lock.json'), path.join(tmp, 'skills-lock.json'), log);
    for (const m of mudou) {
      log(`--- SKILL.md de ${m.skill} ---`);
      diffArquivos(path.join(raiz, '.agents', 'skills', m.skill, 'SKILL.md'), path.join(tmp, '.agents', 'skills', m.skill, 'SKILL.md'), log);
    }
    if (!aplicar) {
      log('Nada gravado no repositório. Para aceitar: npm run skills:atualizar -- --aplicar');
      return { ok: true, mudou: true, aplicado: false };
    }
    fs.copyFileSync(path.join(tmp, 'skills-lock.json'), path.join(raiz, 'skills-lock.json'));
    // Substitui o diretório inteiro: arquivo removido na origem sai do destino (não só cpSync por cima).
    for (const m of mudou) {
      const destino = path.join(raiz, '.agents', 'skills', m.skill);
      fs.rmSync(destino, { recursive: true, force: true });
      fs.cpSync(path.join(tmp, '.agents', 'skills', m.skill), destino, { recursive: true });
    }
    log('Gravado. Rode o revisor-pre-commit de novo: a origem registrada no marcador mudou.');
    return { ok: true, mudou: true, aplicado: true };
  } catch (erro) {
    return { ok: false, motivo: erro.message, mudou: false, aplicado: false };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function main(argv) {
  const raiz = raizRepo(process.cwd());
  if (!raiz) {
    console.error('skills: fora de repositório git');
    return 2;
  }
  const [sub, ...resto] = argv;
  if (sub === 'verificar') {
    const linhas = verificarVersoes(raiz);
    let rc = 0;
    for (const l of linhas) {
      if (l.erro) {
        rc = 1;
        console.log(`${l.skill}: não consultado (${l.erro})`);
      } else if (l.nova) {
        console.log(`${l.skill}: versão nova disponível em ${l.fonte}: ${l.atual} -> ${l.remoto}`);
      } else {
        console.log(`${l.skill}: em dia (${l.atual})`);
      }
    }
    return rc;
  }
  if (sub === 'atualizar') {
    const r = atualizarSkills({ raiz, aplicar: resto.includes('--aplicar') });
    if (!r.ok) {
      console.error(`skills: ${r.motivo}`);
      return 1;
    }
    const t = spawnSync('node', ['--test', 'scripts/revisao-pre-commit.test.js', '.claude/hooks/revisao-pre-commit-gate.test.js'], { cwd: raiz, stdio: 'inherit' });
    return t.status === 0 ? 0 : 1;
  }
  console.error('uso: node scripts/skills-lock.js verificar | atualizar [--aplicar]');
  return 2;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { consultarRemoto, verificarVersoes, atualizarSkills, envSemTelemetria, CLI_SKILLS };
