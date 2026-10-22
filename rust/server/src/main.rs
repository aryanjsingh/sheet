use std::path::PathBuf;

fn main() {
    if let Err(e) = run() {
        eprintln!("{e}");
        std::process::exit(1);
    }
}
fn run() -> Result<(), String> {
    let mut data = std::env::var_os("SHEET_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(
                std::env::var_os("HOME")
                    .or_else(|| std::env::var_os("USERPROFILE"))
                    .unwrap_or_else(|| ".".into()),
            )
            .join("Sheet")
        });
    let mut assets = std::env::var_os("SHEET_ASSETS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../ui"));
    let mut port = std::env::var("PORT")
        .ok()
        .map(|s| s.parse::<u16>().map_err(|_| "Invalid PORT".to_owned()))
        .transpose()?
        .unwrap_or(4317);
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--data-dir" => data = PathBuf::from(args.next().ok_or("--data-dir needs a path")?),
            "--assets-dir" => {
                assets = PathBuf::from(args.next().ok_or("--assets-dir needs a path")?)
            }
            "--port" => {
                port = args
                    .next()
                    .ok_or("--port needs a number")?
                    .parse()
                    .map_err(|_| "Invalid port")?
            }
            "--help" | "-h" => {
                println!("sheet-server [--data-dir PATH] [--assets-dir PATH] [--port PORT]");
                return Ok(());
            }
            _ => return Err(format!("Unknown argument: {arg}")),
        }
    }
    let server = sheet_server::Server::start(data, assets, port)?;
    println!("Sheet is running at {}", server.origin);
    println!("Your files: {}", server.paths.root.display());
    println!(
        "Connect an agent: claude mcp add --transport http sheet {}/mcp",
        server.origin
    );
    let signals = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    signals.block_on(async{#[cfg(unix)]{let mut term=tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).map_err(|e|e.to_string())?;tokio::select!{r=tokio::signal::ctrl_c()=>r.map_err(|e|e.to_string()),_=term.recv()=>Ok(())}}#[cfg(not(unix))]{tokio::signal::ctrl_c().await.map_err(|e|e.to_string())}})?;
    server.stop()
}
