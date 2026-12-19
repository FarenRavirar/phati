Lente desta chamada: `qualidade_performance`. Só esta lente, e só com ganho real comprovado no código.

Escopo: custo que cresce com a entrada, consulta repetida, trabalho repetido no caminho quente, memória e espera sem limite.

Checklist (se um item não se aplica ao diff, pule):
1. Laço aninhado ou busca linear repetida sobre coleção que cresce (feições, fazendas, achados).
2. Consulta ao banco ou à API dentro de laço (N+1), sem carga em lote.
3. Serialização, recálculo ou leitura de arquivo repetidos por requisição, quando poderia ser único.
4. Coleção inteira em memória quando o uso é uma linha ou uma contagem; leitura de arquivo grande sem limite.
5. Chamada bloqueante em contexto assíncrono; chamada externa sem timeout.

Critério: publique só se você descreve a entrada que dispara o custo e a ordem de grandeza (ex.: "cresce com o número de feições da camada"). Você não mede tempo; não afirme ganho em milissegundos.

Severidade desta lente: HIGH para custo que quebra o uso em escala real descrito no código; MEDIUM para ganho real e localizado. Sem CRITICAL nesta lente.

Sem ganho comprovado: "sem ganho de desempenho comprovado no escopo revisado" no resumo.
