mod common;

use std::{
    ffi::{OsStr, OsString},
    process::Command,
};

const VARIAVEL: &str = "LLVM_PROFILE_FILE";

fn valor_de(comando: &Command) -> Option<Option<OsString>> {
    comando
        .get_envs()
        .find(|(nome, _)| nome.to_str() == Some(VARIAVEL))
        .map(|(_, valor)| valor.map(OsStr::to_os_string))
}

fn com_variavel<T>(valor: Option<&str>, executar: impl FnOnce() -> T) -> T {
    let anterior = std::env::var_os(VARIAVEL);
    match valor {
        Some(v) => unsafe { std::env::set_var(VARIAVEL, v) },
        None => unsafe { std::env::remove_var(VARIAVEL) },
    }
    let resultado = std::panic::catch_unwind(std::panic::AssertUnwindSafe(executar));
    match anterior {
        Some(v) => unsafe { std::env::set_var(VARIAVEL, v) },
        None => unsafe { std::env::remove_var(VARIAVEL) },
    }
    match resultado {
        Ok(valor) => valor,
        Err(panico) => std::panic::resume_unwind(panico),
    }
}

#[test]
#[serial_test::serial]
fn preservar_perfil_std_copia_llvm_profile_file_quando_presente() {
    let perfil = ["perfil", "-sintetico.profraw"].concat();
    com_variavel(Some(&perfil), || {
        let mut comando = Command::new("verdade");
        comando.env_clear();
        common::preservar_perfil_std(&mut comando);
        assert_eq!(valor_de(&comando), Some(Some(OsString::from(&perfil))));
    });
}

#[test]
#[serial_test::serial]
fn preservar_perfil_std_nao_adiciona_variavel_quando_ausente() {
    com_variavel(None, || {
        let mut comando = Command::new("verdade");
        comando.env_clear();
        common::preservar_perfil_std(&mut comando);
        assert_eq!(valor_de(&comando), None);
    });
}

fn comando_tokio_com_perfil() -> tokio::process::Command {
    let mut comando = tokio::process::Command::new("verdade");
    comando.env_clear();
    common::preservar_perfil(&mut comando);
    comando
}

#[test]
#[serial_test::serial]
fn preservar_perfil_tokio_copia_llvm_profile_file_quando_presente() {
    let perfil = ["perfil", "-sintetico.profraw"].concat();
    com_variavel(Some(&perfil), || {
        let comando = comando_tokio_com_perfil();
        assert_eq!(
            valor_de(comando.as_std()),
            Some(Some(OsString::from(&perfil)))
        );
    });
}

#[test]
#[serial_test::serial]
fn preservar_perfil_tokio_nao_adiciona_variavel_quando_ausente() {
    com_variavel(None, || {
        let comando = comando_tokio_com_perfil();
        assert_eq!(valor_de(comando.as_std()), None);
    });
}
