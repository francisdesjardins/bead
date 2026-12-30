//! `spec/metrics.json` played against the Rust side's registry: each exposition, a registry played
//! on its own, written byte for byte; and each exit, a conversation of the interop service's server,
//! counted step by step (`spec/debugging.md` 7 to 12).

#[expect(
    dead_code,
    reason = "the exits play through the scripted transport alone"
)]
#[path = "players/conversation.rs"]
mod conversation;

use std::collections::{BTreeMap, HashMap};
use std::process::ExitCode;
use std::sync::Arc;

use bead::internal::{CallEnding, NotificationSeries, RouterMetrics, router_metrics_of};
use bead::testing::{files, instants};
use bead::{
    MetricFamily, MetricFamilyOptions, MetricReading, MetricSample, MetricsRegistry,
    MetricsRegistryOptions, Procedure, ProcedureSeries, ProtocolCode, RouterSide,
};
use libtest_mimic::{Arguments, Failed, Trial};
use serde::Deserialize;
use serde_json::Value;

/// A declaration made to a registry.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Declaration {
    router: usize,
    #[serde(rename = "as")]
    declared_as: String,
    service_id: u16,
    procedure_id: u16,
    procedure_name: String,
    service_revision: Option<u32>,
    notifies: Option<bool>,
    refused: Option<String>,
}

/// A count made on a router.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Count {
    router: usize,
    call: Option<String>,
    notification: Option<String>,
    dropped: Option<String>,
    service_id: Option<u16>,
    procedure_id: Option<u16>,
    outcome: Option<String>,
    code: Option<String>,
    microseconds: Option<u64>,
}

/// A family the application declares, taken or refused (`spec/debugging.md` 7.8).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Family {
    #[serde(rename = "as")]
    declared_as: String,
    name: String,
    help: String,
    label_names: Option<Vec<String>>,
    refused: Option<String>,
}

/// A sample the application hands: a value JSON has no number for by its name.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sample {
    value: Value,
    labels: Option<BTreeMap<String, String>>,
}

/// What the application hands to the exposition of one family.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Reading {
    family: String,
    samples: Vec<Sample>,
}

/// A registry played on its own.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
#[expect(
    clippy::struct_field_names,
    reason = "the file's own names, one a member each"
)]
struct Exposition {
    name: String,
    #[serde(rename = "clauses")]
    _clauses: Vec<String>,
    maximum_procedures: Option<usize>,
    routers: Vec<String>,
    declarations: Vec<Declaration>,
    counts: Vec<Count>,
    families: Option<Vec<Family>>,
    readings: Option<Vec<Reading>>,
    exposition: Vec<String>,
}

/// The file whole.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Metrics {
    #[serde(rename = "$schema")]
    _schema: String,
    #[serde(rename = "$comment")]
    _comment: Vec<String>,
    #[serde(rename = "debuggingVersion")]
    _debugging_version: String,
    media_type: String,
    wall_clock: String,
    maximum_procedures: Vec<Value>,
    expositions: Vec<Exposition>,
    exits: Vec<Value>,
}

// the series each declaration gave, by its router and its address
#[derive(Default)]
struct Declared {
    answered: HashMap<(usize, u16, u16), ProcedureSeries>,
    made: HashMap<(usize, u16, u16), ProcedureSeries>,
    notifications: HashMap<(usize, u16, u16), NotificationSeries>,
}

fn ending_of(outcome: &str, code: Option<&str>) -> Result<CallEnding, Failed> {
    Ok(match (outcome, code) {
        ("result", _) => CallEnding::Result,
        ("timeout", _) => CallEnding::Timeout,
        ("cancelled", _) => CallEnding::Cancelled,
        ("closed", _) => CallEnding::Closed,
        ("error", _) => CallEnding::Error,
        ("failure", Some("application")) => CallEnding::Application,
        ("failure", Some("_OTHER")) => CallEnding::Other,
        ("failure", Some(name)) => CallEnding::Failure(
            ProtocolCode::named()
                .into_iter()
                .find(|code| code.name() == Some(name))
                .ok_or_else(|| format!("{name} is no code"))?,
        ),
        _ => return Err(format!("{outcome} is no ending").into()),
    })
}

// a dropped subscription's failure, by its code's name, as its client's router receives it
fn failure_of(code: Option<&str>) -> Result<Option<bead::Failure>, Failed> {
    let record = |(code, scope): (u16, bead::FailureScope)| {
        core::num::NonZeroU16::new(code).map(|code| {
            bead::Failure::received(
                &bead::FailureRecord {
                    code,
                    scope,
                    detail: String::new(),
                    relays: 0,
                },
                RouterSide::Client,
            )
        })
    };

    Ok(match code {
        None => None,
        Some("application") => record((1, bead::FailureScope::Application)),
        Some("_OTHER") => record((999, bead::FailureScope::Protocol)),
        Some(name) => record((
            ProtocolCode::named()
                .into_iter()
                .find(|code| code.name() == Some(name))
                .ok_or_else(|| format!("{name} is no code"))?
                .get()
                .get(),
            bead::FailureScope::Protocol,
        )),
    })
}

fn declare(
    declaration: &Declaration,
    (routers, declared): (&[RouterMetrics], &mut Declared),
) -> Result<(), Failed> {
    let router = routers
        .get(declaration.router)
        .ok_or("a router the entry gives")?;
    let procedure = Procedure {
        service_id: declaration.service_id,
        procedure_id: declaration.procedure_id,
        service_revision: declaration.service_revision.unwrap_or(1),
        procedure_name: declaration.procedure_name.clone(),
        procedure_kind: None,
        maximum_payload_bytes: None,
        deprecation: None,
    };
    let key = (
        declaration.router,
        declaration.service_id,
        declaration.procedure_id,
    );
    let outcome = match declaration.declared_as.as_str() {
        "resolver" => router
            .declare_resolver(&procedure, declaration.notifies.unwrap_or(false))
            .map(|series| {
                declared.answered.insert(key, series.calls);

                if let Some(notifying) = series.notifying {
                    declared.notifications.insert(key, notifying);
                }
            }),
        "requester" => router.declare_requester(&procedure).map(|series| {
            declared.made.insert(key, series);
        }),
        "notification" => router.declare_notification(&procedure).map(|series| {
            declared.notifications.insert(key, series);
        }),
        other => return Err(format!("{other} is no way to declare").into()),
    };

    match (&declaration.refused, outcome) {
        (None, Ok(())) | (Some(_), Err(_)) => Ok(()),
        (Some(reason), Ok(())) => Err(format!("declared, where it is refused: {reason}").into()),
        (None, Err(error)) => Err(format!("refused: {error}").into()),
    }
}

fn count(entry: &Count, (routers, declared): (&[RouterMetrics], &Declared)) -> Result<(), Failed> {
    let router = routers
        .get(entry.router)
        .ok_or("a router the entry gives")?;
    let key = entry
        .service_id
        .zip(entry.procedure_id)
        .map(|(service, procedure)| (entry.router, service, procedure));

    if let Some(call) = &entry.call {
        let series = match (call.as_str(), key) {
            ("answered", Some(key)) => declared.answered.get(&key).ok_or("a resolver declared")?,
            ("made", Some(key)) => declared.made.get(&key).ok_or("a requester declared")?,
            ("answered", None) => router.other_server(),
            ("made", None) => router.other_client(),
            _ => return Err(format!("{call} is no call").into()),
        };

        series.start();

        if let Some(outcome) = &entry.outcome {
            series.end(
                ending_of(outcome, entry.code.as_deref())?,
                entry.microseconds.unwrap_or(0),
            );
        }

        return Ok(());
    }

    let series = declared
        .notifications
        .get(&key.ok_or("a notification's count names its procedure")?)
        .ok_or("a notification declared")?;

    match (entry.notification.as_deref(), entry.dropped.as_deref()) {
        (Some("sent"), _) => series.sent(),
        (Some("failed"), _) => series.failed(),
        (Some("heard"), _) => series.heard(),
        (_, Some(_)) => series.dropped(failure_of(entry.code.as_deref())?.as_ref()),
        _ => return Err("a count is of a call, a notification or a subscription dropped".into()),
    }

    Ok(())
}

// the families the file declares, each refused as it says or held, by its name
fn families_of(
    registry: &MetricsRegistry,
    families: &[Family],
) -> Result<HashMap<String, MetricFamily>, Failed> {
    let mut held = HashMap::new();

    for family in families {
        let mut options = MetricFamilyOptions::new(family.help.as_str());

        options.label_names.clone_from(&family.label_names);

        let outcome = match family.declared_as.as_str() {
            "gauge" => registry.declare_gauge(&family.name, &options),
            "counter" => registry.declare_counter(&family.name, &options),
            other => return Err(format!("{other} is no family's type").into()),
        };

        match (&family.refused, outcome) {
            (None, Ok(declared)) if declared.name() == family.name => {
                held.insert(family.name.clone(), declared);
            }
            (Some(reason), Err(error)) if error.message().ends_with(&format!(": {reason}")) => {}
            (refused, outcome) => {
                return Err(format!(
                    "{:?}: {outcome:?}, where the file says {refused:?}",
                    family.name
                )
                .into());
            }
        }
    }

    Ok(held)
}

fn sample_of(sample: &Sample) -> Result<MetricSample, Failed> {
    let value = match sample.value.as_str() {
        Some("NaN") => f64::NAN,
        Some("+Inf") => f64::INFINITY,
        Some("-Inf") => f64::NEG_INFINITY,
        _ => sample.value.as_f64().ok_or("a value is a double")?,
    };

    Ok(sample
        .labels
        .iter()
        .flatten()
        .fold(MetricSample::new(value), |held, (name, value)| {
            held.label(name, value)
        }))
}

// the exposition the entry asks for: one it hands nothing, asked with no reading
fn text_of(registry: &MetricsRegistry, entry: &Exposition) -> Result<String, Failed> {
    let families = families_of(registry, entry.families.as_deref().unwrap_or_default())?;
    let Some(readings) = &entry.readings else {
        return Ok(registry.exposition().text);
    };
    let readings = readings
        .iter()
        .map(|reading| {
            let family = families.get(&reading.family).ok_or("a family declared")?;
            let samples = reading
                .samples
                .iter()
                .map(sample_of)
                .collect::<Result<Vec<_>, _>>()?;

            Ok(MetricReading::new(family, samples))
        })
        .collect::<Result<Vec<_>, Failed>>()?;

    Ok(registry.exposition_with(&readings)?.text)
}

fn play(entry: &Exposition) -> Result<(), Failed> {
    let mut options = MetricsRegistryOptions::default();

    options.maximum_procedures = entry.maximum_procedures;

    let registry = MetricsRegistry::new(&options)?;
    let routers = entry
        .routers
        .iter()
        .map(|_| router_metrics_of(&registry))
        .collect::<Vec<_>>();
    let mut declared = Declared::default();

    for declaration in &entry.declarations {
        declare(declaration, (&routers, &mut declared))?;
    }

    for counted in &entry.counts {
        count(counted, (&routers, &declared))?;
    }

    let written = text_of(&registry, entry)?;
    let expected: String = entry
        .exposition
        .iter()
        .fold(String::new(), |mut text, line| {
            text.push_str(line);
            text.push('\n');
            text
        });

    if written == expected {
        Ok(())
    } else {
        Err(format!("wrote:\n{written}").into())
    }
}

// an exit, played as a conversation of a server given a registry of its own, each counted step
// reading its exposition
fn exited(exit: &Value, wall_clock: std::time::SystemTime) -> Result<(), Failed> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    let registry = MetricsRegistry::new(&MetricsRegistryOptions::default())?;

    runtime
        .block_on(conversation::play(
            exit,
            &conversation::PlayOptions {
                in_memory: false,
                over_broker: false,
                metrics_registry: Some(registry),
                wall_clock,
            },
        ))
        .map_err(Failed::from)
}

fn trials() -> Result<Vec<Trial>, String> {
    let file: Metrics = files::read("metrics.json")?;
    let mut trials = Vec::new();

    if file.media_type != bead::METRICS_CONTENT_TYPE {
        return Err(format!(
            "{} is not the registry's media type",
            file.media_type
        ));
    }

    for entry in file.maximum_procedures {
        if entry
            .get("differs")
            .and_then(Value::as_array)
            .is_some_and(|rows| rows.iter().any(|row| row["language"] == "Rust"))
        {
            continue;
        }
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        trials.push(Trial::test(name, move || {
            let maximum = entry.get("value").and_then(Value::as_u64).and_then(|value| usize::try_from(value).ok()).ok_or("playable count")?;
            let mut options = MetricsRegistryOptions::default();
            options.maximum_procedures = Some(maximum);
            let result = MetricsRegistry::new(&options);
            if entry.get("outcome").and_then(Value::as_str) == Some("taken") { result?; } else {
                let reason = result.err().ok_or("count refused")?.to_string();
                if reason != format!("maximumProcedures is a whole number from 1 to 2147483647, not {maximum}") { return Err(reason.into()); }
            }
            Ok(())
        }).with_kind("maximumProcedures"));
    }
    for entry in file.expositions {
        let name = entry.name.clone();

        trials.push(Trial::test(name, move || play(&entry)).with_kind("expositions"));
    }

    let wall_clock = instants::instant_of(&file.wall_clock)
        .ok_or("metrics.json starts its cases at an instant")?;

    for exit in file.exits {
        let name = exit
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let exit = Arc::new(exit);

        trials.push(Trial::test(name, move || exited(&exit, wall_clock)).with_kind("exits"));
    }

    Ok(trials)
}

fn main() -> ExitCode {
    let arguments = Arguments::from_args();
    let trials = trials()
        .unwrap_or_else(|error| vec![Trial::test("reads metrics.json", move || Err(error.into()))]);

    libtest_mimic::run(&arguments, trials).exit_code()
}
