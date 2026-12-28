//! What a program's parts report, given to one function: the twin of the TypeScript side's
//! `reports.test.ts`.

use std::io;
use std::sync::{Arc, Mutex, PoisonError};

use super::{PartReport, ReportListener, attach_reporter, reporter_of};
use crate::memory::{
    MemoryTransportClient, MemoryTransportClientConnectOptions, MemoryTransportClientOptions,
    MemoryTransportServer, MemoryTransportServerOptions,
};
use crate::router::types::{ConnectionHandle, RouterError};
use crate::server::{Server, ServerOptions};
use crate::transport::{ClientListener, ClientTransport as _, ServerListener, ServerTransport};

// a listener that panics over two lines as a connection opens
struct Throwing;

impl ServerListener for Throwing {
    fn on_connection(&self, _connection_handle: &ConnectionHandle) {
        std::panic::panic_any("one line\nand another");
    }
}

// a report, as a test keeps it past the call that tells it: its line, its part, whether it holds an
// error, and its connection
#[derive(Debug, PartialEq, Eq)]
struct Told {
    line: String,
    part: String,
    has_error: bool,
    connection_handle: Option<ConnectionHandle>,
}

impl From<&PartReport<'_>> for Told {
    fn from(report: &PartReport<'_>) -> Self {
        assert!(report.refusal.is_none(), "no refusal");

        Self {
            line: report.line.to_owned(),
            part: report.part.to_owned(),
            has_error: report.error.is_some(),
            connection_handle: report.connection_handle.cloned(),
        }
    }
}

#[tokio::test]
async fn gives_one_function_a_servers_reports_under_their_connection_and_a_parts_under_its_name() {
    let told = Arc::new(Mutex::new(Vec::new()));
    let report: ReportListener = {
        let told = Arc::clone(&told);

        Arc::new(move |report: &PartReport<'_>| {
            told.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(Told::from(report));
        })
    };
    let transport =
        MemoryTransportServer::new(&MemoryTransportServerOptions::default()).expect("a transport");
    let server =
        Server::new(Arc::new(transport.clone()), &ServerOptions::default()).expect("a server");
    let client =
        MemoryTransportClient::new(&MemoryTransportClientOptions::default()).expect("a client");

    attach_reporter(&server, &report);
    transport.listen(Arc::new(Throwing));
    transport.start().await.expect("started");
    client
        .connect(&MemoryTransportClientConnectOptions::new(transport.clone()))
        .await
        .expect("connected");

    let connection_handle = transport
        .clients()
        .first()
        .map(|client| Arc::clone(&client.connection_handle))
        .expect("its connection");
    let error = RouterError::Other(Arc::new(io::Error::other("one line\nand another")));

    reporter_of("gateway", &report).listener()(&error);
    // * a name made as the program runs
    reporter_of(&["cl", "ient"].concat(), &report).on_error(&error);

    assert_eq!(
        *told.lock().unwrap_or_else(PoisonError::into_inner),
        [
            Told {
                line: format!("{connection_handle}: a listener panicked: one line\\nand another"),
                part: "server".to_owned(),
                has_error: true,
                connection_handle: Some(connection_handle),
            },
            Told {
                line: "gateway: one line\\nand another".to_owned(),
                part: "gateway".to_owned(),
                has_error: true,
                connection_handle: None,
            },
            Told {
                line: "client: one line\\nand another".to_owned(),
                part: "client".to_owned(),
                has_error: true,
                connection_handle: None,
            },
        ]
    );
    server.dispose().await.expect("disposed");
}
