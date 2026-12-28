export const meta = {
  name: 'bead-onboarding-docs',
  description:
    'Write or refresh the task-oriented guides under docs/guides/ for teams adopting Bead outside its repository (a C# server, a TypeScript client): the facts gathered with their sources, a project built and run from them outside the repository, the guides written from that project alone, every claim and snippet verified',
  whenToUse:
    "When the guides are first written, and at each release on its release or hotfix branch, after bead-release-documents and before the finish: the guides name the release the branch makes, proven by its libraries packed from the branch and beadc's image built from it",
  phases: [
    { title: 'Facts', detail: 'what the sources say, each with its file and line' },
    { title: 'Prove', detail: 'a project built and run outside the repository from the facts' },
    { title: 'Write', detail: 'the guides and the README link, from the proven project alone' },
    { title: 'Verify', detail: 'each claim and snippet held to the facts and the project' },
  ],
};

// args: { scenario?, notes?, slug?, repo?, scratch?, toolchain? }
// - scenario: the example the guides build, in a few lines (its service, its procedures); a
//   station's status, an operator's prompt and a telemetry watch by default;
// - notes: what the stages need beyond this, in a few lines;
// - slug: the folder under `scratch`, `onboarding-docs` by default;
// - repo, scratch, toolchain: the clone (on the branch the guides land on), a folder outside it,
//   and what goes first on PATH, this machine's by default.
const ARGS = args || {};
const REPO = ARGS.repo || 'D:/workspace/francisdesjardins/2025/bead';
const SCRATCH = ARGS.scratch || 'D:/workspace/francisdesjardins/2025/_scratch';
const OUT = `${SCRATCH}/${ARGS.slug || 'onboarding-docs'}`;
const TOOLCHAIN =
  ARGS.toolchain ||
  `the .NET SDK \`global.json\` pins (the machine's when \`dotnet --list-sdks\` lists it, otherwise \`${SCRATCH}/dotnet-<version>\`, which \`${SCRATCH}/dotnet-install.ps1 -Version <version> -InstallDir ${SCRATCH}/dotnet-<version>\` installs, first on PATH and \`DOTNET_ROOT\` it); \`NO_COLOR\` unset for Node`;
const SCENARIO =
  ARGS.scenario ||
  'One service, StationService: a unary call GetStationStatus whose request carries protovalidate rules; a server-to-client command PromptOperator the server sends its client mid-call before it answers; and a client-paced notification WatchTelemetry, the client crediting it by a window. A C# (.NET 10) server over WebSocket, a TypeScript client in a browser page and in Node.';

const COMMON = `
You work on Bead's guides for teams that adopt it outside its repository, at ${REPO}. The guides live under docs/guides/ and are read by senior and mid-level application developers (C# and TypeScript) who build real-time systems and dashboards: they know protobuf's basics, not RFC 2119 or framing. The guides are organized by what a developer wants to do, never by protocol layer.
Rules every stage holds:
- **Never invent a name.** Every command, option, \`beadc.yaml\` key, generated type, method and package name comes from the repository as it is (builder/README.md, examples/hello/, builder/test/golden/, the implementations' READMEs and sources), cited by file and line in the stage's report.
- **Say plainly how a team takes Bead, and what is ahead.** docs/guides/installing.md says it whole; each other guide says it in one note of two or three lines that links it, and does not repeat its checks or its restore codes. Keep the guides' plain, short sentences when you refresh them. Each release attaches the TypeScript tarball and the C# packages to its GitHub Release, with SHA-256 sums and build provenance, and Rust is taken by its Git tag, as docs/guides/installing.md says; no package goes to npm, NuGet or crates.io, their publication ahead. beadc's image is on ghcr.io at each release, which a team verifies and pins by its digest, the digest read by the guide's verify block, never copied into a guide (decision 0055). ! The guides name the release the branch makes, the version of implementations/typescript/package.json, and no earlier one. docs/support.md says what each side plays and what is ahead. The repository's documents speak of the future plainly, with no date or condition.
- A snippet's comments follow CLAUDE.md's comment tags (\`!\`, \`?\`, \`TODO\`, \`*\`, or plain).
- Temporary files and the proving project live under ${OUT}/, never in the repository; the toolchain: ${TOOLCHAIN}. Run \`node .claude/local/check.mjs <file>\` from ${REPO} over every file you write, and never write a protected word.
- Do not stage, commit, branch or push.
- ! A hook's refusal ends that command: say so in your answer, and never run it again from a script file or reshape it to get past the hook.
- Read ${REPO}/.claude/workflows/every-agent.md whole before your first command: its rules are yours.
- Every command you run carries a short plain description in French, waits included (what is awaited, and why): it is all the user sees of your work.
- ! A command, a probe or a test that starts processes in a loop is bounded: at most 20 alive at once and 200 in all, each waited for by its parent, the whole under a minute. Without a bound, a few minutes exhaust Windows and end the session.
- Stop every process and watcher you started before you answer: a server, a broker's container, a browser, a Monitor. Stop nothing else.
The scenario the guides build: ${SCENARIO}
${ARGS.notes ? `${ARGS.notes}\n` : ''}`;

phase('Facts');
const facts = await agent(
  `${COMMON}
# Your task: the facts (effort high)
Read builder/README.md (beadc init, generate, check, breaking, wrapper, beadc.yaml's keys, bead/options.proto's options), examples/hello/ whole (its README, proto, beadc.yaml, dotnet/ and typescript/ halves), tools/hello-pairs.mjs, builder/test/golden/ where a target's generated names show, implementations/typescript/README.md and implementations/dotnet/README.md (clients, servers, transports, admission hooks and JWTs, reconnection, metrics and their exposition, debugging, the DevTools extension), docs/support.md (what each side plays, what is ahead), and the root README's distribution note. Write ${OUT}/facts.md: for each thing the guides will say, the fact as the sources state it and its file:line; the exact option syntax for a command and a notification in a .proto; beadc.yaml's real shape for an output of a C# server and an output of a TypeScript client; the generated C# and TypeScript names for a service's server, client, command, notification and window as hello shows them; how a .NET host mounts the WebSocket transport and exposes metrics for Prometheus; how a page's client is inspected in DevTools; how a team takes the runtimes and beadc (the root README's Install). Then list what the scenario needs that the sources do not settle. Return at most ten lines and that path.`,
  { label: 'facts', phase: 'Facts', effort: 'high' }
);

phase('Prove');
const proved = await agent(
  `${COMMON}
# Your task: prove the scenario (effort high)
From ${OUT}/facts.md alone, build the scenario as a team would, outside the repository, under ${OUT}/project/: \`beadc init\` by beadc's image as the guides pull it, by the release's tag; where that tag is not yet on ghcr.io, the image built from the branch (builder/README.md's build) and tagged \`ghcr.io/francisdesjardins/beadc:<version>\` locally, the .proto with its rules and options, beadc.yaml with a C# server output and a TypeScript client output, \`beadc generate\`, a .NET 10 server over WebSocket that answers GetStationStatus after sending PromptOperator to its caller, and notifies WatchTelemetry; a TypeScript client in Node that answers the command, calls, and follows the subscription with a window of 1; the runtimes installed as docs/guides/installing.md says, from the release's files; where its GitHub Release does not exist yet, the same files made from the branch as .github/workflows/packages.yml makes them (\`yarn pack\` in implementations/typescript, \`dotnet pack Bead.slnx -c Release\` in implementations/dotnet) into ${OUT}/release/, never a path into the repository, and each npm command run as \`node ${REPO}/tools/release-address.mjs ${OUT}/release <version> -- bash -c "npm … --cache ${OUT}/npm-cache"\`, which answers the release's address with that tarball, so package.json and package-lock.json hold what a reader's will. Run it: the unary call with a valid and an invalid request (its PAYLOAD_INVALID), the command round trip, and the paced subscription, each with its output kept in ${OUT}/project/run.log. Where a fact is wrong, correct ${OUT}/facts.md and say so. Write ${OUT}/proved.md: what you built, every file's path, the exact commands, the outputs, and each place the facts or the scenario had to change. Return at most ten lines and that path.
The facts stage said: ${facts || '(none)'}`,
  { label: 'prove', phase: 'Prove', effort: 'high' }
);

phase('Write');
const written = await agent(
  `${COMMON}
# Your task: write the guides (effort high)
From ${OUT}/facts.md and the proven project ${OUT}/project/ (its files copied, never retyped from memory), write into ${REPO}:
1. docs/guides/first-service.md: the first ten minutes, for a reader who has never seen Bead. From an empty folder, what \`beadc init\` writes, run as it is, a server and a client that talk; then one procedure of the reader's own added to the contract, generated, answered and called. Each command with what it prints, one sentence for each file the reader opens, no protocol word that the reader does not need. What it leaves out is a link to another guide.
2. docs/guides/getting-started.md: the complete project, which first-service.md links as its next step: an end-to-end walkthrough from an empty folder (beadc init) to a running C# server and TypeScript client with a unary call (its rules), a paced subscription and a server-to-client command, each snippet the proven project's; the distribution note first, plainly.
3. docs/guides/cookbook-realtime.md: recipes for JWT authentication through admission hooks, a connection's lifecycle and reconnection, Prometheus metrics in .NET, and inspecting a page's client in Chrome's DevTools, each from the facts, a snippet only where the facts or the project hold it.
4. docs/guides/architecture-overview.md: the mental model, .proto to blueprint to beadc.yaml to targets, as a diagram (Mermaid, which GitHub renders), and a decision matrix of Bead against gRPC-Web, Connect and SignalR, each cell a fact of Bead's sources or of the other's own public documentation, with its link; no claim about another project that its documentation does not make.
5. The root README.md: its "Where to start" links to each guide, and docs/guides/installing.md, whose commands keep the placeholder X.Y.Z.
6. A line in the CHANGELOG, under the release's own section on a release or hotfix branch and under [Unreleased] otherwise, unless a line there already tells the guides.
Then \`node tools/ci-scope.mjs --run --gates --quiet\`, which runs the gates of what you changed, each from its folder, and stops at the first that fails (\`git add -N\` a new guide first, since \`check-citations\` reads the files git lists), and the names check over each file. Write ${OUT}/written.md: each file, what it holds, the gates. Return at most ten lines.
The proving stage said: ${proved || '(none)'}`,
  { label: 'write', phase: 'Write', effort: 'high' }
);

phase('Verify');
const verified = await agent(
  `${COMMON}
# Your task: verify the guides (effort high)
Read docs/guides/*.md and the README's "Where to start" in ${REPO}. Hold each claim to ${OUT}/facts.md and the repository's sources, and each snippet to ${OUT}/project/ (byte for byte where it is a file of it, by its names otherwise): a name the sources do not have, a step the project did not run, a feature said to hold that docs/support.md says is ahead, a comparison with gRPC-Web, Connect or SignalR their documentation does not support, a version, an image tag or an install step that is not the release's (the version of implementations/typescript/package.json, docs/guides/installing.md), a sentence that is not plain prose (CLAUDE.md, Style: one thing a reader needs, no chain of asides, no reason no reader needs). Fix what fails in place, and rerun the gates (\`node tools/check-links.mjs\`, \`node tools/check-format.mjs\`, the names check). Write ${OUT}/verified.md: each finding, what you fixed, what you left and why. Return, in French, at most twelve lines: the guides written, the findings fixed, any left, the gates.
The writing stage said: ${written || '(none)'}`,
  { label: 'verify', phase: 'Verify', effort: 'high' }
);

return { facts: `${OUT}/facts.md`, proved: `${OUT}/proved.md`, summary: verified };
