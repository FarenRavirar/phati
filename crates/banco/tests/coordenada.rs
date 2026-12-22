// Spec 020 T5.5.2 (R24): coordenada de entrada com CRS explícito, graus decimais, finitude e faixa.
// Sem banco e sem SQL: é validação pura do texto que chega de fora.

use banco::coordenada::{Crs, ErroCoordenada, validar_coordenada, validar_grau};

#[test]
fn caminho_feliz_aceita_crs_permitidos_e_graus_nos_limites() {
    let c = validar_coordenada("EPSG:4326", "-46.5", "-19.25").unwrap();
    assert_eq!(c.crs, Crs::Wgs84);
    assert_eq!(c.crs.epsg(), 4326);
    assert_eq!(c.lon, -46.5);
    assert_eq!(c.lat, -19.25);

    let sirgas = validar_coordenada("EPSG:4674", "180", "-90").unwrap();
    assert_eq!(sirgas.crs, Crs::Sirgas2000);
    assert_eq!(sirgas.crs.epsg(), 4674);

    // Limites exatos e 7 casas: aceitos.
    assert_eq!(validar_grau("-0.0000001", -180.0, 180.0), Ok(-0.0000001));
    assert_eq!(validar_grau("-180.0000000", -180.0, 180.0), Ok(-180.0));
    assert_eq!(validar_grau("90", -90.0, 90.0), Ok(90.0));
}

#[test]
fn caminho_infeliz_recusa_crs_fora_da_lista() {
    for crs in [
        "EPSG:3857",
        "4326",
        "epsg:4326",
        "",
        " EPSG:4326",
        "EPSG:4326 ",
        "EPSG:4326\0",
    ] {
        assert_eq!(
            validar_coordenada(crs, "1", "1"),
            Err(ErroCoordenada::CrsNaoPermitido),
            "CRS {crs:?} deveria ser recusado"
        );
    }
}

#[test]
fn caminho_infeliz_recusa_vazio_e_formato_hostil() {
    assert_eq!(
        validar_grau("", -180.0, 180.0),
        Err(ErroCoordenada::Ausente)
    );
    for hostil in [
        "-", ".", "-.5", "5.", "1..2", "NaN", "inf", "-inf", "1e3", "+1", " 1", "1 ", "0x10",
        "--1", "1\0", "١", "١.٥",
    ] {
        assert_eq!(
            validar_grau(hostil, -180.0, 180.0),
            Err(ErroCoordenada::FormatoInvalido),
            "entrada {hostil:?} deveria ser recusada por formato"
        );
    }
    // Hostil longo: passa do limite de 12 caracteres antes de qualquer checagem de formato.
    for longo in ["<script>alert(1)</script>", "1;DROP TABLE x"] {
        assert_eq!(
            validar_grau(longo, -180.0, 180.0),
            Err(ErroCoordenada::TamanhoExcedido),
            "entrada {longo:?} deveria ser recusada por tamanho"
        );
    }
}

#[test]
fn caminho_infeliz_recusa_casas_e_tamanho_acima_do_limite() {
    assert_eq!(
        validar_grau("1.12345678", -180.0, 180.0),
        Err(ErroCoordenada::CasasExcedidas)
    );
    // 13 caracteres: acima de 12, mesmo que o valor esteja na faixa.
    assert_eq!(
        validar_grau("12345678.8901", -180.0, 180.0),
        Err(ErroCoordenada::TamanhoExcedido)
    );
}

#[test]
fn caminho_infeliz_recusa_fora_da_faixa_e_nao_finito() {
    assert_eq!(
        validar_grau("180.0000001", -180.0, 180.0),
        Err(ErroCoordenada::ForaDaFaixa)
    );
    assert_eq!(
        validar_grau("-181", -180.0, 180.0),
        Err(ErroCoordenada::ForaDaFaixa)
    );
    assert_eq!(
        validar_grau("-90.0000001", -90.0, 90.0),
        Err(ErroCoordenada::ForaDaFaixa)
    );
    assert_eq!(
        validar_coordenada("EPSG:4326", "10", "91"),
        Err(ErroCoordenada::ForaDaFaixa)
    );
}
