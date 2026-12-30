//! Supplies a cookbook recipe's application context to rustdoc without putting it in the guide.

use std::env;
use std::error::Error;
use std::fmt::Write as _;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

const COOKBOOK: &str = "../../../../docs/guides/cookbook-realtime.md";
const HELLO: &str = "../../../../examples/hello/rust/src";
const DEPENDENCIES: &str = "// src/dependencies.rs";
const ROLES: &str = "// src/roles.rs";

fn main() -> Result<(), Box<dyn Error>> {
    println!("cargo::rerun-if-changed={COOKBOOK}");
    println!("cargo::rerun-if-changed={HELLO}/dependencies.rs");
    println!("cargo::rerun-if-changed={HELLO}/resolvers.rs");
    println!("cargo::rerun-if-changed={HELLO}/resolvers");
    let output = PathBuf::from(env::var("OUT_DIR")?);

    let guide = fs::read_to_string(COOKBOOK)?;
    let blocks = rust_blocks(&guide);
    let mut docs = String::new();

    for (line, code) in &blocks {
        let (before, after) = context_for(code, (&blocks, &output))?;
        writeln!(docs, "### {COOKBOOK}:{line}\n\n```no_run")?;
        writeln!(docs, "# #![deny(unused_must_use)]")?;
        hidden(&mut docs, &before)?;
        if code.starts_with("// src/resolvers/hello/say_hello/tests.rs") {
            // rustdoc checks this as a program. #[test] would remove the body from the build.
            writeln!(docs, "{}", code.replace("#[tokio::test]\n", ""))?;
        } else {
            writeln!(docs, "{code}")?;
        }
        hidden(&mut docs, after)?;
        writeln!(docs, "```\n")?;
    }
    if blocks.is_empty() {
        return Err(io::Error::other("the cookbook has no Rust blocks").into());
    }
    fs::write(output.join("cookbook.md"), docs)?;
    Ok(())
}

fn rust_blocks(guide: &str) -> Vec<(usize, String)> {
    let mut fence = None;
    let mut rust: Option<(usize, String)> = None;
    let mut blocks = Vec::new();

    for (index, line) in guide.lines().enumerate() {
        if let Some(opening) = fence {
            if line.trim() == opening {
                fence = None;
                if let Some((start, code)) = rust.take() {
                    blocks.push((start, code));
                }
            } else if let Some((_, code)) = &mut rust {
                code.push_str(line);
                code.push('\n');
            }
        } else if let Some(language) = line.trim_start().strip_prefix("```") {
            fence = Some("```");
            if language == "rust" {
                rust = Some((index.saturating_add(1), String::new()));
            }
        }
    }

    blocks
}

fn hidden(docs: &mut String, context: &str) -> std::fmt::Result {
    for line in context.lines() {
        writeln!(docs, "# {line}")?;
    }
    Ok(())
}

fn block_starting<'a>(blocks: &'a [(usize, String)], start: &str) -> Result<&'a str, io::Error> {
    blocks
        .iter()
        .find_map(|(_, code)| code.starts_with(start).then_some(code.as_str()))
        .ok_or_else(|| io::Error::other(format!("the cookbook needs the block beginning {start}")))
}

fn context_for(
    code: &str,
    (blocks, output): (&[(usize, String)], &Path),
) -> Result<(String, &'static str), Box<dyn Error>> {
    let start = code.lines().next().unwrap_or_default();
    let (before, after) = match start {
        "let mut credentials = Credentials::default();" => (TOKENS.to_owned(), ""),
        DEPENDENCIES => (ACCOUNTS.to_owned(), ""),
        "// src/main.rs, in the wiring's services" => {
            let dependencies = block_starting(blocks, DEPENDENCIES)?;
            (format!("{ACCOUNTS}\n{dependencies}\n{WIRING}"), "};\n}")
        }
        "// src/resolvers/office/sign_in.rs" | "// src/resolvers/office/sign_out.rs" => {
            let dependencies = block_starting(blocks, DEPENDENCIES)?;
            (format!("{ACCOUNTS}\n{dependencies}\n{RESOLVER}"), "")
        }
        "let options = NotifyOptions::default();" => {
            let roles = block_starting(blocks, ROLES)?;
            (format!("{roles}\n{NOTIFY}"), "}")
        }
        ROLES => (String::new(), ""),
        "let sources = DebugSources::new();" => (DEBUGGED.to_owned(), "Ok(())\n}"),
        "// src/resolvers/hello/say_hello/tests.rs" => {
            let root = Path::new(HELLO).canonicalize()?;
            let dependencies = root.join("dependencies.rs");
            let resolvers = output.join("resolvers/mod.rs");
            fs::create_dir_all(output.join("resolvers/hello"))?;
            fs::copy(root.join("resolvers.rs"), &resolvers)?;
            for file in ["hello.rs", "hello/count_down.rs", "hello/say_hello.rs"] {
                fs::copy(
                    root.join("resolvers").join(file),
                    output.join("resolvers").join(file),
                )?;
            }
            let dependencies = dependencies.display().to_string();
            let resolvers = resolvers.display().to_string();
            (
                format!(
                    "use hello::generated;\n#[path = \"{}\"]\nmod dependencies;\n#[path = \"{}\"]\nmod resolvers;\nfn main() {{}}",
                    dependencies.escape_default(),
                    resolvers.escape_default()
                ),
                "",
            )
        }
        _ => {
            return Err(
                io::Error::other(format!("the cookbook block needs context: {start}")).into(),
            );
        }
    };
    Ok((before, after))
}

const TOKENS: &str = r#"
use std::sync::Arc;
use bead::{AccessTokenProvider, AccessTokenVerifier, ClientOptions, Credentials};
struct Keys;
impl Keys {
    async fn verify(&self, _token: &str) -> std::io::Result<Option<serde_json::Value>> {
        Ok(None)
    }
}
struct Tokens;
impl Tokens {
    async fn current(&self, _refresh: bool, _signal: impl Send) -> std::io::Result<String> {
        Ok(String::new())
    }
}
let audience = "office";
let keys = Arc::new(Keys);
let tokens = Arc::new(Tokens);
"#;

const ACCOUNTS: &str = "
use std::fmt::Debug;
use std::sync::Arc;
use bead::SessionManager;
pub trait Accounts: Debug + Send + Sync {
    fn find(&self, name: &str, password: &str) -> bead::BoxFuture<Option<serde_json::Value>>;
}
";

const WIRING: &str = "
fn main() {}
use hello::office::bead_wiring::{WiringOfficeOffer, WiringOfficeService, WiringServices};
mod resolvers {
    pub mod office {
        use std::sync::Arc;
        use hello::office::services::office::v1::{OfficeOutbound, OfficeResolvers, OfficeServerOptions};
        pub fn server_options(_dependencies: &Arc<super::super::Dependencies>) -> OfficeServerOptions {
            unimplemented!()
        }
        pub fn resolvers(_dependencies: &Arc<super::super::Dependencies>, _office: &OfficeOutbound) -> OfficeResolvers {
            unimplemented!()
        }
    }
}
fn services(accounts: Arc<dyn Accounts>) {
    let _services = WiringServices {
";

const RESOLVER: &str = "
use bead::{ResolverCall, ResolverError};
use bead_protobuf::ProtoCodec;
use hello::office::messages::office::v1::{
    SignInRequest, SignInResponse, SignOutRequest, SignOutResponse,
};
use hello::office::services::office::v1::OfficeFailures;
pub struct Given {
    dependencies: Arc<Dependencies>,
}
";

const DEBUGGED: &str = "
use std::sync::Arc;
use bead::{DebugSourceOptions, DebugSources, DebuggingPointOptions, MetricsRegistry, TransportServerStartOptions, WebSocketServer, create_debugging_point, server_debug_source_of};
fn main() {}
async fn debugged(server: WebSocketServer, metrics: MetricsRegistry, token: String) -> Result<(), Box<dyn std::error::Error>> {
";

const NOTIFY: &str = "
use std::sync::Arc;
use bead::{ConnectionHandle, NotifyOptions};
use hello::office::messages::office::v1::Message;
use hello::office::services::office::v1::OfficeOutbound;
struct Room { handles: Vec<ConnectionHandle> }
async fn publish(office: OfficeOutbound, handle: ConnectionHandle, room: Room, message: Message) {
";
