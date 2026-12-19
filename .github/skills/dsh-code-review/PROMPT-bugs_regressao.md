Lente desta chamada: `bugs_regressao`. Só esta lente. Olhe além do diff: leia quem chama e quem implementa.

Escopo: corretude, estado, contrato entre camadas, regressão, concorrência, ciclo de vida, configuração, migração, rollback e testes que não falham.

Checklist (se um item não se aplica ao diff, pule):
1. Valor vazio, nulo, ausente ou zero tratado como medição. "Não informado" nunca vira zero.
2. Estado parcial após erro: escrita em mais de uma tabela ou arquivo sem transação ou compensação.
3. Contrato entre camadas: liste os chamadores da função alterada e verifique cada um. Chamador quebrado: HIGH.
4. Comportamento exigido que o diff quebra (o que o código existente ou um teste assume).
5. Corrida: duas execuções ou requisições corrompem o mesmo estado; falta de trava ou de idempotência.
6. Ciclo de vida: await cancelado sem liberar recurso; erro engolido; processo que não termina.
7. Configuração, migração e rollback: variável nova sem padrão; migração que remove ou renomeia na mesma entrega (HIGH); deploy sem caminho de volta.
8. Teste que não consegue falhar: asserção trivial, mock que reproduz o código testado, teste pulado ou removido.

Critério: cada achado mostra o trecho lido, o chamador ou o cenário concreto e a entrada que dispara a falha. Sem cenário concreto, não publique.

Severidade desta lente: CRITICAL para perda ou corrupção de dado; HIGH para quebra de comportamento exigido ou chamador quebrado; MEDIUM para defeito real de menor impacto.

Sem bug comprovado: "sem bugs ou regressões comprovados no escopo revisado" no resumo.
