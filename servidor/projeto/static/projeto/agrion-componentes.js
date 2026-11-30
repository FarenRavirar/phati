// Comportamento dos componentes AgriOn que precisam de JS (spec 012, R37): fechar aviso, arrastar e soltar na zona de envio, diálogo nativo, linha de tabela clicável e árvore da Divisão (telas.md §4).
// Sem este script: o botão Fechar aviso segue escondido, arrastar e soltar não funciona, o link de diálogo vai para a página de formulário, a linha só vale pelo link da primeira célula e a árvore fica toda aberta.
// A zona de envio é um <label> ligado ao input de arquivo: clique e teclado são do navegador, sem código aqui.
function fecharAviso(botao) {
  const aviso = botao.closest('.ag-aviso');
  if (aviso) aviso.hidden = true;
  return aviso !== null;
}

// Controles e rótulos cuidam do próprio clique; o resto da linha é do link da primeira célula.
const INTERATIVOS = ['a', 'button', 'input', 'label', 'summary', 'select', 'textarea'];

// Linha clicável (R37, telas.md §3): clique no corpo da linha vai ao link da primeira célula. Ctrl, meta e shift abrem em
// nova aba, como o link; botão não primário e texto selecionado seguem o navegador.
function aoClicarLinha(documento, evento) {
  if (evento.button) return false;
  const alvo = evento.target;
  if (INTERATIVOS.some((tag) => alvo.closest(tag))) return false;
  const linha = alvo.closest('[data-clicavel]');
  if (!linha || documento.getSelection?.()?.toString()) return false;
  const link = linha.querySelector('td:first-child a');
  if (!link) return false;
  if (evento.ctrlKey || evento.metaKey || evento.shiftKey) documento.defaultView.open(link.href, '_blank', 'noopener');
  else link.click();
  return true;
}

// "Compartilhar" (spec 012, R31): copia o endereço da página e confirma em Aviso; sem a API do navegador, o erro aparece.
async function copiarLink(documento) {
  const sucesso = documento.getElementById('link-copiado');
  const erro = documento.getElementById('link-nao-copiado');
  try {
    await documento.defaultView.navigator.clipboard.writeText(documento.location.href);
    if (erro) erro.hidden = true;
    if (sucesso) sucesso.hidden = false;
  } catch {
    if (sucesso) sucesso.hidden = true;
    if (erro) erro.hidden = false;
  }
}

function aoClicar(documento, evento) {
  const alvo = evento.target;
  // Seta de nó com filhos recolhe o ramo sem seguir o link (que está em volta dela); seta de nó sem filhos segue o link.
  const seta = alvo.closest('.ag-arvore-seta');
  if (seta && alternarNo(seta.closest('.ag-arvore-no'))) {
    evento.preventDefault();
    return true;
  }
  const botaoFechar = alvo.closest('.ag-aviso-fechar');
  if (botaoFechar) return fecharAviso(botaoFechar);
  if (alvo.closest('[data-copiar-link]')) {
    void copiarLink(documento); // trata a própria falha (try/catch dentro de copiarLink): nada a propagar
    return true;
  }
  const abrir = alvo.closest('[data-dialogo-abrir]');
  if (abrir) {
    const dialogo = documento.getElementById(abrir.dataset.dialogoAbrir);
    if (typeof dialogo?.showModal === 'function') {
      evento.preventDefault();
      dialogo.showModal();
      return true;
    }
    return false;
  }
  const fecharDialogo = alvo.closest('[data-dialogo-fechar]');
  if (fecharDialogo) {
    fecharDialogo.closest('dialog').close();
    return true;
  }
  // Clique no fundo: o alvo é o próprio <dialog>, já que o conteúdo ocupa a caixa.
  if (alvo.localName === 'dialog') {
    alvo.close();
    return true;
  }
  return aoClicarLinha(documento, evento);
}

function aoArrastar(evento, entrando) {
  const zona = evento.target.closest('.ag-envio');
  if (!zona) return false;
  evento.preventDefault();
  if (entrando) zona.dataset.arrastando = '';
  else delete zona.dataset.arrastando;
  return true;
}

function aoSoltar(evento) {
  const zona = evento.target.closest('.ag-envio');
  if (!zona) return false;
  evento.preventDefault();
  delete zona.dataset.arrastando;
  const entrada = zona.querySelector('input[type="file"]');
  const arquivos = evento.dataTransfer?.files;
  if (!entrada || !arquivos?.length) return false;
  entrada.files = arquivos;
  // Avisa o formulário ou o script do consumidor, como uma escolha pelo seletor de arquivo.
  entrada.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

// Árvore da Divisão (telas.md §4, linha 147): a seta, ou a tecla da seta, abre e recolhe o ramo sem trocar de página; o nome
// escolhe (é o link). O nó escolhido nasce recolhido, então o clique que o escolhe também recolhe o ramo. `aberto` (opcional)
// fixa o estado; sem ele, inverte. Devolve false quando o nó não tem ramo: a seta então segue o link, como antes.
function alternarNo(no, aberto) {
  const ramo = no.nextElementSibling;
  if (!ramo?.classList.contains('ag-arvore')) return false;
  const expandir = aberto === undefined ? ramo.hidden : aberto;
  ramo.hidden = !expandir;
  no.setAttribute('aria-expanded', String(expandir));
  const seta = no.querySelector('.ag-arvore-seta');
  if (seta) {
    if (expandir) seta.dataset.aberto = '';
    else delete seta.dataset.aberto;
  }
  return true;
}

// Teclado (WAI-ARIA, árvore): seta para a direita abre, seta para a esquerda recolhe; Enter segue o link do próprio navegador.
function aoTeclarNo(evento) {
  if (evento.key !== 'ArrowRight' && evento.key !== 'ArrowLeft') return false;
  const no = evento.target.closest('.ag-arvore-no');
  if (!no) return false;
  if (!alternarNo(no, evento.key === 'ArrowRight')) return false;
  evento.preventDefault();
  return true;
}

function iniciarArvore(documento) {
  // Nó escolhido (aria-current) nasce recolhido; os outros com filhos, abertos.
  for (const no of documento.querySelectorAll('.ag-arvore-no')) alternarNo(no, !no.hasAttribute('aria-current'));
}

function iniciar(documento) {
  documento.addEventListener('click', (evento) => aoClicar(documento, evento));
  documento.addEventListener('keydown', aoTeclarNo);
  documento.addEventListener('dragover', (evento) => aoArrastar(evento, true));
  documento.addEventListener('dragleave', (evento) => aoArrastar(evento, false));
  documento.addEventListener('drop', aoSoltar);
  iniciarArvore(documento);
  // O botão Fechar aviso nasce `hidden` no HTML: sem este script ele não aparece.
  for (const botao of documento.querySelectorAll('.ag-aviso-fechar')) botao.hidden = false;
  // Compartilhar também depende de JS: sem o script, o botão não aparece.
  for (const botao of documento.querySelectorAll('[data-copiar-link]')) botao.hidden = false;
}

if (typeof module !== 'undefined') {
  module.exports = { fecharAviso, aoClicar, aoClicarLinha, aoArrastar, aoSoltar, copiarLink, alternarNo, aoTeclarNo, iniciarArvore, iniciar };
} else {
  iniciar(document);
}
