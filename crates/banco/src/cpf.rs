use crate::ErroBanco;
use base64::{Engine as _, engine::general_purpose::URL_SAFE};
use chacha20poly1305::{
    ChaCha20Poly1305, Nonce,
    aead::{Aead, Generate, KeyInit},
};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::Sha256;

const ROTULO_BUSCA: &[u8] = b"phati/cpf/busca";
const ROTULO_CIFRA: &[u8] = b"phati/cpf/cifra";
const TAMANHO_CHAVE: usize = 32;
const TAMANHO_NONCE: usize = 12;
const TAMANHO_TAG: usize = 16;
pub const VARIAVEL_CHAVE_CPF: &str = "PHATI_CHAVE_CPF";

// Chave derivada de PHATI_CHAVE_CPF. Não implementa Debug para o material da chave não ir para log.
#[derive(Clone)]
pub struct ChaveCpf {
    subchave_busca: [u8; TAMANHO_CHAVE],
    subchave_cifra: [u8; TAMANHO_CHAVE],
}

impl ChaveCpf {
    /// Aceita só a forma canônica: 32 bytes em base64url com o padding que `urlsafe_b64encode` gera.
    pub fn de_texto(texto: &str) -> Result<Self, ErroBanco> {
        let bruta = URL_SAFE
            .decode(texto.as_bytes())
            .map_err(|_| ErroBanco::ChaveCpfInvalida)?;
        if bruta.len() != TAMANHO_CHAVE || URL_SAFE.encode(&bruta) != texto {
            return Err(ErroBanco::ChaveCpfInvalida);
        }
        Self::da_raiz(&bruta)
    }

    pub fn de_variavel(valor: Option<&str>) -> Result<Self, ErroBanco> {
        Self::de_texto(valor.ok_or(ErroBanco::ChaveCpfAusente)?)
    }

    pub fn do_ambiente() -> Result<Self, ErroBanco> {
        let texto = std::env::var(VARIAVEL_CHAVE_CPF).ok();
        Self::de_variavel(texto.as_deref())
    }

    fn da_raiz(raiz: &[u8]) -> Result<Self, ErroBanco> {
        let hkdf = Hkdf::<Sha256>::new(None, raiz);
        let mut subchave_busca = [0u8; TAMANHO_CHAVE];
        hkdf.expand(ROTULO_BUSCA, &mut subchave_busca)
            .map_err(|_| ErroBanco::ChaveCpfInvalida)?;
        let mut subchave_cifra = [0u8; TAMANHO_CHAVE];
        hkdf.expand(ROTULO_CIFRA, &mut subchave_cifra)
            .map_err(|_| ErroBanco::ChaveCpfInvalida)?;
        Ok(Self {
            subchave_busca,
            subchave_cifra,
        })
    }

    /// HMAC-SHA256 em hex de 64 caracteres, igual ao `cpf_busca` do Python.
    pub fn busca(&self, cpf: &str) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.subchave_busca)
            .expect("HMAC-SHA256 aceita chave de 32 bytes");
        mac.update(cpf.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    /// ChaCha20-Poly1305 com nonce aleatório por cifra: `nonce (12) || cifra + tag`.
    pub fn cifrar(&self, cpf: &str) -> Result<Vec<u8>, ErroBanco> {
        let cifra = ChaCha20Poly1305::new_from_slice(&self.subchave_cifra)
            .map_err(|_| ErroBanco::ChaveCpfInvalida)?;
        let nonce = Nonce::generate();
        let mut saida = nonce.to_vec();
        let texto = cifra
            .encrypt(&nonce, cpf.as_bytes())
            .map_err(|_| ErroBanco::CifraCpfInvalida)?;
        saida.extend_from_slice(&texto);
        Ok(saida)
    }

    pub fn decifrar(&self, cifrado: &[u8]) -> Result<String, ErroBanco> {
        if cifrado.len() < TAMANHO_NONCE + TAMANHO_TAG {
            return Err(ErroBanco::CifraCpfInvalida);
        }
        let (bytes_nonce, texto) = cifrado.split_at(TAMANHO_NONCE);
        let nonce = Nonce::try_from(bytes_nonce).map_err(|_| ErroBanco::CifraCpfInvalida)?;
        let cifra = ChaCha20Poly1305::new_from_slice(&self.subchave_cifra)
            .map_err(|_| ErroBanco::ChaveCpfInvalida)?;
        let claro = cifra
            .decrypt(&nonce, texto)
            .map_err(|_| ErroBanco::CifraCpfInvalida)?;
        String::from_utf8(claro).map_err(|_| ErroBanco::CifraCpfInvalida)
    }
}

pub fn valor_legado(id: i64) -> String {
    format!("removido:{id}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subchaves_de_busca_e_cifra_sao_distintas() {
        let raiz = [7u8; TAMANHO_CHAVE];
        let chave = ChaveCpf::da_raiz(&raiz).unwrap();
        assert_ne!(chave.subchave_busca, chave.subchave_cifra);
    }
}
