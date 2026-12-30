//! `bead-bench`, the Rust side's in-memory bench (decision 0036): the envelope's codec, a request
//! written and read back; protobuf's JSON read and written by Bead's mapping beside Buffa's own
//! (decision 0052); and calls of the interop service's echo on one in-memory connection kept, and
//! exchanges, each a client and its connection drawn, called once and closed, at each size, its
//! latencies and its throughput, written as `bead-bench/1` for `tools/bench-compare.mjs`.
//!
//! `cargo run --release --locked --manifest-path benches/Cargo.toml -- [--runs 3] [--seconds 3]
//! [--json] [--transcoding] [--filter id-or-name]`, `--transcoding` measuring the JSON alone
//!
//! `-- --scale` measures instead how a message's cost holds as the connections a server holds grow,
//! and fails when it does not hold flat.

#![expect(
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "a bench writes its report, and its progress beside it"
)]
#![expect(
    clippy::disallowed_methods,
    clippy::disallowed_types,
    reason = "a native bench: its clients run on tokio's tasks, timed by std's instant"
)]

use std::collections::BTreeMap;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bead::internal::{Envelope, ReadEnvelopeOptions, read_envelope, write_envelope};
use bead::{
    AdmissionRule, Client, ClientOptions, DescriptorInit, MemoryTransportClient,
    MemoryTransportClientConnectOptions, MemoryTransportClientOptions, MemoryTransportServer,
    MemoryTransportServerOptions, Procedure, RequestDependencies, RequestHeader, RequestOptions,
    RouterSide, Server, ServerOptions, ServerTransport, ServiceClient, ServiceClientOptions,
    ServiceProcedure, TextCodec, request_of,
};
use bead_interop::transcoding::generated::messages::bead::transcoding::v1::Everything;
use bead_interop::{InteropProcedures, offer_interop};
use bead_protobuf::{JsonForm, ProtoSchema};
use buffa_descriptor::reflect::DynamicMessage;
use serde_json::{Value, json};

mod scale;

// the calls a throughput keeps under way at once
const CONCURRENCY: usize = 32;

// each payload's size, as the other sides' benches measure it
const SIZES: [usize; 3] = [0, 1_024, 65_536];

// the calls the other sides count a call's memory over, which this side does not measure
const MEMORY_CALLS: u64 = 2_000;

// the calls a measure warms up on
const WARM_UP: usize = 500;

// a codec's rounds of warm-up, and the rounds it times at once, as the other sides' benches take
// them
const CODEC_WARM_UP: u32 = 5_000;
const CODEC_BATCH: u32 = 1_000;

// the bytes of a failure's detail an envelope written keeps, as the other sides' benches write it
const DETAIL_BYTES: usize = 1_024;

/// How a run goes: its runs, the seconds of each measure, the report as JSON, the JSON mapping
/// alone, the measure it keeps to, or the scale alone.
struct Options {
    scale: bool,
    transcoding: bool,
    runs: u32,
    seconds: u64,
    json: bool,
    filter: Option<String>,
}

fn options_of(arguments: &[String]) -> Result<Options, String> {
    let mut options = Options {
        scale: false,
        transcoding: false,
        runs: 3,
        seconds: 3,
        json: false,
        filter: None,
    };
    let mut given = arguments.iter();

    while let Some(flag) = given.next() {
        match flag.as_str() {
            "--json" => options.json = true,
            "--scale" => options.scale = true,
            "--runs" | "--seconds" => {
                let value: u32 = given
                    .next()
                    .and_then(|value| value.parse().ok())
                    .filter(|value| *value > 0)
                    .ok_or_else(|| format!("{flag} takes a whole number above 0"))?;

                if flag == "--runs" {
                    options.runs = value;
                } else {
                    options.seconds = u64::from(value);
                }
            }
            "--filter" => {
                let value = given
                    .next()
                    .filter(|value| !value.starts_with("--"))
                    .ok_or("--filter takes one id or name")?;

                options.filter = Some(value.clone());
            }
            "--transcoding" => options.transcoding = true,
            other => return Err(format!("unknown flag {other}")),
        }
    }

    Ok(options)
}

/// One measure, by its identity, and its samples, one a run.
struct Measure {
    name: String,
    transport: &'static str,
    size_bytes: usize,
    unit: &'static str,
    samples: Vec<f64>,
}

// the transport of a measure named `name`: none for a codec's and the JSON mapping's, the
// in-memory one for a call's
fn transport_of(name: &str) -> &'static str {
    if name.starts_with("codec.")
        || name.starts_with("transcoding.")
        || name.starts_with("serviceClient.")
    {
        "none"
    } else {
        "memory"
    }
}

#[derive(Default)]
struct Measures {
    filter: Option<String>,
    rows: BTreeMap<String, Measure>,
}

impl Measures {
    fn id_of((name, size_bytes): (&str, usize)) -> String {
        format!("local.{}.{size_bytes}.{name}", transport_of(name))
    }

    fn is_selected(&self, (name, size_bytes): (&str, usize)) -> bool {
        self.filter
            .as_ref()
            .is_none_or(|filter| filter == name || *filter == Self::id_of((name, size_bytes)))
    }

    fn record(&mut self, (name, size_bytes): (&str, usize), (value, unit): (f64, &'static str)) {
        if !self.is_selected((name, size_bytes)) {
            return;
        }

        self.rows
            .entry(Self::id_of((name, size_bytes)))
            .or_insert_with(|| Measure {
                name: name.to_owned(),
                transport: transport_of(name),
                size_bytes,
                unit,
                samples: Vec::new(),
            })
            .samples
            .push(value);
    }
}

// the share of `sorted`, in hundredths, as the other sides' benches read a percentile
fn percentile(sorted: &[f64], hundredths: usize) -> f64 {
    let index = sorted
        .len()
        .saturating_mul(hundredths)
        .checked_div(100)
        .unwrap_or(0)
        .min(sorted.len().saturating_sub(1));

    sorted.get(index).copied().unwrap_or_default()
}

fn median(samples: &[f64]) -> f64 {
    let mut sorted = samples.to_vec();

    sorted.sort_by(f64::total_cmp);

    let middle = sorted.len().checked_div(2).unwrap_or(0);

    if sorted.len().is_multiple_of(2) {
        let low = sorted
            .get(middle.saturating_sub(1))
            .copied()
            .unwrap_or_default();
        let high = sorted.get(middle).copied().unwrap_or_default();

        low.midpoint(high)
    } else {
        sorted.get(middle).copied().unwrap_or_default()
    }
}

// a whole count as a double, past 2^32 held at it
fn double_of(count: usize) -> f64 {
    u32::try_from(count).map_or_else(|_past| f64::from(u32::MAX), f64::from)
}

/// The interop service on an in-memory server, and a client of it connected.
struct Stand {
    memory: MemoryTransportServer,
    server: Server,
    client: Client<MemoryTransportClient>,
    echo: Procedure,
}

async fn stand() -> Result<Stand, String> {
    let memory = MemoryTransportServer::new(&MemoryTransportServerOptions::default())
        .map_err(|error| error.to_string())?;
    let server = Server::new(Arc::new(memory.clone()), &ServerOptions::default())
        .map_err(|error| error.to_string())?;

    offer_interop(&server).map_err(|error| error.to_string())?;
    memory.start().await.map_err(|error| error.to_string())?;

    let client = connected(&memory).await?;
    let echo = InteropProcedures::get()
        .map_err(|error| error.to_string())?
        .echo
        .procedure()
        .clone();

    Ok(Stand {
        memory,
        server,
        client,
        echo,
    })
}

// a client of `memory`, connected, which owns its transport
async fn connected(
    memory: &MemoryTransportServer,
) -> Result<Client<MemoryTransportClient>, String> {
    let transport = MemoryTransportClient::new(&MemoryTransportClientOptions::default())
        .map_err(|error| error.to_string())?;
    let client = Client::new(Arc::new(transport), &ClientOptions::default())
        .map_err(|error| error.to_string())?;

    client
        .connect(&MemoryTransportClientConnectOptions::new(memory.clone()))
        .await
        .map_err(|error| error.to_string())?;

    Ok(client)
}

async fn echo_on(
    client: &Client<MemoryTransportClient>,
    (echo, body): (&Procedure, &str),
) -> Result<(), String> {
    client
        .services()
        .get_request(
            echo,
            RequestDependencies::new(bead::JsonCodec, bead::JsonCodec),
        )
        .map_err(|error| error.to_string())?
        .call(Value::from(body), &RequestOptions::default())
        .map_err(|error| error.to_string())?
        .await
        .map(drop)
        .map_err(|error| error.to_string())
}

// a call on the connection kept, or, as an exchange, a client and its connection drawn, called
// once and closed
async fn once(stand: &Stand, (body, is_exchange): (&str, bool)) -> Result<(), String> {
    if !is_exchange {
        return echo_on(&stand.client, (&stand.echo, body)).await;
    }

    let client = connected(&stand.memory).await?;
    let called = echo_on(&client, (&stand.echo, body)).await;
    // * its transport closed once its router's own dispose ran
    let disposed = client.dispose().await.map_err(|error| error.to_string());

    called.and(disposed)
}

// ns a round of `once` takes, timed in batches over `seconds` after its warm-up, as the other
// sides' benches time a codec
fn codec<F: FnMut() -> Result<(), String>>(once: F, seconds: u64) -> Result<f64, String> {
    timed_batches(once, (seconds, CODEC_BATCH))
}

fn timed_batches<F: FnMut() -> Result<(), String>>(
    mut once: F,
    (seconds, batch): (u64, u32),
) -> Result<f64, String> {
    for _ in 0..CODEC_WARM_UP {
        once()?;
    }

    let span = Duration::from_secs(seconds);
    let mut rounds = 0_u32;
    let started = Instant::now();

    while started.elapsed() < span {
        for _ in 0..batch {
            once()?;
        }

        rounds = rounds.saturating_add(batch);
    }

    Ok(started.elapsed().as_secs_f64() * 1_000_000_000.0 / f64::from(rounds.max(1)))
}

async fn large_contract(measures: &mut Measures, seconds: u64) -> Result<(), String> {
    let id = ("serviceClient.largeContract", 0);
    if !measures.is_selected(id) {
        return Ok(());
    }

    let procedures = (1..=200)
        .map(|procedure_id| {
            request_of(DescriptorInit {
                procedure: Procedure {
                    procedure_id,
                    procedure_name: format!("request{procedure_id}"),
                    service_id: 8,
                    service_revision: 1,
                    procedure_kind: None,
                    maximum_payload_bytes: None,
                    deprecation: None,
                },
                admission: AdmissionRule::None,
                failures: Vec::new(),
                request: TextCodec,
                result: TextCodec,
                validate: None,
            })
            .map(|descriptor| ServiceProcedure::from(&descriptor))
            .map_err(|error| error.to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let transport = MemoryTransportClient::new(&MemoryTransportClientOptions::default())
        .map_err(|error| error.to_string())?;
    let client = Client::new(Arc::new(transport), &ClientOptions::default())
        .map_err(|error| error.to_string())?;
    let options = ServiceClientOptions::default();
    let elapsed = timed_batches(
        || {
            let made = ServiceClient::new(procedures.clone(), &client, &options)
                .map_err(|error| error.to_string())?;
            drop(std::hint::black_box(made));
            Ok(())
        },
        (seconds, 100),
    );
    let disposed = client.dispose().await.map_err(|error| error.to_string());
    measures.record(id, (elapsed?, "ns"));
    disposed
}

// the envelope's codec: a request of `size_bytes` written and read back, as a server reads it
fn codecs((measures, size_bytes, seconds): (&mut Measures, usize, u64)) -> Result<(), String> {
    if !measures.is_selected(("codec.roundTrip", size_bytes)) {
        return Ok(());
    }

    let envelope = Envelope::Request {
        header: RequestHeader {
            call_id: 1,
            service_id: 1,
            procedure_id: 1,
            destination_id: Some(1),
            opens_subscription: false,
            paced: false,
            total: None,
            credential: None,
        },
        payload: vec![0; size_bytes].into(),
    };
    let options = ReadEnvelopeOptions::default();

    eprintln!("codec local/none/{size_bytes} codec.roundTrip");

    let nanoseconds = codec(
        || {
            let written =
                write_envelope(&envelope, DETAIL_BYTES).map_err(|error| error.to_string())?;
            let read = read_envelope(&written, RouterSide::Server, &options)
                .map_err(|failure| failure.to_string())?;

            std::hint::black_box(read);

            Ok(())
        },
        seconds,
    )?;

    measures.record(("codec.roundTrip", size_bytes), (nanoseconds, "ns"));

    Ok(())
}

// the rounds of each measure of the JSON mapping a batch times, as the other sides' benches take
// them
const TRANSCODING_BATCH: u32 = 100;

// ns a round of `once` takes, timed in batches of `TRANSCODING_BATCH` over `seconds` after a
// batch's warm-up
fn batched<F: FnMut() -> Result<(), String>>(mut once: F, seconds: u64) -> Result<f64, String> {
    for _ in 0..TRANSCODING_BATCH {
        once()?;
    }

    let span = Duration::from_secs(seconds);
    let mut rounds = 0_u32;
    let started = Instant::now();

    while started.elapsed() < span {
        for _ in 0..TRANSCODING_BATCH {
            once()?;
        }

        rounds = rounds.saturating_add(TRANSCODING_BATCH);
    }

    Ok(started.elapsed().as_secs_f64() * 1_000_000_000.0 / f64::from(rounds.max(1)))
}

// the payload of transcoding.json's writing of Everything, its message of every kind of field
fn everything() -> Result<Vec<u8>, String> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../spec/transcoding.json"
    );
    let file: Value = serde_json::from_str(
        &std::fs::read_to_string(path).map_err(|error| format!("{path}: {error}"))?,
    )
    .map_err(|error| format!("{path}: {error}"))?;

    let payload = file
        .get("writings")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|entry| {
            entry.get("message").and_then(Value::as_str) == Some("bead.transcoding.v1.Everything")
                && entry.get("body").is_some()
        })
        .and_then(|entry| entry.get("payload").and_then(Value::as_str))
        .ok_or("transcoding.json holds no writing of Everything")?;

    octets_of(payload).map_err(|error| format!("transcoding.json's writing of Everything: {error}"))
}

// the octets a conformance file's `bytes` spells: its digit pairs, whitespace and bars set aside,
// as `bead::testing::hexadecimal::bytes_of` reads them. Written here, so the workspace's plain
// build leaves out `bead`'s `testing` feature
fn octets_of(payload: &str) -> Result<Vec<u8>, String> {
    let digits: Vec<u8> = payload
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace() && *byte != b'|')
        .collect();

    if let Some(byte) = digits.iter().find(|byte| !byte.is_ascii_hexdigit()) {
        return Err(format!(
            "it holds {:?}, which is no hexadecimal digit",
            char::from(*byte)
        ));
    }

    if !digits.len().is_multiple_of(2) {
        return Err(format!("it holds an odd count of digits, {}", digits.len()));
    }

    digits
        .chunks(2)
        .map(|pair| {
            core::str::from_utf8(pair)
                .map_err(|error| error.to_string())
                .and_then(|pair| u8::from_str_radix(pair, 16).map_err(|error| error.to_string()))
        })
        .collect()
}

// a measure's round, which fails with its words
type Round<'a> = Box<dyn FnMut() -> Result<(), String> + 'a>;

// Bead's mapping of protobuf's JSON against Buffa's own, `DynamicMessage::from_json` and `to_json`,
// on transcoding.json's message of every kind of field, as a gateway reads a request and writes a
// result: a body read to its message's bytes, and bytes written to a body (decision 0052)
fn transcoding((measures, seconds): (&mut Measures, u64)) -> Result<(), String> {
    let payload = everything()?;
    let schema = ProtoSchema::of::<Everything>();
    let (pool, index) = (Arc::clone(schema.pool()), schema.message());
    let form = JsonForm::new(Arc::clone(&pool)).form_of(schema);
    let body = form
        .write(&payload, None)
        .map_err(|error| format!("{error:?}"))?;
    let size_bytes = body.len();
    let rounds: [(&str, Round<'_>); 4] = [
        (
            "transcoding.read.bead",
            Box::new(|| {
                let read = form
                    .read(body.as_bytes())
                    .map_err(|error| format!("{error:?}"))?;

                std::hint::black_box(read);

                Ok(())
            }),
        ),
        (
            "transcoding.read.stock",
            Box::new(|| {
                let read = DynamicMessage::from_json(Arc::clone(&pool), index, &body)
                    .map_err(|error| error.to_string())?;

                std::hint::black_box(read.encode_to_vec());

                Ok(())
            }),
        ),
        (
            "transcoding.write.bead",
            Box::new(|| {
                let written = form
                    .write(&payload, None)
                    .map_err(|error| format!("{error:?}"))?;

                std::hint::black_box(written.into_bytes());

                Ok(())
            }),
        ),
        (
            "transcoding.write.stock",
            Box::new(|| {
                let read = DynamicMessage::decode(Arc::clone(&pool), index, &payload)
                    .map_err(|error| error.to_string())?;
                let written = read.to_json().map_err(|error| error.to_string())?;

                std::hint::black_box(written.into_bytes());

                Ok(())
            }),
        ),
    ];

    for (name, once) in rounds {
        if !measures.is_selected((name, size_bytes)) {
            continue;
        }

        eprintln!("codec local/none/{size_bytes} {name}");

        let nanoseconds = batched(once, seconds)?;

        measures.record((name, size_bytes), (nanoseconds, "ns"));
    }

    Ok(())
}

// one measure's latencies and its throughput, into `measures`
async fn measure(
    (stand, measures): (&Arc<Stand>, &mut Measures),
    (size_bytes, is_exchange, seconds): (usize, bool, u64),
) -> Result<(), String> {
    let measure = if is_exchange { "exchange" } else { "call" };
    let names = ["p50", "p95", "p99", "throughput"].map(|suffix| format!("{measure}.{suffix}"));

    if !names
        .iter()
        .any(|name| measures.is_selected((name, size_bytes)))
    {
        return Ok(());
    }

    let body = "x".repeat(size_bytes);
    let span = Duration::from_secs(seconds);

    for _ in 0..WARM_UP {
        once(stand, (&body, is_exchange)).await?;
    }

    eprintln!("calls local/memory/{size_bytes} {measure}");

    let mut durations = Vec::new();
    let started = Instant::now();

    while started.elapsed() < span {
        let before = Instant::now();

        once(stand, (&body, is_exchange)).await?;
        durations.push(before.elapsed().as_secs_f64() * 1_000_000.0);
    }

    durations.sort_by(f64::total_cmp);

    for (name, hundredths) in [("p50", 50), ("p95", 95), ("p99", 99)] {
        measures.record(
            (&format!("{measure}.{name}"), size_bytes),
            (percentile(&durations, hundredths), "us"),
        );
    }

    let mut done = 0_usize;
    let started = Instant::now();

    while started.elapsed() < span {
        let mut running = tokio::task::JoinSet::new();

        for _ in 0..CONCURRENCY {
            let (stand, body) = (Arc::clone(stand), body.clone());

            running.spawn(async move { once(&stand, (&body, is_exchange)).await });
        }

        while let Some(finished) = running.join_next().await {
            finished.map_err(|error| error.to_string())??;
        }

        done = done.saturating_add(CONCURRENCY);
    }

    let unit = if is_exchange {
        "exchanges/s"
    } else {
        "calls/s"
    };

    measures.record(
        (&format!("{measure}.throughput"), size_bytes),
        (double_of(done) / started.elapsed().as_secs_f64(), unit),
    );

    Ok(())
}

fn text_of(command: &str, arguments: &[&str]) -> Option<String> {
    let output = Command::new(command).args(arguments).output().ok()?;

    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .filter(|text| !text.is_empty())
}

fn cpu_model() -> String {
    std::fs::read_to_string("/proc/cpuinfo")
        .ok()
        .and_then(|info| {
            info.lines()
                .find(|line| line.starts_with("model name"))
                .and_then(|line| line.split_once(':'))
                .map(|(_, model)| model.trim().to_owned())
        })
        .or_else(|| std::env::var("PROCESSOR_IDENTIFIER").ok())
        .unwrap_or_else(|| "unknown".to_owned())
}

fn os_release() -> String {
    std::fs::read_to_string("/proc/sys/kernel/osrelease")
        .ok()
        .map(|release| release.trim().to_owned())
        .or_else(|| text_of("cmd", &["/c", "ver"]))
        .unwrap_or_else(|| "unknown".to_owned())
}

fn report_of((options, measures): (&Options, &Measures)) -> Result<Value, String> {
    let commit = text_of(
        "git",
        &["-C", env!("CARGO_MANIFEST_DIR"), "rev-parse", "HEAD"],
    )
    .ok_or("the bench names its commit: git rev-parse HEAD gave none")?;
    let rows: Vec<Value> = measures
        .rows
        .iter()
        .map(|(id, row)| {
            let mut sorted = row.samples.clone();

            sorted.sort_by(f64::total_cmp);

            json!({
                "id": id,
                "name": row.name,
                "scenario": "local",
                "transport": row.transport,
                "sizeBytes": row.size_bytes,
                "unit": row.unit,
                "direction": if row.unit.ends_with("/s") { "higher" } else { "lower" },
                "samples": row.samples,
                "median": median(&row.samples),
                "min": sorted.first(),
                "max": sorted.last(),
            })
        })
        .collect();

    Ok(json!({
        "schema": "bead-bench/1",
        "side": "rust",
        "environment": {
            "cpu": {
                "model": cpu_model(),
                "count": std::thread::available_parallelism().map_or(1, usize::from),
            },
            "os": {
                "platform": std::env::consts::OS,
                "release": os_release(),
                "architecture": std::env::consts::ARCH,
            },
            "runtimes": { "rustc": env!("CARGO_PKG_RUST_VERSION") },
            "commit": commit,
        },
        "method": {
            "runs": options.runs,
            "filter": options.filter,
            "seconds": options.seconds,
            "concurrency": CONCURRENCY,
            "notificationIntervalMs": 1,
            "notificationWindow": CONCURRENCY,
            "memoryCalls": MEMORY_CALLS,
            "memory": {
                "method": "none",
                "scope": "none",
                "limitations": "Not measured: counting a call's allocations takes a global allocator of the bench's own, which unsafe code alone writes, and the Rust side forbids it.",
            },
            "transfer": "not measured: the Rust side's in-memory bench alone (decision 0036)",
            "interop": "none: the Rust side's in-memory bench alone (decision 0036)",
            "memoryTransport": "local only: calls on one in-memory connection kept, and exchanges, each a client and its connection drawn, called once and closed",
        },
        "measures": rows,
    }))
}

#[tokio::main]
async fn main() -> Result<(), String> {
    // the bench's options, never trusted as a path
    // nosemgrep: rust.lang.security.args.args
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let options = options_of(&arguments)?;

    if options.scale {
        return scale::scale().await;
    }

    let stand = Arc::new(stand().await?);
    let mut measures = Measures {
        filter: options.filter.clone(),
        ..Measures::default()
    };

    for run in 1..=options.runs {
        eprintln!("run {run}/{}", options.runs);

        transcoding((&mut measures, options.seconds))?;

        if options.transcoding {
            continue;
        }

        large_contract(&mut measures, options.seconds).await?;
        for size_bytes in SIZES {
            codecs((&mut measures, size_bytes, options.seconds))?;

            for is_exchange in [false, true] {
                measure(
                    (&stand, &mut measures),
                    (size_bytes, is_exchange, options.seconds),
                )
                .await?;
            }
        }
    }

    if measures.rows.is_empty() {
        return Err(format!(
            "filter matches no measurement: {}",
            options.filter.unwrap_or_default()
        ));
    }

    let report = report_of((&options, &measures))?;

    if options.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&report).map_err(|error| error.to_string())?
        );
    } else {
        for row in report
            .get("measures")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            println!(
                "| {} | {} | {} |",
                row.get("id").and_then(Value::as_str).unwrap_or_default(),
                row.get("unit").and_then(Value::as_str).unwrap_or_default(),
                row.get("median")
                    .and_then(Value::as_f64)
                    .unwrap_or_default()
            );
        }
    }

    stand
        .client
        .dispose()
        .await
        .map_err(|error| error.to_string())?;
    stand
        .server
        .dispose()
        .await
        .map_err(|error| error.to_string())?;
    stand
        .memory
        .stop()
        .await
        .map_err(|error| error.to_string())?;

    Ok(())
}
