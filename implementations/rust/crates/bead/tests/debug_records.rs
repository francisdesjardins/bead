//! `spec/debug-records.json` played against the Rust side's writer: the JSON a debugging point
//! gives of each event, byte for byte (`spec/debugging.md` 14). The other sides play the same file.

use std::process::ExitCode;

use bead::json;
use bead::testing::debug_records::{EventFixture, record_of};
use bead::testing::files;
use libtest_mimic::{Arguments, Failed, Trial};
use serde::Deserialize;

/// An event a source tells, and the record written of it.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    name: String,
    #[serde(rename = "clauses")]
    _clauses: Vec<String>,
    event: EventFixture,
    record: String,
}

/// The file whole.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct DebugRecords {
    #[serde(rename = "$schema")]
    _schema: String,
    #[serde(rename = "$comment")]
    _comment: Vec<String>,
    #[serde(rename = "debuggingVersion")]
    _debugging_version: String,
    records: Vec<Entry>,
}

fn play(entry: &Entry) -> Result<(), Failed> {
    let written = json::write(&record_of(&entry.event)?)?;
    let written = String::from_utf8(written)?;

    if written == entry.record {
        Ok(())
    } else {
        Err(format!("wrote {written}, not {}", entry.record).into())
    }
}

fn trials() -> Result<Vec<Trial>, String> {
    let file: DebugRecords = files::read("debug-records.json")?;

    Ok(file
        .records
        .into_iter()
        .map(|entry| Trial::test(entry.name.clone(), move || play(&entry)).with_kind("records"))
        .collect())
}

fn main() -> ExitCode {
    let arguments = Arguments::from_args();
    let trials = trials().unwrap_or_else(|error| {
        vec![Trial::test("reads debug-records.json", move || {
            Err(error.into())
        })]
    });

    libtest_mimic::run(&arguments, trials).exit_code()
}
