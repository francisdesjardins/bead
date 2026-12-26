//! `spec/validations.json` played against the Rust side's detail's writer and reader: each detail
//! written of what a validator gave, and each read back (spec 18.6, 18.7). Its verdicts, judged by
//! the validators beadc generates, `bead-protobuf/tests/validations.rs` plays.

use std::process::ExitCode;

use bead::testing::validations;
use bead::{
    Failure, Judged, ProtocolCode, RouterSide, Violation, violations_detail_of, violations_of,
};
use libtest_mimic::{Arguments, Failed, Trial};
use serde::Deserialize;
use serde_json::{Map, Value};

/// A violation as the file writes it.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Written {
    bounds: Option<Map<String, Value>>,
    field_path: Option<String>,
    for_key: Option<bool>,
    message: Option<String>,
    rule_id: String,
}

/// What a validator gave, and the bound its detail is written under.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Write {
    violations: Vec<Written>,
    more: Option<u64>,
    stopped: Option<bool>,
    maximum_bytes: usize,
}

/// What a reader reads of a detail.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Read {
    violations: Vec<Written>,
    more: Option<u64>,
    stopped: Option<bool>,
}

/// A detail written, or one read.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[expect(
    clippy::struct_field_names,
    reason = "the file's own names, one a member each"
)]
struct Detail {
    name: String,
    #[serde(rename = "clauses")]
    _clauses: Vec<String>,
    detail: String,
    write: Option<Write>,
    read: Option<Read>,
    line: Option<String>,
}

fn violation_of(written: &Written) -> Violation {
    Violation {
        bounds: written.bounds.clone(),
        field_path: written.field_path.clone(),
        for_key: written.for_key.unwrap_or(false),
        message: written.message.clone(),
        rule_id: written.rule_id.clone(),
        value: None,
    }
}

fn play(entry: &Detail) -> Result<(), Failed> {
    if let Some(write) = &entry.write {
        let mut judged = Judged::default();

        judged.violations = write.violations.iter().map(violation_of).collect();
        judged.more = write.more.unwrap_or(0);
        judged.stopped = write.stopped.unwrap_or(false);
        let detail = violations_detail_of(&judged, write.maximum_bytes);

        if detail != entry.detail {
            return Err(format!("wrote {detail:?}").into());
        }
    }

    if let Some(read) = &entry.read {
        let failure = Failure::protocol(ProtocolCode::PAYLOAD_INVALID, RouterSide::Client)
            .saying(entry.detail.as_str());
        let got = violations_of(&failure);
        let violations: Vec<Violation> = read.violations.iter().map(violation_of).collect();

        if got.violations != violations
            || got.more != read.more
            || got.stopped != read.stopped.unwrap_or(false)
        {
            return Err(format!("read {got:?}").into());
        }

        let line = entry.line.as_deref().unwrap_or_default();
        let message = failure.to_string();
        let shown = message
            .split_once("PAYLOAD_INVALID")
            .map_or("", |(_, shown)| shown);

        if shown.strip_prefix(": ").unwrap_or(shown) != line {
            return Err(format!("the message shows {shown:?}").into());
        }
    }

    Ok(())
}

fn trials() -> Result<Vec<Trial>, String> {
    let details: Vec<Detail> = validations::of("details")?;

    Ok(details
        .into_iter()
        .map(|entry| {
            let name = entry.name.clone();

            Trial::test(name, move || play(&entry)).with_kind("details")
        })
        .collect())
}

fn main() -> ExitCode {
    let arguments = Arguments::from_args();
    let trials = trials()
        .unwrap_or_else(|error| vec![Trial::test("reads its details", move || Err(error.into()))]);

    libtest_mimic::run(&arguments, trials).exit_code()
}
