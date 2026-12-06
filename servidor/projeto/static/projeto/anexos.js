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

function iniciar(documento) {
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
  module.exports = { marcarEnviando, liberar, iniciar, MENSAGEM_ENVIANDO };
} else {
  iniciar(document);
}
