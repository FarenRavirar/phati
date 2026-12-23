//! Teste de drift do contrato ts-rs (T5.9.3): o TypeScript versionado em `web/src/lib/tipos-gerados/contrato.ts`
//! tem de ser exatamente o que o Rust gera agora. Tipo Rust alterado sem regenerar faz este teste reprovar.

use web::contrato::contrato_typescript;

const CAMINHO: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../web/src/lib/tipos-gerados/contrato.ts"
);

#[test]
fn contrato_versionado_bate_com_o_rust() {
    let gerado = contrato_typescript();
    if std::env::var_os("PHATI_REGERAR_TIPOS").is_some() {
        std::fs::write(CAMINHO, &gerado).expect("regravar contrato.ts");
        return;
    }
    let versionado = std::fs::read_to_string(CAMINHO).expect("contrato.ts versionado");
    assert_eq!(
        gerado, versionado,
        "contrato.ts desatualizado: regenere com PHATI_REGERAR_TIPOS=1"
    );
}

#[test]
fn contrato_expoe_os_campos_da_resposta_de_login() {
    let gerado = contrato_typescript();
    assert!(gerado.contains("export type RespostaLogin"), "{gerado}");
    assert!(gerado.contains("autenticado: boolean"), "{gerado}");
    assert!(gerado.contains("destino: string"), "{gerado}");
    assert!(gerado.contains("export type TokenCsrf"), "{gerado}");
    assert!(gerado.contains("csrf_token: string"), "{gerado}");
}

#[test]
fn contrato_nao_vaza_campo_fora_do_tipo() {
    // Caso infeliz: campo que não existe no Rust não pode aparecer no TypeScript gerado.
    assert!(!contrato_typescript().contains("senha"));
}
