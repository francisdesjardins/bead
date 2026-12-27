//! The contract between generated code and this runtime (decision 0018), a counter from 1: a
//! generated file names the highest it needs, as a constant of its own, so a runtime too old for it
//! fails its build, E0425 where the other sides fail with TS2724 and CS0117. The counter is one
//! number a contract on every side, moved together: the Rust runtime meets the contracts 8, 11,
//! 12 and 13, and 5 where its gateway is built, and holds those alone (decisions 0051 and 0052). It moves
//! only when generated code needs something the runtime did not have. Before 1.0.0, an older constant
//! goes once the code that names it no longer conforms through this runtime; from 1.0.0 it stays for
//! the whole major. It names no release.

#[cfg(test)]
mod tests;

/// The runtime carries what a package's file of HTTP routes names (decisions 0037 and 0052).
///
/// A gateway's route table, [`HttpRoute`](crate::HttpRoute) and
/// [`route_of`](crate::route_of), its payloads and methods, and its caller, which a generated
/// `bead_http.rs` names under the feature `gateway`.
#[cfg(feature = "gateway")]
pub const GENERATED_CODE_SUPPORTS_VERSION_5: bool = true;

/// The runtime carries a server transport's option `procedures`.
///
/// The addresses a transport takes, which a generated `bead_served.rs` gives each transport of a
/// server by the key `beadc.yaml` names it (decision 0048).
pub const GENERATED_CODE_SUPPORTS_VERSION_8: bool = true;

/// The runtime carries what a package's file of services and its `bead_wiring.rs` name (decisions
/// 0018, 0035, 0051 and 0058).
///
/// - The service layer: its descriptors, its catalogue and its codecs, the server's and the client's
///   shells over [`ServiceServer`](crate::ServiceServer) and
///   [`ServiceClient`](crate::ServiceClient), and the connections `to`, `to_each` and `to_others`
///   name: a [`CommandRequester`](crate::CommandRequester) and its [`Command`](crate::Command), a
///   [`Notifier`](crate::Notifier) and its [`Recipients`](crate::Recipients), a
///   [`ServiceConnection`](crate::ServiceConnection) and
///   [`ServiceConnections`](crate::ServiceConnections).
/// - For a resolver `beadc init` writes in a file of its own: [`resolver_of`](crate::resolver_of),
///   and the [`ResolverCall`](crate::ResolverCall) it hands over.
/// - Through `bead_protobuf`, which answers to this counter: the codec of a `proto` message and the
///   validators' runtime a request's generated rules judge by.
/// - For a wiring: the factories and option types of a service's transports, the
///   [`Server`](crate::Server) each service is given, to make its resolvers' dependencies of, and
///   its clients, by the keys `beadc.yaml` gives them, several transports joined by
///   [`JoinedTransportServer`](crate::JoinedTransportServer), and a [`Client`](crate::Client)
///   whose dispose disposes its transport once its router's own dispose ran, and gives what that
///   dispose failed with.
pub const GENERATED_CODE_SUPPORTS_VERSION_11: bool = true;

/// The contract for generated code that connects a client through its own transport.
pub const GENERATED_CODE_SUPPORTS_VERSION_12: bool = true;

/// The runtime carries what a package's file of services names where a procedure it writes holds an
/// admission of several rules.
///
/// All of [`GENERATED_CODE_SUPPORTS_VERSION_11`], and
/// [`AdmissionRule::AllOf`](crate::AdmissionRule::AllOf) with its
/// [`ListedAdmissionRule`](crate::ListedAdmissionRule).
pub const GENERATED_CODE_SUPPORTS_VERSION_13: bool = true;
