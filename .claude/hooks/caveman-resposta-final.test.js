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
const CASES = [
  [
    'parada com texto vazio (só ferramenta) permite',
    entradaCom([usuario('faz'), assistente(ferramenta())]),
    (r) => r.code === 0 && r.stderr === '',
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
    'exatamente 40 caracteres permite (limite inclusivo)',
    entradaCom([usuario('faz'), assistente(txt('a'.repeat(40)))]),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    '41 caracteres bloqueia (limite de 40)',
    entradaCom([usuario('faz'), assistente(txt('a'.repeat(41)))]),
    (r) => r.code === 2,
  ],
  [
    'texto de 400 caracteres bloqueia',
    entradaCom([usuario('faz'), assistente(txt(longo))]),
    (r) => r.code === 2 && r.stderr.includes('Resposta longa demais'),
  ],
  [
    'texto longo com rc=1 e comando permite',
    entradaCom([
      usuario('roda o teste'),
      assistente(txt('a'.repeat(100) + ' Falha: `rtk npm test` saiu com rc=1.')),
    ]),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    'texto longo com aviso de segurança permite',
    entradaCom([usuario('faz'), assistente(txt('a'.repeat(100) + ' Aviso de segurança: token exposto.'))]),
    (r) => r.code === 0,
  ],
  [
    'texto longo com ação irreversível permite',
    entradaCom([usuario('faz'), assistente(txt('a'.repeat(100) + ' Isso é irreversível, confirme.'))]),
    (r) => r.code === 0,
  ],
  [
    'texto longo de commit permite',
    entradaCom([usuario('faz'), assistente(txt('a'.repeat(100) + ' Commit feito na branch.'))]),
    (r) => r.code === 0,
  ],
  [
    'stop_hook_active true permite mesmo com texto longo',
    entradaCom([usuario('faz'), assistente(txt(longo))], { stop_hook_active: true }),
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
    'só o último turno conta: texto longo de turno antigo não bloqueia',
    entradaCom([usuario('a'), assistente(txt(longo)), usuario('oi'), assistente(txt('ok'))]),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    'blocos de texto do mesmo turno são somados (50 caracteres bloqueia)',
    entradaCom([usuario('faz'), assistente(txt('a'.repeat(25)), txt('a'.repeat(25)))]),
    (r) => r.code === 2,
  ],
  [
    'resultado de ferramenta não inicia novo turno (61 caracteres bloqueia)',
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
    entradaCom([usuario('faz'), assistente(txt(longo))]),
    (r) => JSON.parse(r.stdout).decision === 'block',
  ],
  [
    'mensagem nomeia exceções, negação e caveman/ponytail obrigatórios',
    entradaCom([usuario('faz'), assistente(txt(longo))]),
    (r) =>
      r.stderr.includes('caveman ultracave') &&
      r.stderr.includes('ponytail ultra') &&
      r.stderr.includes('obrigatórios') &&
      r.stderr.includes('irreversível') &&
      r.stderr.includes('commit') &&
      r.stderr.includes('negação') &&
      r.stderr.includes('falha (comando, saída, rc)'),
  ],
  [
    'mensagem manda perguntar por AskUserQuestion e cabe em 400 caracteres',
    entradaCom([usuario('faz'), assistente(txt(longo))]),
    (r) => r.stderr.includes('AskUserQuestion') && r.stderr.length <= 400,
  ],
  [
    'campo last_assistant_message curto permite (transcript inexistente, campo tem precedência)',
    JSON.stringify({ last_assistant_message: 'ok', transcript_path: path.join(dir, 'nao-existe.jsonl') }),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    'campo last_assistant_message longo bloqueia (transcript inexistente, campo tem precedência)',
    JSON.stringify({ last_assistant_message: longo, transcript_path: path.join(dir, 'nao-existe.jsonl') }),
    (r) => r.code === 2 && r.stderr.includes('Resposta longa demais'),
  ],
  [
    'campo last_assistant_message vazio permite',
    JSON.stringify({ last_assistant_message: '' }),
    (r) => r.code === 0 && r.stderr === '',
  ],
  [
    'campo last_assistant_message ausente cai no transcript (400 caracteres bloqueia)',
    entradaCom([usuario('faz'), assistente(txt(longo))]),
    (r) => r.code === 2,
  ],
  [
    'campo ausente e transcript ausente permite e avisa em stderr',
    JSON.stringify({ transcript_path: path.join(dir, 'nao-existe.jsonl') }),
    (r) => r.code === 0 && r.stderr.includes('transcript ilegível'),
  ],
  [
    '"pr" solto não libera texto longo (bloqueia)',
    JSON.stringify({ last_assistant_message: 'a'.repeat(100) + ' pr do time ficou pronto.' }),
    (r) => r.code === 2,
  ],
  [
    '"PR #12" libera texto longo',
    JSON.stringify({ last_assistant_message: 'a'.repeat(100) + ' Veja o PR #12 agora.' }),
    (r) => r.code === 0,
  ],
  [
    'caminho de doc (docs/ ou .md) libera texto longo',
    JSON.stringify({ last_assistant_message: 'a'.repeat(100) + ' Ajustei docs/regras.md aqui.' }),
    (r) => r.code === 0,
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
