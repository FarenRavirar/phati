mod common;

use banco::ErroBanco;

// O crate recusa contexto malformado antes de abrir a transação (sem Ok(tx) para contexto descartável).
#[tokio::test]
async fn transacao_recusa_contexto_malformado_antes_de_abrir() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    let casos = [
        (30, "", "1,,2", "", "20"),
        (30, "", "a", "", "20"),
        (30, "", "10", "10", " 20"),
        (30, "2", "10", "10", "20"),
        (-1, "", "10", "10", "20"),
        (30, "", "99999999999999999999", "", "20"),
    ];
    for (pessoa, plataforma, empresas, empresas_de_fazendas, fazendas) in casos {
        let r = banco::transacao_com_contexto(
            &pool,
            pessoa,
            plataforma,
            empresas,
            empresas_de_fazendas,
            fazendas,
            &segredo,
        )
        .await;
        assert!(
            matches!(r, Err(ErroBanco::ContextoInvalido)),
            "contexto {pessoa} {plataforma:?} {empresas:?} {empresas_de_fazendas:?} {fazendas:?} deveria ser recusado"
        );
    }
}

#[tokio::test]
async fn transacao_aceita_contexto_bem_formado() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    for (plataforma, empresas, empresas_de_fazendas, fazendas) in
        [("", "10,20", "10", "20"), ("1", "", "", "")]
    {
        let r = banco::transacao_com_contexto(
            &pool,
            30,
            plataforma,
            empresas,
            empresas_de_fazendas,
            fazendas,
            &segredo,
        )
        .await;
        assert!(
            r.is_ok(),
            "contexto bem formado deveria abrir: {plataforma:?} {empresas:?}"
        );
        r.unwrap().rollback().await.unwrap();
    }
}

#[tokio::test]
async fn transacao_recusa_assinatura_ou_chave_incorreta_na_criacao() {
    let pool = common::banco().await;
    for segredo in [b"".as_slice(), b"segredo-errado".as_slice()] {
        let r = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", segredo).await;
        assert!(
            matches!(r, Err(ErroBanco::ContextoInvalido)),
            "segredo {segredo:?} deveria ser rejeitado na criação da transação"
        );
    }
}
