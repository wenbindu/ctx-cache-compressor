use std::sync::Arc;

use ctx_cache_compressor::{
    api::routes::build_router,
    config::AppConfig,
    service::{build_app_state, init_tracing, serve},
};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let mut check = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--version" => {
                println!("ctx-cache-compressor {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            "--check-config" => check = true,
            "--config" => {
                let path = args
                    .next()
                    .ok_or_else(|| anyhow::anyhow!("--config requires a path"))?;
                std::env::set_var("CTX_CACHE_COMPRESSOR_CONFIG_FILE", path);
            }
            "--help" | "-h" => {
                println!("ctx-cache-compressor [--config FILE] [--check-config] [--version]");
                return Ok(());
            }
            _ => anyhow::bail!("unknown argument: {arg}"),
        }
    }
    init_tracing();

    let config = Arc::new(AppConfig::load()?);
    if check {
        ctx_cache_compressor::llm::client::LlmClient::new(
            config.llm.clone(),
            config.compression.provider_file.clone(),
        )?;
        println!("configuration and compression Lua adapter are valid");
        return Ok(());
    }
    let state = build_app_state(config.clone())?;
    let app = build_router(state);
    serve(config, app, "ctx-cache-compressor").await
}
