# What every agent of a workflow keeps to

Each script says the rules of its own stages. These hold for all of them.

## The machine is shared

- Other agents build and test beside you. Stop a process only when its id and its parent show that you
  started it.
- ! Never run `dotnet build-server shutdown`: it ends every compiler server on the machine, those of the
  other agents included. A server left idle ends by itself.
- One whole Rust suite at a time on the machine: look for a `cargo` or a `rustc` that is not yours
  first, and run the package or the test you need meanwhile.
- Slow checks that do not depend on each other run at once, in one call. A probe that measures
  something takes about a minute.

## What the gates have caught late

- Rust, a test included: `cargo test -p francisdesjardins-bead-house --locked`, beside clippy.
- C#, a source: the `SurfaceTests` of `Bead.Transport.Http.Tests`, which hold the options and the tuples of
  every assembly. No function, private ones included, takes a tuple of three.
- C#, a new test: twenty times on Linux before it is called done, since CI runs the C# side there alone.
- TypeScript, a test: it waits for what it reads, never for a count of turns. One that states what Node
  itself does also runs on the oldest Node that `package.json` allows.
- A test names what it waits for before it lets it happen. "The last one", read afterwards, may be a later
  one that nothing answers.
- A process a test starts takes its own port, 0, and says which. Where it must be given one, the port comes
  from `tools/free-port.mjs`, never from a `listen(0)` closed again.
- A doc comment that the page quotes: `node site/build.mjs`, and `site/dist` goes with the change.
- `tools/names.tsv` is written by hand. `tools/twins.tsv` ends with no `pending` row.
- `CHANGELOG.md` goes through no formatter.

## What you write

- Plain English, the straight apostrophe, and a comment only for a reason, a trap or an invariant.
- A defect you report comes with its patch, applied and tested. A new behaviour that mends no defect is a
  line for the plan, never part of a patch.
