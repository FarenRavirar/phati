// Liga o satélite uma vez só: enquanto a ligação está em curso, clique novo não dispara outra (criarFundo criaria
// sessão, fonte e temporizadores em dobro). Se a ligação falhar (retorna false), o próximo clique tenta de novo.
export function ligarUmaVez(ligar: () => Promise<boolean>): () => Promise<void> {
	let emCurso = false;
	let feito = false;
	return async () => {
		if (emCurso || feito) return;
		emCurso = true;
		try {
			feito = await ligar();
		} finally {
			emCurso = false;
		}
	};
}
