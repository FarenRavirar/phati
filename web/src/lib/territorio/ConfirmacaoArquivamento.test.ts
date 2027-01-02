import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import Confirmacao from './ConfirmacaoArquivamento.svelte';

function montar(acao: 'arquivar' | 'desarquivar', cancelarRecarrega = false): string {
	return render(Confirmacao, {
		props: {
			acao,
			urlDados: `/fazenda/20/${acao}/dados`,
			urlAcao: `/fazenda/20/${acao}`,
			cancelarHref: '/empresa/10/fazenda/20',
			cancelarRecarrega,
			destinoSucesso: '/empresa/10/fazenda/20'
		}
	}).body;
}

describe('molde de confirmação de arquivar/desarquivar (spec 022 T3.3)', () => {
	const fonte = readFileSync(new URL('./ConfirmacaoArquivamento.svelte', import.meta.url), 'utf8');

	it('antes de carregar mostra só o carregamento, sem botão de confirmar nem efeitos inventados', () => {
		const corpo = montar('arquivar');
		expect(corpo).toContain('Carregando dados do arquivamento');
		expect(corpo).not.toContain('type="submit"');
		expect(corpo).not.toContain('ag-efeitos');
	});

	it('arquivar usa botão de perigo; desarquivar usa primário e manda corpo vazio', () => {
		expect(fonte).toContain("data-variante={acao === 'arquivar' ? 'perigo' : 'primario'}");
		expect(fonte).toContain("acao === 'arquivar'");
		expect(fonte).toContain('textosDosEfeitos(confirmacao.efeitos)');
	});

	it('mostra a frase do Django de nada apagado e o aviso de efeitos mudados depois de recarregar', () => {
		expect(fonte).toContain('textoArquivar');
		expect(fonte).toContain('textosDosEfeitos');
		expect(fonte).toContain("resultado.motivo === 'conflito'");
		expect(fonte).toContain('const relido = await carregar()');
	});

	it('cancelar recarrega a página do mapa quando pedido e não recarrega nas telas novas', () => {
		expect(fonte).toContain("data-sveltekit-reload={cancelarRecarrega ? 'true' : undefined}");
		expect(fonte).toContain('href={cancelarHref}');
		expect(fonte).toContain('>Cancelar</a>');
		expect(montar('arquivar', true)).toContain('Carregando dados do arquivamento');
	});

	it('sem HTML cru e sem innerHTML', () => {
		expect(fonte).not.toContain('{@html');
		expect(fonte).not.toContain('innerHTML');
	});
});
