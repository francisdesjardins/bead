use core::sync::atomic::Ordering;
use core::time::Duration;
use std::fs;
use std::path::PathBuf;
use std::sync::{Barrier, OnceLock};
use std::time::SystemTime;

use super::{Library, NEXT, libraries_of};

struct Archives {
    directory: PathBuf,
}

impl Archives {
    fn new() -> Self {
        // beside the test binary, in cargo's own build folder, not a temporary folder others share;
        // the binary finds its own folder, no trust decided on it
        // nosemgrep: rust.lang.security.current-exe.current-exe
        let built = std::env::current_exe().expect("the test binary's path");
        let directory = built
            .parent()
            .expect("the test binary's folder")
            .join(format!(
                "bead-surface-archives-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));

        fs::create_dir_all(&directory).expect("a private archive folder");

        Self { directory }
    }

    fn library(&self, stem: &str, bytes: &[u8]) -> Library {
        let path = self.directory.join(format!("{stem}.rlib"));

        fs::write(&path, bytes).expect("an archive");

        Library {
            name: stem.split('-').next().expect("a crate name").to_owned(),
            path,
            bytes: OnceLock::new(),
        }
    }
}

impl Drop for Archives {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.directory).expect("the private archive folder is removed");
    }
}

fn modified(library: &Library, seconds: u64) {
    fs::OpenOptions::new()
        .write(true)
        .open(&library.path)
        .expect("the archive")
        .set_modified(
            SystemTime::UNIX_EPOCH
                .checked_add(Duration::from_secs(seconds))
                .expect("an archive time in range"),
        )
        .expect("the archive's time");
}

#[test]
#[expect(
    clippy::disallowed_methods,
    reason = "the test reads one archive from parallel consumers on native threads"
)]
fn shares_one_archive_read_across_parallel_consumers() {
    let archives = Archives::new();
    let library = archives.library("bead-a", b"archive bytes");
    let barrier = Barrier::new(16);
    let reads = std::thread::scope(|scope| {
        let threads: Vec<_> = (0..16)
            .map(|_| {
                scope.spawn(|| {
                    barrier.wait();
                    library.bytes().expect("the shared archive")
                })
            })
            .collect();

        threads
            .into_iter()
            .map(|thread| thread.join().expect("the reader finishes"))
            .collect::<Vec<_>>()
    });

    for bytes in &reads {
        assert_eq!(*bytes, b"archive bytes");
        assert!(core::ptr::eq(*bytes, reads[0]));
    }

    fs::remove_file(&library.path).expect("the archive is removed");
    assert_eq!(library.bytes().expect("the cached read"), b"archive bytes");
}

#[test]
fn shares_a_read_refusal_across_consumers() {
    let archives = Archives::new();
    let library = archives.library("bead-a", b"archive bytes");

    fs::remove_file(&library.path).expect("the archive is removed");

    let refused = library.bytes().expect_err("the archive is unread");

    assert!(refused.starts_with(&format!("{} is unread: ", library.path.display())));
    fs::write(&library.path, b"other bytes").expect("an archive at the same path");
    assert_eq!(library.bytes().expect_err("the shared refusal"), refused);
}

#[test]
fn takes_the_newest_library_named_by_a_preceding_archive() {
    let archives = Archives::new();
    let built = [
        archives.library("root-a", b"\0\xff-b\0-c\0"),
        archives.library("dependency-b", b"older match"),
        archives.library("dependency-c", b"newer match"),
        archives.library("dependency-d", b"newest without a match"),
    ];

    for (library, seconds) in built.iter().zip(1..) {
        modified(library, seconds);
    }

    let crates = ["root".to_owned(), "dependency".to_owned()];
    let taken = libraries_of(&built, &crates).expect("the named dependency");

    assert_eq!(taken[0].path, built[0].path);
    assert_eq!(taken[1].path, built[2].path);

    fs::write(&built[0].path, b"-d").expect("other bytes at the same path");

    let again = libraries_of(&built, &crates).expect("the cached dependency search");

    assert_eq!(again[1].path, built[2].path);
    assert!(core::ptr::eq(taken[0], again[0]));
    assert!(core::ptr::eq(taken[1], again[1]));
}

#[test]
fn takes_the_newest_library_when_no_preceding_archive_names_one() {
    let archives = Archives::new();
    let built = [
        archives.library("root-a", b"no dependency suffix"),
        archives.library("dependency-b", b"older"),
        archives.library("dependency-c", b"newer"),
    ];

    modified(&built[1], 1);
    modified(&built[2], 2);

    for crates in [
        vec!["dependency".to_owned()],
        vec!["root".to_owned(), "dependency".to_owned()],
    ] {
        let taken = libraries_of(&built, &crates).expect("the newest dependency");

        assert_eq!(taken.last().expect("a dependency").path, built[2].path);
    }

    assert_eq!(
        libraries_of(&built, &["absent".to_owned()]).expect_err("a missing library"),
        "no library absent among the test's"
    );
}
