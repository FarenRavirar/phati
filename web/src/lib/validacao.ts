// Leitores comuns de respostas externas; cada item precisa validar antes de virar dado tipado.
export function ehObjeto(valor: unknown): valor is Record<string, unknown> {
	return typeof valor === "object" && valor !== null && !Array.isArray(valor);
}

export function ehId(valor: unknown): valor is number {
	return typeof valor === "number" && Number.isSafeInteger(valor) && valor > 0;
}

export function lerLista<T>(corpo: unknown, lerItem: (item: unknown) => T | null): T[] | null {
	if (!Array.isArray(corpo)) return null;
	const lidos: T[] = [];
	for (const item of corpo) {
		const lido = lerItem(item);
		if (lido === null) return null;
		lidos.push(lido);
	}
	return lidos;
}
