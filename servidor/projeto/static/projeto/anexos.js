// Botão de formulário ocupado durante a ação: envio de anexo (telas §3, "Enviando…") e ajuste de cota (telas §9, "Salvando…").
// Formulário marcado com `data-ocupar-botao` troca o texto do botão `[type=submit]` por `data-mensagem-botao` (padrão "Enviando…")
// e o desabilita até a resposta (sem barra de progresso). Sem JS o formulário segue como POST comum; o servidor responde ao resto.
const MENSAGEM_ENVIANDO = 'Enviando…';

// Devolve true quando a ação segue; false quando já há uma em curso (clique repetido não reenvia).
function marcarEnviando(botao, mensagem = MENSAGEM_ENVIANDO) {
  if (botao.disabled) return false;
  botao.dataset.textoOriginal = botao.textContent;
  botao.disabled = true;
  botao.setAttribute('aria-busy', 'true');
  botao.textContent = mensagem;
  return true;
}

function liberar(botao) {
  botao.disabled = false;
  botao.removeAttribute('aria-busy');
  if (botao.dataset.textoOriginal !== undefined) botao.textContent = botao.dataset.textoOriginal;
}

// Validade do envio (016 R10, R15). A validade usual vem do servidor em `data-validade-sugerida` da categoria de documento,
// e quem pode definir vem de `data-pode-definir-validade` da categoria de dado. O JS só reflete o que o servidor calculou:
// quem não define fica com o campo travado no valor imposto; quem define tem o valor trocado ao mudar o select, exceto
// quando a própria pessoa digitou outra data (`editadaPelaPessoa`).
const SELETOR_CATEGORIA_DOCUMENTO = '#categoria_documento_id';
const SELETOR_CATEGORIA_DADO = '#categoria_dado_id';
const SELETOR_VALIDADE = '#validade_em';

function sugeridaDaOpcao(select) {
  const opcao = select?.options?.[select.selectedIndex];
  return opcao?.dataset?.validadeSugerida || '';
}

function sincronizarValidade(formulario) {
  const categoriaDocumento = formulario.querySelector(SELETOR_CATEGORIA_DOCUMENTO);
  const categoriaDado = formulario.querySelector(SELETOR_CATEGORIA_DADO);
  const validade = formulario.querySelector(SELETOR_VALIDADE);
  if (!categoriaDocumento || !categoriaDado || !validade) return;
  const opcaoDado = categoriaDado.options[categoriaDado.selectedIndex];
  const podeDefinir = !!opcaoDado && opcaoDado.dataset.podeDefinirValidade === '1';
  validade.readOnly = !podeDefinir;
  if (!podeDefinir || validade.dataset.editadaPelaPessoa !== '1') {
    validade.value = sugeridaDaOpcao(categoriaDocumento);
    // A sugestão automática não é data digitada: a próxima troca de categoria pode trocá-la de novo.
    validade.dataset.editadaPelaPessoa = '';
  }
}

function iniciarValidade(formulario) {
  const categoriaDocumento = formulario.querySelector(SELETOR_CATEGORIA_DOCUMENTO);
  const categoriaDado = formulario.querySelector(SELETOR_CATEGORIA_DADO);
  const validade = formulario.querySelector(SELETOR_VALIDADE);
  if (!categoriaDocumento || !categoriaDado || !validade) return;
  // Valor que veio do servidor e não é a sugestão da categoria: reapresentação de erro, então a pessoa já o digitou.
  validade.dataset.editadaPelaPessoa = validade.value !== sugeridaDaOpcao(categoriaDocumento) ? '1' : '';
  validade.addEventListener('input', () => { validade.dataset.editadaPelaPessoa = '1'; });
  categoriaDocumento.addEventListener('change', () => sincronizarValidade(formulario));
  categoriaDado.addEventListener('change', () => sincronizarValidade(formulario));
  sincronizarValidade(formulario);
}

function iniciar(documento) {
  for (const formulario of documento.querySelectorAll('form[data-validade-envio]')) iniciarValidade(formulario);
  for (const formulario of documento.querySelectorAll('form[data-ocupar-botao]')) {
    const botao = formulario.querySelector('[type="submit"]');
    if (!botao) continue;
    const mensagem = formulario.dataset.mensagemBotao || MENSAGEM_ENVIANDO;
    formulario.addEventListener('submit', () => {
      marcarEnviando(botao, mensagem);
    });
    // Voltar pelo histórico restaura a página com o botão ocupado: libera de novo.
    documento.defaultView.addEventListener('pageshow', (evento) => {
      if (evento.persisted) liberar(botao);
    });
  }
}

if (typeof module !== 'undefined') {
  module.exports = { marcarEnviando, liberar, iniciar, sincronizarValidade, iniciarValidade, MENSAGEM_ENVIANDO };
} else {
  iniciar(document);
}
