// Guarda do crates/banco/build.rs. `sqlx::migrate!` embute as migrações na compilação: sem `cargo:rerun-if-changed=migrations`,
// uma migração nova não recompila o crate e o binário segue com o conjunto antigo (spec 020, T8.1; doc do sqlx 0.9.1).

use std::fs;
use std::path::Path;

#[test]
fn migracoes_embutidas_batem_com_os_arquivos_sql_da_pasta() {
    let pasta = Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations");
    let arquivos = fs::read_dir(&pasta)
        .expect("pasta migrations do crate banco")
        .filter_map(|entrada| entrada.ok())
        .filter(|entrada| entrada.path().extension().is_some_and(|ext| ext == "sql"))
        .count();
    assert!(arquivos > 0, "a pasta de migrações não tem .sql");
    let embutidas = sqlx::migrate!().iter().count();
    assert_eq!(
        embutidas, arquivos,
        "migrate! embutiu {embutidas} migrações e a pasta tem {arquivos} .sql: binário com conjunto antigo"
    );
}

#[test]
fn build_rs_avisa_o_cargo_que_a_pasta_de_migracoes_muda_o_build() {
    let build = include_str!("../build.rs");
    assert!(
        build.contains(r#"println!("cargo:rerun-if-changed=migrations");"#),
        "build.rs sem o aviso de rerun-if-changed=migrations: migração nova não recompila o crate"
    );
}
