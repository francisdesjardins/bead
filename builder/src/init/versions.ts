// ── Versions ──────────────────────────────────────────────────────────────────

// The dependencies a service init writes (decision 0058): those its choices need, and those the
// generated code of a message names, written from the start so that a project's first message
// compiles. Each is at the floor its side states: the TypeScript side's `peerDependencies` and
// devDependency ranges,
// `protoc.json`'s Google.Protobuf, `protoc-gen-buffa.json`'s Buffa, and the Rust workspace's
// `rust-version` and tokio's major. `tools/check-examples.mjs` holds each to its source, so this
// module states plain data and imports nothing: the gate reads it as Node strips its types. Bead's
// own libraries take the running beadc's version: the release's tarball, `.nupkg`s or git tag.

// definition

/** The TypeScript side's floors, as `package.json` writes a range. */
export const TYPESCRIPT_VERSIONS = Object.freeze({
  /** The side's `typescript-7` alias's range. */
  typescript: '^7.1.2',
  /** The side's devDependency `@types/node`. */
  nodeTypes: '^24.19.5',
  /** The side's peer `@bufbuild/protobuf`, for a message and for the gateway. */
  protobuf: '^2.17.0',
  /** The side's peer `ws`, for a WebSocket server or client. */
  ws: '^8.23.4',
  /** The side's devDependency `@types/ws`. */
  wsTypes: '^8.18.2',
  /** The side's peer `undici`, for an HTTP client. */
  undici: '^8.14.1',
  /** The side's peer `mqtt`, for MQTT 5. */
  mqtt: '^5.18.1',
  /** The side's peer `rhea`, for AMQP 1.0. */
  rhea: '^3.0.5',
  /** The side's `engines.node`. */
  node: '>=24.9',
});

/** The C# side's floors. */
export const CSHARP_VERSIONS = Object.freeze({
  /** The target framework. */
  framework: 'net10.0',
  /** `protoc.json`'s Google.Protobuf, for a message. */
  googleProtobuf: '3.36.2',
});

/** The Rust side's floors. */
export const RUST_VERSIONS = Object.freeze({
  /** The workspace's `rust-version`. */
  rustVersion: '1.99.1',
  /** The edition every crate of the side is written in. */
  edition: '2024',
  /** tokio's major, the workspace's. */
  tokio: '1',
  /** `protoc-gen-buffa.json`'s Buffa, for a message: `buffa`, `buffa-descriptor` and `buffa-types`. */
  buffa: '=0.9.2',
});

/** Where Bead's Rust crates come from, by their release's git tag. */
export const BEAD_GIT = 'https://github.com/francisdesjardins/bead';

/** Where a release's archives are, each under its tag. */
export const BEAD_RELEASES = 'https://github.com/francisdesjardins/bead/releases/download';
