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
        Ok(Self::da_raiz(&bruta))
    }

    pub fn de_variavel(valor: Option<&str>) -> Result<Self, ErroBanco> {
        Self::de_texto(valor.ok_or(ErroBanco::ChaveCpfAusente)?)
    }

    pub fn do_ambiente() -> Result<Self, ErroBanco> {
        let texto = std::env::var(VARIAVEL_CHAVE_CPF).ok();
        Self::de_variavel(texto.as_deref())
    }

    fn da_raiz(raiz: &[u8]) -> Self {
        let (prk, _) = Hkdf::<Sha256>::extract(None, raiz);
        Self {
            subchave_busca: expandir_um_bloco(&prk, ROTULO_BUSCA),
            subchave_cifra: expandir_um_bloco(&prk, ROTULO_CIFRA),
        }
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

    /// Chave Fernet (base64url, 32 bytes) da cifra legada do Django: a subchave `phati/cpf/cifra` que
    /// `servidor/identidade/cpf.py` deriva da mesma raiz. Só a importação one-shot (T5.13) decifra com ela.
    pub fn chave_fernet(&self) -> String {
        URL_SAFE.encode(self.subchave_cifra)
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

// HKDF-Expand de um bloco só (L = 32 = HashLen): T(1) = HMAC(PRK, rotulo || 0x01). Sai igual ao
// `Hkdf::expand` e o `cpf_busca` gravado não muda. Sem buffer inicializado com zeros: a saída é o
// próprio HMAC, então nenhum valor fixo entra como chave.
fn expandir_um_bloco(prk: &[u8], rotulo: &[u8]) -> [u8; TAMANHO_CHAVE] {
    let mut mac = Hmac::<Sha256>::new_from_slice(prk).expect("HMAC aceita PRK de qualquer tamanho");
    mac.update(rotulo);
    mac.update(&[1u8]);
    mac.finalize().into_bytes().into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subchaves_de_busca_e_cifra_sao_distintas() {
        let raiz = [7u8; TAMANHO_CHAVE];
        let chave = ChaveCpf::da_raiz(&raiz);
        assert_ne!(chave.subchave_busca, chave.subchave_cifra);
    }

    // Vetor sintético gerado com `servidor/identidade/cpf.py` (HKDF SHA-256, info `phati/cpf/cifra`, raiz 0x11 × 32):
    // a chave Fernet e o token saem de `cryptography` do Python, não desta implementação.
    const CHAVE_FERNET_DJANGO_SINTETICA: &str = "kF5R-OPGMxx4-2gsr_YXIors5yX_f3_LRpnn9_8OKeE=";
    const TOKEN_DJANGO_SINTETICO: &str = "gAAAAABrJ_EZSsYvTUk4Ng4GkSfzZGosFDpIM20R-mZ5cbeBgjjtgqzXbXkVHLKMr0ZRk5Rptzwjvpp3qelkyq5KHbRzfxUpxA==";

    #[test]
    fn chave_fernet_bate_com_o_vetor_do_django() {
        let chave = ChaveCpf::da_raiz(&[0x11u8; TAMANHO_CHAVE]);
        assert_eq!(chave.chave_fernet(), CHAVE_FERNET_DJANGO_SINTETICA);
    }

    #[test]
    fn token_do_django_decifra_com_a_chave_legada_e_nao_com_outra() {
        let chave = ChaveCpf::da_raiz(&[0x11u8; TAMANHO_CHAVE]);
        let fernet = fernet::Fernet::new(&chave.chave_fernet()).expect("chave Fernet canônica");
        let claro = fernet
            .decrypt(TOKEN_DJANGO_SINTETICO)
            .expect("token do Django sintético");
        assert_eq!(claro, b"52998224725");
        let outra = ChaveCpf::da_raiz(&[0x22u8; TAMANHO_CHAVE]);
        let errada = fernet::Fernet::new(&outra.chave_fernet()).expect("chave Fernet canônica");
        assert!(errada.decrypt(TOKEN_DJANGO_SINTETICO).is_err());
    }

    #[test]
    fn expansao_de_um_bloco_bate_com_hkdf_expand_da_biblioteca() {
        let raiz = [7u8; TAMANHO_CHAVE];
        let hkdf = Hkdf::<Sha256>::new(None, &raiz);
        let mut esperado = vec![0u8; TAMANHO_CHAVE];
        hkdf.expand(ROTULO_CIFRA, &mut esperado).unwrap();
        let (prk, _) = Hkdf::<Sha256>::extract(None, &raiz);
        assert_eq!(
            expandir_um_bloco(&prk, ROTULO_CIFRA).as_slice(),
            esperado.as_slice()
        );
    }
}
