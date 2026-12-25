//! Bead, a binary wire protocol, on the Rust side: its core — the envelope's codec, the routers
//! and their service layer, sessions and credentials, the clock and the durations, debugging and
//! metrics, the in-memory transport, the broker's core over an in-memory broker, and the joined
//! transport (decision 0044).
//!
//! Every operation takes effect as it is made, and its future only waits: a call is sent in the
//! order it is made, whatever order it is awaited in, and dropping its future cancels nothing.

mod base64url;
mod broker;
mod call_session;
mod client;
mod clock;
mod constants;
mod credentials;
mod debug;
mod duration;
mod envelope;
mod errors;
mod failure;
#[cfg(feature = "gateway")]
mod gateway;
mod generated_code;
#[cfg(feature = "http")]
mod http;
mod http_policy;
mod identity;
mod joined;
pub mod json;
mod judgement;
mod jwt_verifier;
mod life;
mod lock;
mod managers;
mod memory;
mod metrics;
#[cfg(feature = "mqtt")]
mod mqtt;
#[cfg(any(feature = "websocket", feature = "http", feature = "mqtt"))]
mod net;
mod ordered;
mod owner;
mod payloads;
mod platform;
mod router;
mod server;
mod service;
mod session_token;
#[cfg(feature = "transcoding")]
mod transcoding;
mod transport;
mod violations;
#[cfg(feature = "websocket")]
mod websocket;
mod websocket_frame;

#[cfg(any(feature = "websocket", feature = "http", feature = "mqtt"))]
pub use net::tls::TlsOptions;
/// The TLS a socket transport speaks, re-exported so that the config an application gives one is
/// of the version Bead builds on.
#[cfg(any(feature = "websocket", feature = "http", feature = "mqtt"))]
pub use rustls;
/// The runtime handle accepted by Bead's runtime options.
pub use tokio::runtime::Handle;
/// The cancellation token accepted and handed by Bead's operations.
pub use tokio_util::sync::CancellationToken;

pub use broker::adapter::{
    BrokerAdapter, BrokerCapabilities, BrokerDelivery, BrokerDown, BrokerError, BrokerListener,
    BrokerMessage, BrokerMessageOptions, BrokerPublication, BrokerPublished, BrokerStart,
    BrokerSubscription, Settle,
};
pub use broker::client::{
    BrokerTransportClient, BrokerTransportClientConnectOptions, BrokerTransportClientOptions,
    MAXIMUM_UNSENT_BYTES,
};
pub use broker::memory::{
    MemoryBroker, MemoryBrokerAdapter, MemoryBrokerAdapterOptions, MemoryBrokerFault,
    MemoryBrokerFaultOptions, MemoryBrokerOptions, TRANSPORT_BROKER,
};
pub use broker::participant::{
    BODY_GRACE_PERIOD, BrokerParticipant, BrokerParticipantOptions, BrokerRefusal,
    BrokerRefusedError, HEARTBEAT, MAXIMUM_ENVELOPE_PARTS_BYTES, MINIMUM_BODY_BYTES_PER_SECOND,
    ParticipantErrorListener, ROOT,
};
pub use broker::server::{
    ACCEPT_TIMEOUT, BrokerTransportServer, BrokerTransportServerOptions, MAXIMUM_CONNECTIONS,
    MAXIMUM_CONNECTIONS_PER_ADDRESS,
};
pub use client::{Client, ClientOptions};
pub use clock::{
    Clock, Schedule, SharedClock, SystemClock, SystemClockOptions, Timer, TimerCallback,
};
pub use constants::{
    CredentialScheme, EnvelopeFlag, EnvelopeKind, EnvelopeLayout, FailureScope, ProcedureKind,
    ProtocolCode, RouterSide, SERVER_CONNECTION_HANDLE, SESSION_TOKEN_BYTES,
};
pub use credentials::{
    Credentials, ElsewhereSession, ElsewhereVerdict, ElsewhereVerifier, JwtKeySet, JwtSetKey,
    KeySetAnswer, KeySetAsk,
};
pub use debug::participant::{ParcelVerdict, ParticipantDebugEvent, ParticipantDebugListener};
pub use debug::{
    DebugDirection, DebugFilter, DebugFilterSource, DebugType, FilterGiven, FilterRefusal,
    GivenFilter, TracedEnvelope, filter_debug, filter_envelope_debug, parse_debug_filter,
};
pub use duration::{DurationRefusal, LONGEST_TIMER, NEVER};
pub use envelope::{
    CancelHeader, ChunkHeader, Credential, CreditHeader, EnvelopeHeader, FailureHeader,
    FailureRecord, NotificationHeader, RequestHeader, ResultHeader,
};
pub use errors::{
    CallError, CapacityError, ConnectError, Disposed, ProgrammerError, ReadyStateError,
    ReconnectError, Refusal, ResolverError, TransportError,
};
pub use failure::{Failure, FailureOrigin, ProcedureAddress, escaped_of};
#[cfg(feature = "gateway")]
pub use gateway::body::HttpGatewayBody;
#[cfg(feature = "gateway")]
pub use gateway::caller::{
    HttpCallOptions, HttpCaller, HttpCallerOptions, HttpEvent, HttpRequester, HttpSubscriber,
    HttpSubscription,
};
#[cfg(feature = "gateway")]
pub use gateway::host::{
    DOCUMENT_PATH, GATEWAY_TIMEOUT, GATEWAY_WINDOW, GatewayAuthorization, GatewayErrorListener,
    HttpGateway, HttpGatewayOptions, HttpGatewayStartOptions, MAXIMUM_EXCHANGES,
    MAXIMUM_EXCHANGES_PER_ADDRESS,
};
#[cfg(feature = "gateway")]
pub use generated_code::GENERATED_CODE_SUPPORTS_VERSION_5;
pub use generated_code::{GENERATED_CODE_SUPPORTS_VERSION_8, GENERATED_CODE_SUPPORTS_VERSION_11};
#[cfg(feature = "http")]
pub use http::client::{
    HttpTransportClient, HttpTransportClientConnectOptions, HttpTransportClientOptions,
};
#[cfg(feature = "http")]
pub use http::facade::{
    CONNECTION_INACTIVITY_TIMEOUT, HttpClient, HttpClientOptions, HttpServer, HttpServerOptions,
};
#[cfg(feature = "http")]
pub use http::fields::{HTTP_REFUSALS, HttpRefusals};
#[cfg(feature = "http")]
pub use http::server::{
    BODY_BYTES_BUDGET, EXCHANGE_TIMEOUT, HttpTransportServer, HttpTransportServerOptions,
    INACTIVITY_TIMEOUT, MAXIMUM_BODY_BYTES, MAXIMUM_OUTBOX_BYTES, MAXIMUM_WAIT,
    MAXIMUM_WAITING_EXCHANGES, PATHNAME, TRANSPORT_HTTP,
};
pub use http_policy::{HttpPolicy, HttpPolicyOptions};
pub use identity::{DeclarationWay, Deprecation, IdentityRefusal, Procedure};
pub use joined::JoinedTransportServer;
pub use judgement::handshake::{WEBSOCKET_REFUSALS, WebSocketRefusals};
pub use jwt_verifier::{JwtAlgorithm, JwtKey};
pub use managers::notification::{
    NotificationKey, PACING_DEFAULTS, PacingLimits, PacingLimitsOptions,
};
pub use managers::service::{
    CloseConnection, Command, CommandOptions, CommandRequester, DebugEvent, DebugListener,
    DeprecatedListener, DroppedListener, Notification, NotificationCallback,
    NotificationDependencies, NotificationRegistration, NotificationResolverDependencies,
    NotificationResolverOf, Notifier, NotifyOptions, REQUEST_DEFAULTS, RegistrationOptions,
    Request, RequestDefaults, RequestDependencies, RequestOptions, RequestProps,
    RequestResolverDependencies, ResolverCall, ResolverCallback, ResolverOf, Response, ServiceCall,
    ServiceManager, ServiceManagerClient, ServiceManagerOptions, ServiceManagerServer,
    ServiceRouter, Traced, TracedError, TracedValue, Unsubscribe, Validate, ValidateOptions,
    resolver_of,
};
pub use managers::sessions::{Session, SessionEvent, SessionManagerOptions};
pub use memory::{
    MEMORY_ADDRESS, MemoryTransportClient, MemoryTransportClientConnectOptions,
    MemoryTransportClientOptions, MemoryTransportServer, MemoryTransportServerOptions,
    TRANSPORT_MEMORY,
};
pub use metrics::{
    METRICS_CONTENT_TYPE, METRICS_REGISTRY_DEFAULTS, MetricsExposition, MetricsRegistry,
    MetricsRegistryOptions, ProcedureSeries,
};
#[cfg(feature = "mqtt")]
pub use mqtt::adapter::{
    KEEP_ALIVE, MQTT_CONNECT_TIMEOUT, MqttBrokerAdapter, MqttBrokerAdapterOptions, TRANSPORT_MQTT,
};
#[cfg(feature = "mqtt")]
pub use mqtt::packets::MAXIMUM_PACKET_SIZE;
#[cfg(any(feature = "websocket", feature = "http"))]
pub use net::bounds::{HEADERS_TIMEOUT, MINIMUM_SEND_BYTES_PER_SECOND, SEND_GRACE_PERIOD};
#[cfg(feature = "websocket")]
pub use net::bounds::{MAXIMUM_MESSAGE_FRAMES, MESSAGE_BYTES_BUDGET};
#[cfg(any(feature = "websocket", feature = "mqtt"))]
pub use net::credential::{CredentialProvider, CredentialProviderError, CredentialSource};
pub use payloads::{CodecRefusal, JsonCodec, JsonOf, PayloadCodec, RawCodec, TextCodec};
pub use router::admissions::{
    BeforeRequest, require_credential, require_session, share_leg_b_session,
};
pub use router::client::{
    ClientActivityListener, ClientEnvelopeListener, ClientErrorListener, NotificationLike,
    RouterClient, RouterClientOptions, Settled, UnregisterNotificationOptions, WithdrawnListener,
};
pub use router::core::{
    AdmissionRefusal, AdmissionRequest, AdmitFn, Answerer, RequestResolverProps,
};
pub use router::relay::{
    Destination, DestinationOptions, DestinationRegistration, RelayLeg, RelayOptions, RelayRouter,
    RelayTarget,
};
pub use router::server::{
    ActivityListener, Call, EnvelopeListener, ErrorListener, RefusalListener, RouterServer,
    RouterServerOptions, SessionOf, SessionRequest, SessionTokenProvider,
};
pub use router::types::{
    AccessRefusal, AccessRefusalStage, BoxFuture, CallAddress, CallSession, ConnectionHandle,
    Gauges, INTAKE_DEFAULTS, IntakeLimits, IntakeLimitsOptions, LIMIT_DEFAULTS, NotifyRequest,
    Recipients, RequestCredential, ResolvedRequestOptions, RouterActivity, RouterAnswer,
    RouterError, RouterLimits, RouterLimitsOptions, RouterRequest, RouterResult, SessionIdentifier,
    Signal, SignalReason, Subscriber, SubscriberFilter, TransportMessage,
};
pub use server::{
    Health, HealthCheck, HealthStatus, LayerGauges, Server, ServerGauges, ServerOptions,
    SessionListener, SessionManager, WARNING_RATIO,
};
pub use service::{
    AdmissionHook, AdmissionRule, Descriptor, DescriptorInit, FailureCatalogue, ListedFailure,
    NotifyingDescriptor, ServiceClient, ServiceClientOptions, ServiceConnection,
    ServiceConnections, ServiceProcedure, ServiceServer, ServiceServerOptions, command_of,
    failures_of, notifying_of, request_of,
};
pub use session_token::{SessionToken, SessionTokenDrawError};
#[cfg(feature = "transcoding")]
pub use transcoding::events::ServerSentEvent;
#[cfg(feature = "transcoding")]
pub use transcoding::form::{
    BindingOptions, JsonFormError, MessageForm, MessageFormError, RequestPlace,
};
#[cfg(feature = "transcoding")]
pub use transcoding::problems::OwnFailure;
#[cfg(feature = "transcoding")]
pub use transcoding::routes::{
    HttpMethod, HttpPayload, HttpRoute, HttpRouteInit, HttpRouteTemplate, route_of,
};
pub use transport::{
    CONNECT_TIMEOUT, ClientListener, ClientTransport, Connect, ListenerId, RECONNECT_DEFAULTS,
    ReadyState, RouterClientTransport, Sent, ServerListener, ServerTransport,
    TransportClientDisconnectOptions, TransportClientReconnectDelay,
    TransportClientReconnectDelayResolver, TransportClientReconnectOptions, TransportServerAddress,
    TransportServerClient, TransportServerRefusal, TransportServerStartOptions, is_field_value,
};
pub use violations::{
    CLOSING_BYTES, Judged, ReadViolations, Violation, ViolationHolder, detail_bound_of,
    violations_detail_of, violations_of, words_of,
};
#[cfg(feature = "websocket")]
pub use websocket::client::{
    WebSocketTransportClient, WebSocketTransportClientConnectOptions,
    WebSocketTransportClientOptions,
};
#[cfg(feature = "websocket")]
pub use websocket::connection::{CLOSE_TIMEOUT, MAXIMUM_MESSAGE_BYTES};
#[cfg(feature = "websocket")]
pub use websocket::facade::{
    WebSocketClient, WebSocketClientOptions, WebSocketServer, WebSocketServerOptions,
};
#[cfg(feature = "websocket")]
pub use websocket::server::{
    TRANSPORT_WEBSOCKET, WebSocketTransportServer, WebSocketTransportServerOptions,
};

/// What the workspace's own members — the interop service, the bench, the conformance players and
/// the fuzz targets — reach that the API does not offer: outside SemVer, and no road for another
/// crate. The envelope's codec is here, internal on every side as a router's core is (decision
/// 0047), as the C# side's members reach theirs by `InternalsVisibleTo`.
#[doc(hidden)]
pub mod internal {
    pub use crate::credentials::JWT_LIMIT_BYTES;
    pub use crate::debug::{CallAsked, EnvelopeAsked, FilterKeeper};
    pub use crate::duration::{hold, hold_finite};
    pub use crate::envelope::{
        Envelope, MAXIMUM_DETAIL_BYTES, Prefix, ReadEnvelopeOptions, ReadHeader, header_bytes_of,
        read_envelope, read_failure, read_header, read_prefix, write_envelope, write_header,
    };
    pub use crate::identity::{are_one_name, is_procedure_name};
    pub use crate::judgement::{
        connect_target, handshake, head, hosts, items, proxies, security, url_host, url_path,
    };
    pub use crate::jwt_verifier::{
        JwtAgainst, JwtRefusal, JwtSessionIdentifier, JwtVerdict, ReadJwt, read_jwt, verify_jwt,
    };
    pub use crate::metrics::{
        CallEnding, NotificationSeries, ResolverSeries, RouterMetrics, router_metrics_of,
    };
    #[cfg(feature = "mqtt")]
    pub use crate::mqtt::packets::{
        LARGEST_PACKET_SIZE, LARGEST_REMAINING_LENGTH, MqttAcknowledgement, MqttConnack,
        MqttDisconnect, MqttPacket, MqttPublish, MqttPublishShapeOptions, MqttReading, MqttRefusal,
        largest_payload, publish_bytes, read_packet, width_of, write_publish,
    };
    #[cfg(feature = "mqtt")]
    pub use crate::mqtt::websocket::{MqttFrameEvent, MqttFrameReader, MqttFrameRefusal};
    pub use crate::router::types::{limits_of, session_key_of, whole_envelope_limits_of};
    #[cfg(feature = "transcoding")]
    pub use crate::transcoding::events::{
        EVENT_STREAM_MEDIA_TYPE, EventHeartbeat, EventSink, EventStream, HEARTBEAT_COMMENT, Taken,
        base64_of, bytes_of_base64, raw_data_of, text_data_of,
    };
    #[cfg(feature = "transcoding")]
    pub use crate::transcoding::problems::{
        Arose, CallFailure, DEFAULT_CHALLENGE, Encoding, PROBLEM_MEDIA_TYPE, PROTOCOL_TYPES,
        Problem, ProblemField, ProblemOptions, ProblemRoute, RoutedFieldPath, fragment_of,
        own_status_of, phrase_of, place_by, place_into, pointer_token_of, problem_of_failure,
        problem_of_own, problem_of_refusal, text_of,
    };
    #[cfg(feature = "transcoding")]
    pub use crate::transcoding::templates::{
        RawPath, Segment, Template, Variable, VariableRefusal, VariableValue, decode_of, is_tie,
        matches_template, parse_template, query_decode_of, raw_path_of, route_index_of,
        template_of, variables_of,
    };
}

#[cfg(any(test, feature = "testing"))]
#[doc(hidden)]
pub mod testing;
