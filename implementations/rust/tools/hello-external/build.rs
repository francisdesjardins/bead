//! The messages of the external half: buf builds the set of its `.proto` from this folder's
//! workspace, `buf.yaml`, then `bead_protobuf_build::config_of` writes their code into `OUT_DIR`,
//! its include file `_include.rs`, which the output's `messages` mounts. `BUF` names the buf to run.

use std::env;
use std::error::Error;
use std::path::PathBuf;
use std::process::Command;

fn main() -> Result<(), Box<dyn Error>> {
    println!("cargo::rerun-if-env-changed=BUF");

    for each in [".work/proto", "buf.yaml", ".beadc/include"] {
        println!("cargo::rerun-if-changed={each}");
    }

    let set = PathBuf::from(env::var("OUT_DIR")?).join("hello.binpb");
    let built = Command::new(env::var_os("BUF").unwrap_or_else(|| "buf".into()))
        .args(["build", ".", "--as-file-descriptor-set", "-o"])
        .arg(&set)
        .status()?;

    if !built.success() {
        return Err(format!("buf build failed, {built}").into());
    }

    bead_protobuf_build::config_of(&set, &["hello/v1/hello.proto"])?
        .include_file("_include.rs")
        .compile()
}
