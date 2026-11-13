use std::{
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, RwLock},
};

use serde_json::json;

use crate::{
    config::LlmConfig,
    error::{AppError, AppResult},
    llm::lua::{Generation, LoadedProvider, LuaAdapter},
};

pub trait CompressionLlm: Send + Sync {
    fn compress<'a>(
        &'a self,
        system_prompt: &'a str,
        user_prompt: &'a str,
    ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + 'a>>;
}

/// Owns only compression model transport. Chat lives in the Playground process.
pub struct LlmClient {
    http: reqwest::Client,
    provider_file: Option<PathBuf>,
    current: Arc<RwLock<Arc<LoadedProvider>>>,
}

impl LlmClient {
    pub fn new(config: LlmConfig, provider_file: Option<PathBuf>) -> AppResult<Self> {
        let provider = LoadedProvider::load(provider_file.as_deref(), &config)?;
        provider.validate()?;
        Ok(Self {
            http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            provider_file,
            current: Arc::new(RwLock::new(Arc::new(provider))),
        })
    }

    async fn request(&self, system: &str, user: &str) -> AppResult<String> {
        let path = self.provider_file.clone();
        let current = self.current.clone();
        let input = json!({ "messages": [
            {"role": "system", "content": system}, {"role": "user", "content": user}
        ], "stream": false });
        let (provider, spec) = tokio::task::spawn_blocking(move || -> AppResult<_> {
            let mut guard = current
                .write()
                .map_err(|_| AppError::Internal("provider lock poisoned".into()))?;
            if let Some(path) = path {
                match LoadedProvider::from_file(&path).and_then(|candidate| {
                    if candidate.source != guard.source {
                        candidate.validate()?;
                    }
                    Ok(candidate)
                }) {
                    Ok(candidate) => *guard = Arc::new(candidate),
                    Err(_) => tracing::warn!(
                        "compression provider reload rejected; using last valid version"
                    ),
                }
            }
            let provider = guard.clone();
            drop(guard);
            let adapter = LuaAdapter::new(&provider.script)?;
            let spec = adapter.build_request(&input, &provider.config.options)?;
            provider.validate_request(&spec)?;
            Ok((provider, spec))
        })
        .await
        .map_err(|_| AppError::Internal("provider worker failed".into()))??;

        let mut request = self.http.post(format!(
            "{}{}",
            provider.config.base_url.trim_end_matches('/'),
            spec.path
        ));
        for (name, value) in spec.headers {
            request = request.header(name, value);
        }
        if let Some(auth) = spec.auth {
            let credential = provider.credential()?;
            if !credential.is_empty() {
                request = request.header(auth.header, format!("{}{}", auth.prefix, credential));
            }
        }
        let mut response = request.json(&spec.body).send().await?;
        let status = response.status();
        if !status.is_success() {
            // Never reflect upstream bodies or credentials into context traces.
            let message = format!("compression provider returned HTTP {}", status.as_u16());
            return Err(if status.is_client_error() && status.as_u16() != 429 {
                AppError::UpstreamPermanent(message)
            } else {
                AppError::Upstream(message)
            });
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err(AppError::UpstreamPermanent(
                    "provider response exceeds 2 MiB".into(),
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        tokio::task::spawn_blocking(move || {
            let body = serde_json::from_slice(&bytes)?;
            let result: Generation = LuaAdapter::new(&provider.script)?.parse_response(&body)?;
            if result.finish_reason != "stop" {
                return Err(AppError::UpstreamPermanent(
                    "compression response did not finish normally".into(),
                ));
            }
            result
                .message
                .content
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::Upstream("empty compression response".into()))
        })
        .await
        .map_err(|_| AppError::Internal("provider worker failed".into()))?
    }
}

impl CompressionLlm for LlmClient {
    fn compress<'a>(
        &'a self,
        system_prompt: &'a str,
        user_prompt: &'a str,
    ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + 'a>> {
        Box::pin(self.request(system_prompt, user_prompt))
    }
}
