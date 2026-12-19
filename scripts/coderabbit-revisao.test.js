'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { prazoSegundos, eAvisoCodeRabbit, avisosCodeRabbit, pedidoDepois, segundosAguardar, verificarPR, TETO_TENTATIVAS } = require('./coderabbit-revisao.js');

const textoAviso = (p) => `<!-- coderabbit-ai-generated:v1 -->\n\n<!-- This is an auto-generated reply by CodeRabbit -->\nYour included review limit is currently reached under our [Fair Usage Limits Policy](https://docs.coderabbit.ai/management/rate-limits#fair-usage-limits-policy). This review may still proceed through usage-based billing if eligible. Your next included review will be available in ${p}.`;
const avisoManual = (p, prefixo = '') => `${prefixo}<!-- coderabbit-ai-generated:v1 -->\n<!-- This is an auto-generated reply by CodeRabbit -->\n<!-- CodeRabbit review command invocation: v2:fixture -->\n<details>\n<summary>Action not completed</summary>\n<dl><dd><br>\nReview rate limited.\n\n---\n\nYour included review limit is currently reached under our [Fair Usage Limits Policy](https://docs.coderabbit.ai/management/rate-limits#fair-usage-limits-policy). This review may still proceed through usage-based billing if eligible. Your next included review will be available in ${p}.\n</dd></dl>\n</details>`;
const avisoLimite = '<!-- coderabbit-ai-generated:v1 -->\n<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n> [!WARNING]\n> ## Review limit reached\n>\n> This review ran on the open-source allowance, not this organization plan. Waiting will not change this.\n>\n> **Next included review available in 59 minutes.**';
const aviso = (id, body, created_at = '2026-12-14T10:00:00Z', updated_at = created_at) => ({ id, body, created_at, updated_at, user: { login: 'coderabbitai[bot]' } });

test('reconhece os corpos reais dos PRs 104, 98, 3, 8 e 175, sem casar resumo', () => {
  const corpos = [avisoManual('32 minutes'), avisoManual('1 minute'), avisoManual('5 minutes', 'Texto sanitizado.\n'), avisoLimite, textoAviso('9 minutes')];
  assert.deepEqual(corpos.map((body, i) => eAvisoCodeRabbit(aviso(i, body))), [true, true, true, true, true]);
  assert.equal(eAvisoCodeRabbit(aviso(99, '**Estimated code review effort:** 4 (Complex) | ~70 minutes')), false);
  assert.equal(eAvisoCodeRabbit({ ...aviso(100, corpos[0]), user: { login: 'outra-conta[bot]' } }), false);
});
test('lê minutos, preserva zero e usa o padrão só sem duração reconhecida', () => {
  assert.equal(prazoSegundos('next review in 1 minute'), 60);
  assert.equal(prazoSegundos('next review in 1 hour and 2 minutes'), 3720);
  assert.equal(prazoSegundos('3 constructor'), 3600);
  assert.equal(prazoSegundos('next review in 0 minutes'), 0);
  assert.equal(prazoSegundos('texto sem prazo legível'), 3600);
});
test('aviso antigo exige o envelope e o trecho contíguo; verificarPR não publica separado', () => {
  const separado = '<!-- coderabbit-ai-generated:v1 -->\n<!-- This is an auto-generated reply by CodeRabbit -->\nYour included review limit is currently reached\nYour next included review will be available in 9 minutes.';
  assert.equal(eAvisoCodeRabbit(aviso(1, separado)), false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coderabbit-separado-'));
  const bin = path.join(dir, 'gh'); const posts = path.join(dir, 'posts');
  fs.writeFileSync(bin, `#!/bin/sh
case "$*" in
*pulls?state=open*) printf '%s' '[{"number":1}]';;
*issues/1/comments*) printf '%s' '${JSON.stringify([{ id: 1, body: separado, created_at: '2026-12-14T09:00:00Z', updated_at: '2026-12-14T09:00:00Z', user: { login: 'coderabbitai[bot]' } }])}';;
*pulls/1/commits*) printf '%s' '[{"sha":"s1","commit":{"committer":{"date":"2026-12-14T08:00:00Z"}}}]';;
*pulls/1*) printf '%s' '{"state":"open","head":{"sha":"s1"}}';;
*--method*POST*) printf '%s' posted >> '${posts}';;
*) exit 1;;
esac
`, { mode: 0o755 });
const anterior = process.env.PHATI_CODERABBIT_GH;
process.env.PHATI_CODERABBIT_GH = bin;
try {
  const resultado = verificarPR('owner/repo', 1, new Date('2026-12-14T10:00:00Z'));
  assert.deepEqual(resultado, { publicado: false, motivo: 'sem aviso aplicável' });
} finally {
  if (anterior === undefined) delete process.env.PHATI_CODERABBIT_GH; else process.env.PHATI_CODERABBIT_GH = anterior;
}
assert.equal(fs.existsSync(posts), false);
});
test('aviso ilegível usa uma hora mais a margem', () => {
  const [a] = avisosCodeRabbit([aviso(1, textoAviso('sem prazo legível'))]);
  assert.equal(segundosAguardar(a, new Date('2026-12-14T10:00:00Z')), 3720);
});
test('aviso de 9 minutos soma margem de 2 minutos', () => { const [a] = avisosCodeRabbit([aviso(1, textoAviso('9 minutes'))]); assert.equal(segundosAguardar(a, new Date('2026-12-14T10:00:00Z')), 660); });
test('pedido posterior impede repetição e aviso no prazo não vence', () => { const cs = [aviso(1, textoAviso('9 minutes')), { body: '@coderabbitai full review', created_at: '2026-12-14T10:01:00Z' }]; assert.equal(pedidoDepois(cs, new Date('2026-12-14T10:00:00Z')), true); assert.ok(segundosAguardar(avisosCodeRabbit(cs)[0], new Date('2026-12-14T10:01:00Z')) > 0); });

test('varredor aplica teto, pedido posterior, prazo, corpo, publicação, PR fechada e falha de POST', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coderabbit-')); const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const log = path.join(dir, 'posts.log');
  const comentario = (body, criado) => JSON.stringify([{ id: 1, body, created_at: criado, updated_at: criado, user: { login: 'coderabbitai[bot]' } }]);
  const pedidos = (quantidade) => JSON.stringify(Array.from({ length: quantidade }, (_, i) => ({ body: '@coderabbitai full review', created_at: `2026-12-14T09:${String(i).padStart(2, '0')}:00Z` })));
  const avisoComPedidos = (quantidade, criado, horaPedido = '09:01') => JSON.stringify([{ id: 1, body: textoAviso('9 minutes'), created_at: criado, updated_at: criado, user: { login: 'coderabbitai[bot]' } }, ...JSON.parse(pedidos(quantidade)).map((item) => ({ ...item, created_at: `2026-12-14T${horaPedido}:00Z` }))]);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh
case "$*" in
  *--method*POST*) printf '%s\n' "$*" >> '${log}'; case "$*" in *issues/181*) exit 1;; esac; printf '%s' '{}';;
  *pulls?state=open*) printf '%s' '[{"number":175},{"number":176},{"number":177},{"number":178},{"number":179},{"number":180},{"number":181}]';;
  *pulls/*/commits*) case "$*" in *pulls/177/commits*) exit 1;; esac; pr=$(printf '%s' "$*" | sed 's#.*pulls/##;s#/commits.*##'); printf '[{"sha":"s%s","commit":{"committer":{"date":"2026-12-14T09:00:00Z"}}}]' "$pr";;
  *pulls/175*) printf '%s' '{"state":"open","head":{"sha":"s175"}}';;
  *pulls/176*) printf '%s' '{"state":"closed","head":{"sha":"s176"}}';;
  *pulls/177*) printf '%s' '{"state":"open","head":{"sha":"s177"}}';;
  *pulls/178*) printf '%s' '{"state":"open","head":{"sha":"s178"}}';;
  *pulls/179*) printf '%s' '{"state":"open","head":{"sha":"s179"}}';;
  *pulls/180*) printf '%s' '{"state":"open","head":{"sha":"s180"}}';;
  *pulls/181*) printf '%s' '{"state":"open","head":{"sha":"s181"}}';;
  *issues/175*) printf '%s' '${comentario(textoAviso('9 minutes'), '2026-12-14T09:00:00Z')}';;
  *issues/176*) printf '%s' '${comentario(textoAviso('9 minutes'), '2026-12-14T09:00:00Z')}';;
  *issues/178*) printf '%s' '${avisoComPedidos(1, '2026-12-14T09:00:00Z')}';;
  *issues/179*) printf '%s' '${comentario(textoAviso('9 minutes'), '2026-12-14T10:15:00Z')}';;
  *issues/180*) printf '%s' '${avisoComPedidos(5, '2026-12-14T09:05:00Z', '09:01')}';;
  *issues/181*) printf '%s' '${comentario(textoAviso('9 minutes'), '2026-12-14T09:00:00Z')}';;
  *issues/177*) printf '%s' '[]';;
  *issues/*) printf '%s' '[]';;
  *) exit 1;;
esac
`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [path.join(__dirname, 'coderabbit-revisao.js'), '--varrer', '--repo', 'owner/repo'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PHATI_CODERABBIT_GH: path.join(bin, 'gh'), PHATI_CODERABBIT_AGORA: '2026-12-14T10:20:00Z' }, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr); assert.deepEqual(JSON.parse(r.stdout), { publicados: 1, falhas: 2 });
  const posts = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(posts.length, 2); assert.ok(posts.every((body) => body.includes('body=@coderabbitai full review')));
});
test('descobre o repositório sem --repo sem prefixar repo view com api', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coderabbit-repo-')); const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const log = path.join(dir, 'gh.log');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh
printf '%s\n' "$*" >> '${log}'
if [ "$1" = api ] && [ "$2" = repo ] && [ "$3" = view ]; then exit 9; fi
if [ "$1" = repo ] && [ "$2" = view ]; then printf '%s' 'owner/repo'; exit 0; fi
if [ "$1" = api ]; then printf '%s' '[]'; exit 0; fi
exit 1
`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [path.join(__dirname, 'coderabbit-revisao.js'), '--varrer'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PHATI_CODERABBIT_GH: path.join(bin, 'gh'), GITHUB_REPOSITORY: '', PHATI_CODERABBIT_AGORA: '2026-12-14T10:20:00Z' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(JSON.parse(r.stdout), { publicados: 0, falhas: 0 });
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['repo view --json nameWithOwner -q .nameWithOwner', 'api repos/owner/repo/pulls?state=open&per_page=100 --paginate --slurp']);
});
test('teto é cinco pedidos por SHA', () => assert.equal(TETO_TENTATIVAS, 5));
