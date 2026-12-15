#!/usr/bin/env node
'use strict';

// Varre PRs abertas e publica apenas o pedido exato, quando o limite informado pelo CodeRabbit venceu.
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const TEXTO_PEDIDO = '@coderabbitai full review';
const PRAZO_PADRAO_SEG = 3600;
const MARGEM_SEG = 120;
const TETO_TENTATIVAS = 5;
const RAIZ = path.resolve(__dirname, '..');
const GH_PADRAO = 'gh';
function agora() { return process.env.PHATI_CODERABBIT_AGORA ? new Date(process.env.PHATI_CODERABBIT_AGORA) : new Date(); }
function comandoGh() { return process.env.PHATI_CODERABBIT_GH || GH_PADRAO; }
function gh(argumentos) { return spawnSync(comandoGh(), ['api', ...argumentos], { cwd: RAIZ, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }); }
function ghJson(argumentos) { const r = gh(argumentos); if (r.error || r.status !== 0) throw new Error('gh api falhou'); try { return JSON.parse(r.stdout); } catch { throw new Error('gh api devolveu JSON inválido'); } }
function ghLista(url) { const valor = ghJson([url, '--paginate', '--slurp']); return Array.isArray(valor) && valor.every(Array.isArray) ? valor.flat() : valor; }
function numeroSeguro(valor, padrao = 0) { const n = Number(valor); return Number.isSafeInteger(n) && n >= 0 ? n : padrao; }
function prazoSegundos(texto) {
  const unidades = { h: 3600, hour: 3600, hours: 3600, hora: 3600, horas: 3600, min: 60, minute: 60, minutes: 60, minuto: 60, minutos: 60, s: 1, sec: 1, second: 1, seconds: 1, segundo: 1, segundos: 1 };
  const encontrados = [...String(texto || '').toLowerCase().matchAll(/(\d+)\s*([a-z]+)/g)];
  let reconhecido = false;
  const total = encontrados.reduce((soma, [, numero, unidade]) => {
    if (!Object.hasOwn(unidades, unidade)) return soma;
    reconhecido = true;
    return soma + numeroSeguro(numero) * unidades[unidade];
  }, 0);
  return reconhecido ? total : PRAZO_PADRAO_SEG;
}
function eAvisoCodeRabbit(item) {
  const corpo = String(item?.body || '').trim();
  if (String(item?.user?.login || '').toLowerCase() !== 'coderabbitai[bot]') return false;
  const formatoAntigo = corpo.startsWith('<!-- coderabbit-ai-generated:v1 -->') && corpo.includes('<!-- This is an auto-generated reply by CodeRabbit -->') && corpo.includes('Your included review limit is currently reached') && corpo.includes('Your next included review will be available in ');
  const comandoManualLimitado = /<!-- CodeRabbit review command invocation:/i.test(corpo)
    && /Action not completed/i.test(corpo)
    && /Review rate limited\./i.test(corpo);
  const limiteAtingido = corpo.split('\n').some((linha) => /^>?\s*## Review limit reached\b/i.test(linha));
  return formatoAntigo || comandoManualLimitado || limiteAtingido;
}
function dataItem(item) { const d = new Date(item?.updated_at || item?.created_at || 0); return Number.isNaN(d.getTime()) ? null : d; }
function avisosCodeRabbit(comentarios) { return comentarios.filter(eAvisoCodeRabbit).map((item) => ({ id: String(item.id), criadoEm: dataItem(item), prazo: prazoSegundos(item.body) })).filter((item) => item.criadoEm).sort((a, b) => a.criadoEm - b.criadoEm); }
function pedidoDepois(comentarios, depoisDe) { const limite = new Date(depoisDe).getTime(); return comentarios.some((item) => String(item.body || '').trim() === TEXTO_PEDIDO && new Date(item.created_at || 0).getTime() > limite); }
function segundosAguardar(aviso, referencia = agora()) { return Math.max(0, Math.ceil((aviso.criadoEm.getTime() + (aviso.prazo + MARGEM_SEG) * 1000 - referencia.getTime()) / 1000)); }
function dadosPR(repo, pr) { return { pull: ghJson([`repos/${repo}/pulls/${pr}`]), comentarios: ghLista(`repos/${repo}/issues/${pr}/comments?per_page=100`), commits: ghLista(`repos/${repo}/pulls/${pr}/commits?per_page=100`) }; }
function dataCabeca(snapshot) { const c = snapshot.commits.find((item) => item.sha === snapshot.pull.head?.sha); return new Date(c?.commit?.committer?.date || c?.commit?.author?.date || snapshot.pull.updated_at || 0); }
function publicar(repo, pr) { const r = gh([`repos/${repo}/issues/${pr}/comments`, '--method', 'POST', '-f', `body=${TEXTO_PEDIDO}`]); return !r.error && r.status === 0; }
function verificarPR(repo, pr, referencia = agora()) {
  const s = dadosPR(repo, pr);
  if (s.pull.state !== 'open' || !s.pull.head?.sha) return { publicado: false, motivo: 'PR fechada' };
  const aviso = avisosCodeRabbit(s.comentarios).at(-1);
  if (!aviso || pedidoDepois(s.comentarios, aviso.criadoEm)) return { publicado: false, motivo: 'sem aviso aplicável' };
  if (segundosAguardar(aviso, referencia) > 0) return { publicado: false, motivo: 'ainda no prazo' };
  const cabeca = dataCabeca(s).getTime();
  const pedidos = s.comentarios.filter((item) => String(item.body || '').trim() === TEXTO_PEDIDO && new Date(item.created_at || 0).getTime() >= cabeca).length;
  if (pedidos >= TETO_TENTATIVAS) return { publicado: false, motivo: 'teto atingido' };
  return publicar(repo, pr) ? { publicado: true } : { publicado: false, motivo: 'gh api falhou' };
}
function repositorio(argv) { const i = argv.indexOf('--repo'); if (i !== -1 && argv[i + 1]) return argv[i + 1]; if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY; const r = spawnSync(comandoGh(), ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd: RAIZ, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }); return !r.error && r.status === 0 ? r.stdout.trim() : ''; }
function varrer(repo, referencia = agora()) {
  if (!repo) return { publicados: 0, falhas: 1 };
  let prs;
  try { prs = ghLista(`repos/${repo}/pulls?state=open&per_page=100`); } catch { return { publicados: 0, falhas: 1 }; }
  let publicados = 0;
  let falhas = 0;
  for (const pr of Array.isArray(prs) ? prs : []) {
    try {
      const resultado = verificarPR(repo, pr.number, referencia);
      if (resultado.publicado) publicados += 1;
      else if (resultado.motivo === 'gh api falhou') falhas += 1;
    } catch { falhas += 1; }
  }
  return { publicados, falhas };
}
function main(argv = process.argv.slice(2)) { return argv.includes('--varrer') ? varrer(repositorio(argv)) : { publicados: 0, falhas: 0, motivo: 'use --varrer' }; }
if (require.main === module) { try { const resultado = main(); process.stdout.write(`${JSON.stringify(resultado)}\n`); process.exitCode = resultado.falhas > 0 ? 1 : 0; } catch (e) { process.stderr.write(`coderabbit-revisao: ${e.message}\n`); process.stdout.write('{"publicados":0,"falhas":1}\n'); process.exitCode = 1; } }
module.exports = { TEXTO_PEDIDO, PRAZO_PADRAO_SEG, MARGEM_SEG, TETO_TENTATIVAS, prazoSegundos, eAvisoCodeRabbit, avisosCodeRabbit, pedidoDepois, segundosAguardar, verificarPR, varrer };
