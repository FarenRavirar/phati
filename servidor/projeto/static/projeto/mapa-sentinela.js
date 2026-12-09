// Script clássico, carregado antes do módulo `mapa.js` (componentes/mapa.html). Se o módulo não abrir (404, MIME errado,
// CSP) ou falhar ao rodar, mostra o aviso da região. O aviso nasce oculto (estado inicial não afirma falha); `mapa.js`
// o esconde quando o mapa abre. Este script só mostra o aviso na falha.
const mostrarFalha = () => {
  const mapa = document.querySelector('[data-mapa]');
  if (mapa) mapa.dataset.mapaErro = 'sim';
  const aviso = document.querySelector('[data-mapa-aviso]');
  if (aviso) aviso.hidden = false;
};

// Falha de carregamento: o erro vem no próprio `<script src=".../projeto/mapa.js">` (não borbulha, mas a captura pega).
// Falha ao rodar o módulo: erro sem alvo elemento, com o arquivo `mapa.js` como origem.
window.addEventListener('error', (evento) => {
  const alvo = evento.target;
  if (alvo instanceof HTMLScriptElement && alvo.src.endsWith('/projeto/mapa.js')) mostrarFalha();
  else if (alvo === window && evento.filename?.endsWith('/projeto/mapa.js')) mostrarFalha();
}, true);
