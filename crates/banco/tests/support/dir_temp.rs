// Diretório temporário isolado por teste (spec 020). Incluído por `#[path]` nos testes de raster, sem dependência nova.
// Criado vazio e removido no Drop, inclusive quando uma asserção falha. Guarde o `DirTemp` até depois de fechar os datasets.

use std::fs;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static CONTADOR: AtomicU64 = AtomicU64::new(0);

pub struct DirTemp(PathBuf);

impl DirTemp {
    /// Cria `$TMP/phati020-<nome>-<pid>-<n>`, vazio e único no processo.
    pub fn novo(nome: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "phati020-{nome}-{}-{}",
            std::process::id(),
            CONTADOR.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Deref for DirTemp {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.0
    }
}

impl AsRef<Path> for DirTemp {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

impl Drop for DirTemp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
