//! Bloqueio crescente por conta (spec 021 R14; T1.1). Sem IO: o contador e o `bloqueado_ate` vêm de `app.pessoa`.
//! Espelha `servidor/identidade/login.py:27-39` (`_bloqueio_em_segundos` e `registrar_falha`) e
//! `servidor/projeto/settings.py:285-287` (5 falhas, 30 s de base, teto de 15 min). O contador é da conta, nunca do IP.

/// Falhas consecutivas até o primeiro bloqueio (`servidor/projeto/settings.py:285`).
const FALHAS_ATE_BLOQUEIO: i32 = 5;
/// Primeiro bloqueio, em segundos (`servidor/projeto/settings.py:286`).
const BLOQUEIO_BASE_SEGUNDOS: i64 = 30;
/// Teto do bloqueio, em segundos (`servidor/projeto/settings.py:287`).
const BLOQUEIO_TETO_SEGUNDOS: i64 = 15 * 60;

/// Segundos de bloqueio depois de `falhas` consecutivas. Abaixo do limite não há bloqueio (0, nunca um número
/// negativo). A partir do limite dobra a cada falha, até o teto (`login.py:29`: `base * 2**excesso`).
fn duracao_bloqueio_segundos(falhas: i32) -> i64 {
    if falhas < FALHAS_ATE_BLOQUEIO {
        return 0;
    }
    let excesso = (falhas - FALHAS_ATE_BLOQUEIO) as u32;
    BLOQUEIO_BASE_SEGUNDOS
        .saturating_mul(2_i64.saturating_pow(excesso))
        .min(BLOQUEIO_TETO_SEGUNDOS)
}

/// Bloqueio vigente na tentativa: `restante` são os segundos até `bloqueado_ate` (`None` sem bloqueio gravado).
/// Só vale o que ainda falta; zero ou negativo já passou e não bloqueia (`login.py:62`).
pub fn bloqueio_vigente(restante: Option<i64>) -> Option<i64> {
    restante.filter(|segundos| *segundos > 0)
}

/// Resultado de uma senha errada: contador novo e o bloqueio que ele gera (0 quando ainda não bloqueia).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RegistroFalha {
    pub falhas: i32,
    pub segundos_de_bloqueio: i64,
}

impl RegistroFalha {
    /// A falha desta tentativa bloqueou a conta (`login.py:35`: o limite é atingido ou ultrapassado).
    pub fn bloqueou(&self) -> bool {
        self.segundos_de_bloqueio > 0
    }
}

/// Conta uma falha sobre `falhas_antes` (saturando no teto do `i32`, sem estourar) e devolve o bloqueio que ela gera.
pub fn registrar_falha(falhas_antes: i32) -> RegistroFalha {
    let falhas = falhas_antes.saturating_add(1);
    RegistroFalha {
        falhas,
        segundos_de_bloqueio: duracao_bloqueio_segundos(falhas),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sem_bloqueio_abaixo_do_limite() {
        for falhas in 0..FALHAS_ATE_BLOQUEIO {
            assert_eq!(duracao_bloqueio_segundos(falhas), 0, "falhas {falhas}");
        }
    }

    #[test]
    fn primeiro_bloqueio_e_a_base_e_dobra_ate_o_teto() {
        assert_eq!(duracao_bloqueio_segundos(5), 30);
        assert_eq!(duracao_bloqueio_segundos(6), 60);
        assert_eq!(duracao_bloqueio_segundos(7), 120);
        assert_eq!(duracao_bloqueio_segundos(8), 240);
        assert_eq!(duracao_bloqueio_segundos(9), 480);
        // 30 * 2^5 = 960 passa do teto de 900: trava em 15 min.
        assert_eq!(duracao_bloqueio_segundos(10), 900);
        assert_eq!(duracao_bloqueio_segundos(20), 900);
    }

    #[test]
    fn falhas_extremas_nao_estouram_nem_passam_do_teto() {
        assert_eq!(duracao_bloqueio_segundos(i32::MAX), 900);
    }

    #[test]
    fn falhas_negativas_nao_bloqueiam() {
        assert_eq!(duracao_bloqueio_segundos(-1), 0);
        assert_eq!(duracao_bloqueio_segundos(i32::MIN), 0);
    }

    #[test]
    fn bloqueio_vigente_so_quando_ainda_falta_tempo() {
        assert_eq!(bloqueio_vigente(None), None);
        assert_eq!(bloqueio_vigente(Some(0)), None);
        assert_eq!(bloqueio_vigente(Some(-5)), None);
        assert_eq!(bloqueio_vigente(Some(1)), Some(1));
        assert_eq!(bloqueio_vigente(Some(900)), Some(900));
    }

    #[test]
    fn quinta_falha_bloqueia_com_30_segundos() {
        let registro = registrar_falha(4);
        assert_eq!(
            registro,
            RegistroFalha {
                falhas: 5,
                segundos_de_bloqueio: 30
            }
        );
        assert!(registro.bloqueou());
    }

    #[test]
    fn falha_antes_do_limite_nao_bloqueia() {
        let primeira = registrar_falha(0);
        assert_eq!(primeira.falhas, 1);
        assert!(!primeira.bloqueou());
        let quarta = registrar_falha(3);
        assert_eq!(quarta.falhas, 4);
        assert!(!quarta.bloqueou());
    }

    #[test]
    fn falha_no_maximo_do_contador_satura_sem_estourar() {
        let registro = registrar_falha(i32::MAX);
        assert_eq!(registro.falhas, i32::MAX);
        assert_eq!(registro.segundos_de_bloqueio, 900);
    }
}
