//! What hands a client the secret its link carries at each attempt: a WebSocket client's credential,
//! written on its upgrade, or a broker adapter's password, written in its CONNECT (decision 0050).

use core::fmt;
use std::error::Error;
use std::sync::Arc;

use tokio_util::sync::CancellationToken;

use crate::router::types::BoxFuture;

/// What a credential provider fails with.
pub type CredentialProviderError = Box<dyn Error + Send + Sync>;

/// What hands the credential an attempt carries: a WebSocket client's upgrade, or a broker
/// adapter's CONNECT, as its password.
///
/// Called at each attempt — the connect's, and each of a reconnection's, or each start of a broker
/// adapter's link — before what it carries goes, given a signal cancelled once the attempt ends,
/// opened or not: a renewed credential reaches the next connection.
pub type CredentialProvider = Arc<
    dyn Fn(CancellationToken) -> BoxFuture<Result<String, CredentialProviderError>> + Send + Sync,
>;

/// Where the credential a connection carries comes from: the credential itself, or what gives it at
/// each attempt.
///
/// ```
/// use bead::CredentialSource;
///
/// let given: CredentialSource = "Bearer x".into();
/// let asked: CredentialSource = (|_signal| async { Ok("Bearer x".to_owned()) }).into();
///
/// assert!(matches!(given, CredentialSource::Value(value) if value == "Bearer x"));
/// assert!(matches!(asked, CredentialSource::Provider(_)));
/// ```
#[derive(Clone)]
#[non_exhaustive]
pub enum CredentialSource {
    /// The same credential at each attempt.
    Value(String),
    /// The credential its provider gives at each attempt.
    Provider(CredentialProvider),
}

impl fmt::Debug for CredentialSource {
    // ! which of the two it holds, never the credential
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Value(_) => "Value",
            Self::Provider(_) => "Provider",
        })
    }
}

impl From<String> for CredentialSource {
    fn from(value: String) -> Self {
        Self::Value(value)
    }
}

impl From<&str> for CredentialSource {
    fn from(value: &str) -> Self {
        Self::Value(value.to_owned())
    }
}

impl From<CredentialProvider> for CredentialSource {
    fn from(provider: CredentialProvider) -> Self {
        Self::Provider(provider)
    }
}

impl<F, Answer> From<F> for CredentialSource
where
    F: Fn(CancellationToken) -> Answer + Send + Sync + 'static,
    Answer: Future<Output = Result<String, CredentialProviderError>> + Send + 'static,
{
    fn from(give: F) -> Self {
        Self::Provider(Arc::new(move |signal| Box::pin(give(signal))))
    }
}
