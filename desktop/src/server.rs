// Native Rust service lifetime. No child runtime, line protocol, or Node installation.
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Clone, Debug)]
pub struct Paths {
    pub root: PathBuf,
    pub exports: PathBuf,
    pub system: PathBuf,
}

impl Paths {
    pub fn from_root(root: PathBuf) -> Self {
        Self {
            exports: root.join("Exports"),
            system: root.join(".sheet"),
            root,
        }
    }
}

#[derive(Debug)]
pub struct StartError {
    pub message: String,
    pub code: Option<String>,
}

pub struct Server {
    pub paths: Paths,
    inner: sheet_server::Server,
}

impl Server {
    pub fn start(root: PathBuf, assets: PathBuf, port: u16) -> Result<Arc<Self>, StartError> {
        let paths = Paths::from_root(root.clone());
        let inner = sheet_server::Server::start(root, assets, port).map_err(|message| {
            let code = (message.contains("Address already in use")
                || message.contains("address in use"))
            .then(|| "EADDRINUSE".to_owned());
            StartError { message, code }
        })?;
        Ok(Arc::new(Self { paths, inner }))
    }
    pub fn prepare_reload(&self) -> Result<(), String> {
        self.inner.prepare_reload()
    }
    pub fn cancel_reload(&self) {
        self.inner.cancel_reload();
    }
    pub fn stop(&self) -> Result<(), String> {
        self.inner.stop()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workspace_paths_remain_compatible() {
        let root = PathBuf::from("/tmp/sheet-rust");
        let paths = Paths::from_root(root.clone());
        assert_eq!(paths.root, root);
        assert_eq!(paths.exports, root.join("Exports"));
        assert_eq!(paths.system, root.join(".sheet"));
    }
}
