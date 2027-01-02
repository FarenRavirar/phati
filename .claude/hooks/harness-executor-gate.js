'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const { percorrer } = require(path.join(__dirname, 'shell-analise.js'));
const { interpretarPrompt, ehFalaDoMantenedor, lerEstado, caminhoEstado } = require(path.join(__dirname, 'executor-padrao-gate.js'));
const MOD = { luna: 'openai/gpt-6-luna', deepseek: 'deepseek/deepseek-chat', haiku: 'haiku' };
const Q = 'Qual executor usar neste chat?';
const choices = { Luna: 'luna', DeepSeek: 'deepseek', Haiku: 'haiku' };
const valid = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id);
const file = (h, id) => path.join(h, '.claude/state/harness-executor', `${id}.json`);
function read(h, id) { if (!valid(id)) return { bad: true }; try { const d = JSON.parse(fs.readFileSync(file(h,id),'utf8')); if (!d || Array.isArray(d) || typeof d !== 'object' || (d.executor !== null && !Object.hasOwn(MOD,d.executor)) || typeof d.stop !== 'boolean') return { bad:true }; return d; } catch(e) { if (e.code !== 'ENOENT') return { bad:true }; const legado = lerEstado(caminhoEstado(h,id)); const executor = !legado.invalido && legado.padrao && Object.hasOwn(MOD,legado.padrao) ? legado.padrao : null; return { executor, stop:false }; } }
function write(h,id,d) { if (!valid(id)) return false; try { const f=file(h,id); fs.mkdirSync(path.dirname(f),{recursive:true}); const t=`${f}.${process.pid}.tmp`; fs.writeFileSync(t,JSON.stringify(d)); fs.renameSync(t,f); return true; } catch { return false; } }
const deny = (s) => ({ hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:`[harness-executor-gate] ${s}`} });
const tocaEstado = (texto) => /(?:^|[\\/])\.claude[\\/]state(?:[\\/]|$)/.test(texto || '');
const tocaMarcador = (texto) => /(?:^|[\\/])revisao-pre-commit(?:[\\/]|$)/.test(texto || '');
const tocaProtegido = (texto) => tocaEstado(texto) || tocaMarcador(texto);
const COMANDOS_QUE_ESCREVEM = new Set(['tee','cp','mv','rm','unlink','ln','install','touch','truncate','dd','chmod','chown','python','python3','node','perl','ruby','php','sh','bash','zsh','dash','ksh','mksh','ash','fish','source','.','awk','gawk','mawk']);
function mutaEstado(cmd) {
  if (/revisao-pre-commit\.js\b/.test(cmd) && /\bregistrar\b/.test(cmd)) return true;
  if (!tocaProtegido(cmd)) return false;
  if (/(?:>>?|&>)/.test(cmd)) return true;
  let muta = false;
  try {
    percorrer(cmd, [null], (c) => {
      if (muta) return;
      const nome = path.basename(c.nome || '');
      if (COMANDOS_QUE_ESCREVEM.has(nome)) { muta = true; return; }
      if (nome === 'sed' && Array.isArray(c.palavras) && c.palavras.some((p) => /^-[A-Za-z]*i/.test(p.v) || p.v === '--in-place')) muta = true;
    });
  } catch { return true; }
  return muta;
}
function chamaOpencode(cmd) {
  let achou = false;
  try {
    percorrer(cmd, [null], (c) => { if (/^opencode$/i.test(path.basename(c.nome || ''))) achou = true; });
  } catch { return /\bopencode\b/i.test(cmd || ''); }
  return achou;
}
function run(i,h=process.env.HOME||os.homedir()) {
 if (!i || typeof i!=='object' || Array.isArray(i)) return null;
 if(i.hook_event_name==='PostToolUse'&&i.tool_name==='AskUserQuestion') { const qs=i.tool_input?.questions,a=i.tool_response?.answers; if(!valid(i.session_id)||!Array.isArray(qs)||!a||typeof a!=='object'||Array.isArray(a))return null; const pick=a[Q]; if(!qs.some(x=>x?.question===Q)||!Object.hasOwn(choices,pick))return null; const d=read(h,i.session_id); if(!d.bad)write(h,i.session_id,{...d,executor:choices[pick]}); return null; }
 if(i.hook_event_name==='UserPromptSubmit') { if(!valid(i.session_id)||typeof i.prompt!=='string')return null; if(!ehFalaDoMantenedor(i.prompt))return null; const d=read(h,i.session_id); if(d.bad)return null; if(/^(?:para|pare|para tudo|pare tudo|stop)[.!]?$/i.test(i.prompt.trim()))write(h,i.session_id,{...d,stop:true}); else if(/^(?:liberado|liberar|pode continuar)[.!]?$/i.test(i.prompt.trim()))write(h,i.session_id,{...d,stop:false}); else { const delta=interpretarPrompt(i.prompt); if(delta?.mudou&&delta.padrao&&Object.hasOwn(MOD,delta.padrao)&&d.executor!==delta.padrao)write(h,i.session_id,{...d,executor:delta.padrao}); } return null; }
 if(i.hook_event_name!=='PreToolUse')return null; const tool=i.tool_name, t=i.tool_input||{};
 if(tool==='AskUserQuestion')return Array.isArray(t.questions)&&t.questions.length===1?null:deny('cada AskUserQuestion deve ter exatamente uma pergunta.');
 if(!['Agent','Workflow','SendMessage','Bash','Edit','Write','mcp__phati-executor__phati_executor'].includes(tool))return null;
 const externo=process.env.PHATI_EXECUTOR_ADAPTADOR==='1'; const d=externo?{executor:'externo',stop:false}:read(h,i.session_id); if(d.bad)return deny('estado corrompido; disparos bloqueados. Destrave manualmente após inspeção: rm ~/.claude/state/harness-executor/<session_id>.json'); if(d.stop)return deny('sessão parada; aguarde liberação explícita do mantenedor.'); if(!d.executor)return deny('executor desta sessão ainda não foi escolhido.');
 if(tool==='Agent')return d.executor==='haiku'&&t.model==='haiku'?null:deny(`Agent requer executor Haiku e model explícito "haiku"; escolha: ${d.executor}. Env CLAUDE_CODE_SUBAGENT_MODEL(_FORCE) não substitui model.`);
 if(tool==='Workflow'||tool==='SendMessage'||tool.startsWith('mcp__'))return deny(`canal ${tool} não fixa o executor escolhido (${d.executor}).`);
 if(tool==='Edit'||tool==='Write'){const file=typeof t.file_path==='string'?t.file_path:typeof t.path==='string'?t.path:'';if(tocaProtegido(file))return deny('estado ou marcador dos gates não pode ser alterado por Edit/Write.');return null;}
 if(chamaOpencode(t.command||''))return deny('chamada direta de opencode não fixa nem valida o executor; use a rota do executor escolhido.');
 if(/\b(?:CLAUDE_CODE_SUBAGENT_MODEL(?:_FORCE)?|PHATI_EXECUTOR_ESCOLHIDO|PHATI_SESSION_ID)\s*=/.test(t.command||''))return deny('variável de ambiente não substitui o executor validado.');
 if(mutaEstado(t.command||''))return deny('estado ou marcador dos gates não pode ser alterado por Bash.');
 const cmd=typeof t.command==='string'?t.command:''; if(/\b(?:phati-executor-deepseek|phati-executor-hermes|phati-executor-mcp)\b/.test(cmd)){const ok=d.executor==='luna'?/--luna\b/.test(cmd):d.executor==='deepseek'?/--deepseek\b/.test(cmd)&&!/--luna\b/.test(cmd):false; if(!ok)return deny(`wrapper incompatível com executor fixado (${d.executor}); fallback automático proibido.`);} return null;
}
module.exports={run,read,write,MOD,Q,choices};
if(require.main===module)lerPayload(raw=>{let i;try{i=JSON.parse(raw)}catch{return}const r=run(i);if(r)process.stdout.write(JSON.stringify(r)+'\n')});
