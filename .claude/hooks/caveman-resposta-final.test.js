const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// Caminho relativo ao proprio arquivo: a suite tem de testar o hook versionado
// no repo, nao a copia antiga em ~/.claude/hooks (spec 101, F0.7.2).
const HOOK = path.join(__dirname, 'caveman-resposta-final.js');

// spawnSync devolve stdout e stderr mesmo com exit 0; o hook escreve linha de
// aviso em stderr quando permite a parada por falha de leitura.
function rodar(stdin) {
  const r = spawnSync('node', [HOOK], { input: stdin, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// Registros no formato do transcript JSONL do Claude Code (conferido em
// ~/.claude/projects/*/*.jsonl, 2026-12-10): `type` user/assistant e
// `message.content` (string no prompt; lista de blocos no assistente).
const usuario = (texto) => ({ type: 'user', message: { role: 'user', content: texto } });
const resultadoFerramenta = () => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] },
});
const assistente = (...blocos) => ({ type: 'assistant', message: { role: 'assistant', content: blocos } });
const txt = (t) => ({ type: 'text', text: t });
const ferramenta = () => ({ type: 'tool_use', id: 'x', name: 'Bash', input: {} });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resposta-final-'));
let seq = 0;

/** Grava o transcript JSONL e devolve a entrada do hook apontando para ele. */
function entradaCom(registros, extra = {}) {
  seq += 1;
  const caminho = path.join(dir, `t${seq}.jsonl`);
  fs.writeFileSync(caminho, registros.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n'));
  return JSON.stringify({ transcript_path: caminho, hook_event_name: 'Stop', ...extra });
}

const longo = 'a'.repeat(400);
const DUAS_LINHAS = 'a\nb';
const AVISO_VAZIO = '[resposta-final] resposta final vazia, parada permitida\n';
const CASES = [
  [
    'parada com texto vazio (só ferramenta) permite e grava linha em stderr',
    entradaCom([usuario('faz'), assistente(ferramenta())]),
    (r) => r.code === 0 && r.stderr === AVISO_VAZIO,
  ],
  [
    '"ok" permite',
    entradaCom([usuario('faz'), assistente(txt('ok'))]),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    '"Continuando." permite (caixa e pontuação)',
    entradaCom([usuario('faz'), assistente(txt('Continuando.'))]),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    '"Aguardo!" permite (caixa e pontuação)',
    entradaCom([usuario('faz'), assistente(txt('Aguardo!'))]),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    '"não" permite (vocabulário preferido)',
    entradaCom([usuario('faz'), assistente(txt('não'))]),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    '1 linha de 400 caracteres permite (a medida é linha, não caracteres)',
    entradaCom([usuario('faz'), assistente(txt(longo))]),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    'duas linhas bloqueia',
    entradaCom([usuario('faz'), assistente(txt(DUAS_LINHAS))]),
    (r) => r.code === 2,
  ],
  [
    'texto longo de duas linhas bloqueia e cita "mais de 1 linha"',
    entradaCom([usuario('faz'), assistente(txt(longo + '\n' + longo))]),
    (r) => r.code === 2 && r.stderr.includes('mais de 1 linha'),
  ],
  [
    'texto longo com rc=1 e comando em segunda linha permite',
    entradaCom([
      usuario('roda o teste'),
      assistente(txt('a'.repeat(100) + '\nFalha: `rtk npm test` saiu com rc=1.')),
    ]),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    'texto longo com aviso de segurança em segunda linha permite',
    entradaCom([usuario('faz'), assistente(txt('a'.repeat(100) + '\nAviso de segurança: token exposto.'))]),
    (r) => r.code === 0,
  ],
  [
    'texto longo com ação irreversível em segunda linha permite',
    entradaCom([usuario('faz'), assistente(txt('a'.repeat(100) + '\nIsso é irreversível, confirme.'))]),
    (r) => r.code === 0,
  ],
  [
    'texto longo de commit em segunda linha permite',
    entradaCom([usuario('faz'), assistente(txt('a'.repeat(100) + '\nCommit feito na branch.'))]),
    (r) => r.code === 0,
  ],
  [
    'stop_hook_active true permite mesmo com duas linhas',
    entradaCom([usuario('faz'), assistente(txt(DUAS_LINHAS))], { stop_hook_active: true }),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    'transcript inexistente permite e avisa em stderr',
    JSON.stringify({ transcript_path: path.join(dir, 'nao-existe.jsonl') }),
    (r) => r.code === 0 && r.stderr.includes('transcript ilegível'),
  ],
  [
    'linha de transcript sem JSON permite e avisa em stderr',
    entradaCom(['isto não é json']),
    (r) => r.code === 0 && r.stderr.includes('transcript ilegível'),
  ],
  [
    'transcript de formato desconhecido permite e avisa em stderr',
    entradaCom([{ foo: 1 }]),
    (r) => r.code === 0 && r.stderr.includes('formato desconhecido'),
  ],
  [
    'payload que não é JSON permite e avisa em stderr',
    'isto não é json',
    (r) => r.code === 0 && r.stderr.includes('payload inválido'),
  ],
  [
    'payload vazio permite e avisa em stderr',
    '',
    (r) => r.code === 0 && r.stderr.includes('payload inválido'),
  ],
  [
    'só o último turno conta: duas linhas de turno antigo não bloqueiam',
    entradaCom([usuario('a'), assistente(txt(DUAS_LINHAS)), usuario('oi'), assistente(txt('ok'))]),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    'blocos de texto do mesmo turno são somados em linhas (duas linhas bloqueia)',
    entradaCom([usuario('faz'), assistente(txt('a'.repeat(25)), txt('a'.repeat(25)))]),
    (r) => r.code === 2,
  ],
  [
    'resultado de ferramenta não inicia novo turno (duas linhas bloqueia)',
    entradaCom([
      usuario('faz'),
      assistente(txt('a'.repeat(30))),
      resultadoFerramenta(),
      assistente(txt('a'.repeat(30))),
    ]),
    (r) => r.code === 2,
  ],
  [
    'saída de bloqueio emite decision block no stdout',
    entradaCom([usuario('faz'), assistente(txt(DUAS_LINHAS))]),
    (r) => JSON.parse(r.stdout).decision === 'block',
  ],
  [
    'mensagem nomeia exceções, negação, vocabulário e caveman/ponytail obrigatórios',
    entradaCom([usuario('faz'), assistente(txt(DUAS_LINHAS))]),
    (r) =>
      r.stderr.includes('caveman ultracave') &&
      r.stderr.includes('ponytail ultra') &&
      r.stderr.includes('obrigatórios') &&
      r.stderr.includes('irreversível') &&
      r.stderr.includes('commit') &&
      r.stderr.includes('negação') &&
      r.stderr.includes('falha (com o erro e comando, saída ou rc)') &&
      r.stderr.includes('sim, não, seguindo, continuando') &&
      r.stderr.includes('ok, pronto, aguardo, parado'),
  ],
  [
    'mensagem manda perguntar por AskUserQuestion e cabe em 400 caracteres',
    entradaCom([usuario('faz'), assistente(txt(DUAS_LINHAS))]),
    (r) => r.stderr.includes('AskUserQuestion') && r.stderr.length <= 400,
  ],
  [
    'campo last_assistant_message de 1 linha permite (transcript inexistente, campo tem precedência)',
    JSON.stringify({ last_assistant_message: 'ok', transcript_path: path.join(dir, 'nao-existe.jsonl') }),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    'campo last_assistant_message com duas linhas bloqueia (transcript inexistente, campo tem precedência)',
    JSON.stringify({ last_assistant_message: DUAS_LINHAS, transcript_path: path.join(dir, 'nao-existe.jsonl') }),
    (r) => r.code === 2 && r.stderr.includes('mais de 1 linha'),
  ],
  [
    'campo last_assistant_message vazio permite e grava linha em stderr',
    JSON.stringify({ last_assistant_message: '' }),
    (r) => r.code === 0 && r.stderr === AVISO_VAZIO,
  ],
  [
    'campo last_assistant_message ausente cai no transcript (duas linhas bloqueia)',
    entradaCom([usuario('faz'), assistente(txt(DUAS_LINHAS))]),
    (r) => r.code === 2,
  ],
  [
    'campo ausente e transcript ausente permite e avisa em stderr',
    JSON.stringify({ transcript_path: path.join(dir, 'nao-existe.jsonl') }),
    (r) => r.code === 0 && r.stderr.includes('transcript ilegível'),
  ],
  [
    '"pr" solto em segunda linha não libera texto (bloqueia)',
    JSON.stringify({ last_assistant_message: 'a'.repeat(100) + '\npr do time ficou pronto.' }),
    (r) => r.code === 2,
  ],
  [
    '"PR #12" em segunda linha libera texto',
    JSON.stringify({ last_assistant_message: 'a'.repeat(100) + '\nVeja o PR #12 agora.' }),
    (r) => r.code === 0,
  ],
  [
    'caminho de doc (docs/ ou .md) em segunda linha libera texto',
    JSON.stringify({ last_assistant_message: 'a'.repeat(100) + '\nAjustei docs/regras.md aqui.' }),
    (r) => r.code === 0,
  ],
  [
    'fecho ponytail: corpo em 1 linha e "Pulei" na última permite (2 linhas)',
    entradaCom([usuario('faz'), assistente(txt('Seguindo.\nPulei: testes de borda. Risco: baixo.'))]),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    'fecho ponytail com last_assistant_message permite (campo tem precedência)',
    JSON.stringify({ last_assistant_message: 'Pronto.\nPulei: nada. Risco: nenhum.' }),
    (r) => r.code === 0,
  ],
  [
    'fecho ponytail em 2 blocos de texto do mesmo turno permite',
    entradaCom([usuario('faz'), assistente(txt('Pronto.'), txt('Pulei: nada. Risco: nenhum.'))]),
    (r) => r.code === 0,
  ],
  [
    'fecho ponytail sem corpo de 1 linha ainda é 2 linhas e permite',
    entradaCom([usuario('faz'), assistente(txt('Pulei: nada. Risco: nenhum.'))]),
    (r) => r.code === 0,
  ],
  [
    '2 linhas sem fecho Pulei cobra (regra de 1 linha continua)',
    entradaCom([usuario('faz'), assistente(txt('Seguindo.\nDetalhe sem fecho.'))]),
    (r) => r.code === 2,
  ],
  [
    '3 linhas com fecho Pulei na última cobra',
    entradaCom([usuario('faz'), assistente(txt('a\nb\nPulei: x. Risco: y.'))]),
    (r) => r.code === 2,
  ],
  [
    'fecho Pulei fora da última linha cobra',
    entradaCom([usuario('faz'), assistente(txt('Pulei: x. Risco: y.\nb'))]),
    (r) => r.code === 2,
  ],
  [
    'palavra Pulei sem ser início da linha cobra (2 linhas)',
    entradaCom([usuario('faz'), assistente(txt('Seguindo.\nNão pulei nada aqui.'))]),
    (r) => r.code === 2,
  ],
  [
    'fecho ponytail não libera 3 linhas com Pulei no meio',
    entradaCom([usuario('faz'), assistente(txt('a\nPulei: x. Risco: y.\nc'))]),
    (r) => r.code === 2,
  ],
  [
    'mensagem de bloqueio cita o fecho "Pulei"',
    entradaCom([usuario('faz'), assistente(txt(DUAS_LINHAS))]),
    (r) => r.stderr.includes('Pulei: X. Risco: Y.'),
  ],
];

let fails = 0;
try {
  for (const [name, stdin, ok] of CASES) {
    const r = rodar(stdin);
    let passou = false;
    try {
      passou = ok(r);
    } catch {
      passou = false;
    }
    if (!passou) fails += 1;
    console.log(`${passou ? 'ok   ' : 'FALHA'} ${name} -> exit ${r.code}`);
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(fails === 0 ? `\n${CASES.length}/${CASES.length} OK` : `\n${fails} FALHA(S)`);
process.exit(fails === 0 ? 0 : 1);
