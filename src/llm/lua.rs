use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

use mlua::{HookTriggers, Lua, LuaOptions, LuaSerdeExt, StdLib, Table, VmState};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    config::LlmConfig,
    error::{AppError, AppResult},
};

pub const OPENAI_SCRIPT: &str = include_str!("../../adapters/openai.lua");
pub const ANTHROPIC_SCRIPT: &str = include_str!("../../adapters/anthropic.lua");

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderConfig {
    pub adapter: String,
    pub base_url: String,
    #[serde(default)]
    pub credential_env: Option<String>,
    #[serde(default)]
    pub credential_file: Option<PathBuf>,
    pub options: Value,
}

pub struct LoadedProvider {
    pub config: ProviderConfig,
    pub script: String,
    pub source: String,
    legacy_key: Option<String>,
}

impl LoadedProvider {
    pub fn load(path: Option<&Path>, legacy: &LlmConfig) -> AppResult<Self> {
        if let Some(path) = path {
            return Self::from_file(path);
        }
        Ok(Self {
            config: ProviderConfig {
                adapter: "openai".into(),
                base_url: legacy.base_url.clone(),
                credential_env: None,
                credential_file: None,
                options: serde_json::json!({"model": legacy.model, "max_output_tokens": legacy.max_tokens, "temperature": legacy.temperature}),
            },
            script: OPENAI_SCRIPT.into(),
            source: "legacy-config".into(),
            legacy_key: Some(legacy.api_key.clone()),
        })
    }

    pub fn from_file(path: &Path) -> AppResult<Self> {
        let text = read_limited(path, 64 * 1024)?;
        let mut config: ProviderConfig = serde_json::from_str(&text)
            .map_err(|_| AppError::Config("invalid provider JSON".into()))?;
        let parent = path.parent().unwrap_or(Path::new("."));
        let script = match config.adapter.as_str() {
            "openai" => OPENAI_SCRIPT.to_owned(),
            "anthropic" => ANTHROPIC_SCRIPT.to_owned(),
            script => read_limited(&parent.join(script), 64 * 1024)?,
        };
        if let Some(file) = config.credential_file.as_mut() {
            *file = parent.join(&*file);
        }
        Ok(Self {
            source: format!("{text}\n{script}"),
            config,
            script,
            legacy_key: None,
        })
    }

    pub fn validate(&self) -> AppResult<()> {
        let url = reqwest::Url::parse(&self.config.base_url)
            .map_err(|_| AppError::Config("invalid provider base_url".into()))?;
        if !matches!(url.scheme(), "http" | "https")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(AppError::Config("provider base_url must be an HTTP(S) origin/path without credentials, query or fragment".into()));
        }
        if self.config.credential_file.is_some() && self.config.credential_env.is_some() {
            return Err(AppError::Config(
                "choose credential_env or credential_file".into(),
            ));
        }
        if self
            .config
            .options
            .get("model")
            .and_then(Value::as_str)
            .is_none_or(|v| v.trim().is_empty())
        {
            return Err(AppError::Config(
                "provider options.model is required".into(),
            ));
        }
        if self
            .config
            .options
            .get("max_output_tokens")
            .and_then(Value::as_u64)
            .is_none_or(|v| v == 0)
        {
            return Err(AppError::Config(
                "provider options.max_output_tokens must be positive".into(),
            ));
        }
        let adapter = LuaAdapter::new(&self.script)?;
        let spec = adapter.build_request(&serde_json::json!({"messages":[{"role":"user","content":"validation"}],"stream":false}), &self.config.options)?;
        self.validate_request(&spec)
    }

    pub fn validate_request(&self, request: &RequestSpec) -> AppResult<()> {
        if !request.path.starts_with('/')
            || request.path.starts_with("//")
            || request.path.contains(['\\', '#'])
        {
            return Err(AppError::Config(
                "adapter must return a relative HTTP path".into(),
            ));
        }
        if serde_json::to_vec(&request.body)?.len() > 4 * 1024 * 1024 {
            return Err(AppError::BadRequest(
                "compression request exceeds 4 MiB".into(),
            ));
        }
        Ok(())
    }

    pub fn credential(&self) -> AppResult<String> {
        if let Some(key) = &self.legacy_key {
            return Ok(key.clone());
        }
        if let Some(file) = &self.config.credential_file {
            let key = read_limited(file, 16 * 1024)?.trim().to_owned();
            if key.is_empty() {
                return Err(AppError::UpstreamPermanent(
                    "compression provider credential is missing".into(),
                ));
            }
            return Ok(key);
        }
        if let Some(name) = &self.config.credential_env {
            return std::env::var(name)
                .ok()
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| {
                    AppError::UpstreamPermanent("compression provider credential is missing".into())
                });
        }
        Ok(String::new())
    }
}

fn read_limited(path: &Path, limit: u64) -> AppResult<String> {
    use std::io::Read;
    let file = std::fs::File::open(path)
        .map_err(|_| AppError::Config(format!("cannot read {}", path.display())))?;
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| AppError::Config("cannot read provider file".into()))?;
    if bytes.len() as u64 > limit {
        return Err(AppError::Config("provider file is too large".into()));
    }
    String::from_utf8(bytes).map_err(|_| AppError::Config("provider file must be UTF-8".into()))
}

#[derive(Deserialize)]
pub struct RequestSpec {
    pub path: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub auth: Option<AuthSpec>,
    pub body: Value,
}
#[derive(Deserialize)]
pub struct AuthSpec {
    pub header: String,
    #[serde(default)]
    pub prefix: String,
}
#[derive(Deserialize)]
pub struct Generation {
    pub message: GeneratedMessage,
    pub finish_reason: String,
}
#[derive(Deserialize)]
pub struct GeneratedMessage {
    pub content: Option<String>,
}

pub struct LuaAdapter {
    lua: Lua,
    module: Table,
    budget: Arc<AtomicUsize>,
}

impl LuaAdapter {
    pub fn new(source: &str) -> AppResult<Self> {
        let lua = Lua::new_with(
            StdLib::TABLE | StdLib::STRING | StdLib::MATH | StdLib::UTF8,
            LuaOptions::default(),
        )
        .map_err(lua_error)?;
        lua.set_memory_limit(32 * 1024 * 1024).map_err(lua_error)?;
        lua.globals()
            .set("json_null", mlua::Value::NULL)
            .map_err(lua_error)?;
        for name in [
            "dofile",
            "loadfile",
            "load",
            "print",
            "collectgarbage",
            "pcall",
            "xpcall",
        ] {
            lua.globals()
                .set(name, mlua::Value::Nil)
                .map_err(lua_error)?;
        }
        let budget = Arc::new(AtomicUsize::new(1000));
        let remaining = budget.clone();
        lua.set_hook(
            HookTriggers::new().every_nth_instruction(1000),
            move |_, _| {
                if remaining
                    .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_sub(1))
                    .is_err()
                {
                    return Err(mlua::Error::RuntimeError(
                        "Lua instruction budget exceeded".into(),
                    ));
                }
                Ok(VmState::Continue)
            },
        )
        .map_err(lua_error)?;
        lua.globals()
            .set(
                "json_decode",
                lua.create_function(|lua, text: String| {
                    let value: Value =
                        serde_json::from_str(&text).map_err(mlua::Error::external)?;
                    lua.to_value(&value)
                })
                .map_err(lua_error)?,
            )
            .map_err(lua_error)?;
        lua.globals()
            .set(
                "json_encode",
                lua.create_function(|lua, value: mlua::Value| {
                    let value: Value = lua.from_value(value)?;
                    serde_json::to_string(&value).map_err(mlua::Error::external)
                })
                .map_err(lua_error)?,
            )
            .map_err(lua_error)?;
        let module: Table = lua
            .load(source)
            .set_name("provider_adapter")
            .set_mode(mlua::chunk::ChunkMode::Text)
            .eval()
            .map_err(lua_error)?;
        if module.get::<u32>("api_version").map_err(lua_error)? != 1 {
            return Err(AppError::Config("unsupported adapter api_version".into()));
        }
        for name in ["build_request", "parse_response", "parse_event"] {
            module.get::<mlua::Function>(name).map_err(lua_error)?;
        }
        Ok(Self {
            lua,
            module,
            budget,
        })
    }

    pub fn build_request(&self, input: &Value, options: &Value) -> AppResult<RequestSpec> {
        self.budget.store(1000, Ordering::Relaxed);
        let function: mlua::Function = self.module.get("build_request").map_err(lua_error)?;
        let result = function
            .call((
                self.lua.to_value(input).map_err(lua_error)?,
                self.lua.to_value(options).map_err(lua_error)?,
            ))
            .map_err(lua_error)?;
        self.lua.from_value(result).map_err(lua_error)
    }
    pub fn parse_response(&self, response: &Value) -> AppResult<Generation> {
        self.budget.store(1000, Ordering::Relaxed);
        let function: mlua::Function = self.module.get("parse_response").map_err(lua_error)?;
        let result = function
            .call(self.lua.to_value(response).map_err(lua_error)?)
            .map_err(lua_error)?;
        self.lua.from_value(result).map_err(lua_error)
    }
}

fn lua_error(_error: mlua::Error) -> AppError {
    // Arbitrary Lua error strings can contain prompt data.
    AppError::UpstreamPermanent("Lua adapter execution or contract validation failed".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn both_lua_protocols_build_requests_and_parse_summaries() {
        let input = json!({"messages":[{"role":"system","content":"summarize"},{"role":"user","content":"你好"}],"stream":false});
        let options = json!({"model":"test","max_output_tokens":128,"temperature":0.2});
        let openai = LuaAdapter::new(OPENAI_SCRIPT).unwrap();
        let spec = openai.build_request(&input, &options).unwrap();
        assert_eq!(spec.path, "/chat/completions");
        assert_eq!(spec.body["messages"], input["messages"]);
        assert_eq!(spec.body["stream"], false);
        let output = openai
            .parse_response(
                &json!({"choices":[{"message":{"content":"summary"},"finish_reason":"stop"}]}),
            )
            .unwrap();
        assert_eq!(output.message.content.as_deref(), Some("summary"));
        let anthropic = LuaAdapter::new(ANTHROPIC_SCRIPT).unwrap();
        let spec = anthropic.build_request(&input, &options).unwrap();
        assert_eq!(spec.path, "/v1/messages");
        assert_eq!(spec.body["system"][0]["text"], "summarize");
        assert_eq!(spec.body["messages"][0]["content"][0]["text"], "你好");
        let output = anthropic
            .parse_response(
                &json!({"content":[{"type":"text","text":"summary"}],"stop_reason":"end_turn"}),
            )
            .unwrap();
        assert_eq!(output.finish_reason, "stop");
    }

    #[test]
    fn lua_rejects_unbounded_execution_and_host_access() {
        assert!(LuaAdapter::new("while true do end").is_err());
        assert!(LuaAdapter::new("return io.open('/tmp/anything')").is_err());
        assert!(LuaAdapter::new("return {api_version=2}").is_err());
        assert!(LuaAdapter::new(&format!("assert(os == nil and io == nil and package == nil and debug == nil and load == nil)\n{OPENAI_SCRIPT}")).is_ok());
    }

    #[test]
    fn lua_preserves_json_null_and_empty_collections() {
        let input = json!({"messages":[{"role":"user","content":"test"}], "stream":false,
            "tools":[{"type":"function","function":{"name":"f","parameters":{"properties":{},"required":[],"enum":[null,"value"],"default":null}}}]});
        let options = json!({"model":"test","max_output_tokens":128});
        let spec = LuaAdapter::new(OPENAI_SCRIPT)
            .unwrap()
            .build_request(&input, &options)
            .unwrap();
        assert_eq!(spec.body["tools"], input["tools"]);
    }

    #[test]
    fn provider_files_validate_without_credentials_or_model_calls() {
        let provider =
            LoadedProvider::from_file(Path::new("providers/compression.example.json")).unwrap();
        provider.validate().unwrap();
    }
}
