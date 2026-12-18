//! Ponte wasm mínima para ações de mapa que pertencem ao navegador.

#[cfg(any(target_arch = "wasm32", test))]
fn validar_status(texto: &str) -> Result<&str, &'static str> {
    (!texto.trim().is_empty())
        .then_some(texto)
        .ok_or("status vazio")
}

#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
fn status(texto: &str) -> Result<(), JsValue> {
    validar_status(texto).map_err(JsValue::from_str)?;
    let documento = web_sys::window()
        .and_then(|janela| janela.document())
        .ok_or_else(|| JsValue::from_str("documento ausente"))?;
    let elemento = documento
        .get_element_by_id("ponte-status")
        .ok_or_else(|| JsValue::from_str("status do mapa ausente"))?;
    elemento.set_text_content(Some(texto));
    Ok(())
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn enquadrar() -> Result<(), JsValue> {
    status("Mapa pronto.")
}

#[cfg(test)]
mod tests {
    use super::validar_status;

    #[test]
    fn aceita_status_preenchido() {
        assert_eq!(validar_status("Mapa pronto."), Ok("Mapa pronto."));
    }

    #[test]
    fn rejeita_status_vazio() {
        assert_eq!(validar_status("  \n"), Err("status vazio"));
    }
}
