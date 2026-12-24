// `sqlx::migrate!` só embute as migrações na compilação. Sem este aviso, uma migração nova não recompila o crate e o
// binário segue com o conjunto antigo (doc do sqlx 0.9.1, `sqlx::migrate!`: "print cargo:rerun-if-changed=migrations").
fn main() {
    println!("cargo:rerun-if-changed=migrations");
}
