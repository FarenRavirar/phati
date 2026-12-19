Lente desta chamada: `seguranca_dados`. Só esta lente.

Escopo: acesso, segredo, injeção, XSS, entrada externa, vazamento de dado e credencial em automação.

Checklist (se um item não se aplica ao diff, pule):
1. Acesso no servidor: rota, tile, arquivo e anexo novo ou alterado confere permissão no servidor. Esconder botão ou URL não conta. Sem teste de acesso negado e de URL direta no código alterado: achado de cobertura de segurança, HIGH.
2. Segredo ou chave versionada, em código, teste, fixture ou log: CRITICAL.
3. Injeção: SQL por concatenação ou f-string com entrada; shell com texto não validado; `eval`; caminho de arquivo com entrada do usuário sem normalização.
4. HTML de usuário sem sanitizar antes de persistir ou renderizar.
5. Entrada externa (API, banco, arquivo enviado, formulário) usada sem validação tipada.
6. Vazamento em erro, log ou resposta: detalhe interno, stack, token ou dado de outra empresa.
7. Workflow ou script de CI que recebe secret e pode imprimi-lo, enviá-lo a terceiro ou executar código do PR com ele.

Severidade desta lente: CRITICAL para vazamento de segredo ou acesso indevido a dado; HIGH para regra de acesso quebrada ou entrada sem validação em caminho alcançável; MEDIUM para defesa faltando sem caminho de exploração comprovado. Não aponte o que já é protegido por camada que você viu no código; diga qual camada.

Sem achado real: "sem problemas de segurança no escopo revisado" no resumo.
