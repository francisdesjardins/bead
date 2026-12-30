import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { beadcVersion } from '../../version.ts';
import { initProject } from '../init.ts';
import { manifestHeldOf } from '../manifest.ts';

const BEAD = 'https://github.com/francisdesjardins/bead';

// each language's manifest as beadc 0.20.0 wrote it for a WebSocket server, and the lines a second
// init of today's that adds HTTP gives for it
const OLDER = [
  {
    language: 'typescript',
    manifest: 'package.json',
    text: `{
  "name": "demo",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node --env-file-if-exists=.env src/main.ts",
    "check": "tsc --noEmit"
  },
  "dependencies": {
    "@francisdesjardins/bead": "file:bead-release/francisdesjardins-bead-0.20.0.tgz",
    "ws": "^8.23.4"
  },
  "devDependencies": {
    "@types/node": "^24.19.5",
    "@types/ws": "^8.18.2",
    "typescript": "^7.0.2"
  },
  "engines": {
    "node": ">=24.9"
  }
}
`,
    linesOf: (version: string): string[] => {
      return [
        '   "dependencies": {',
        '-    "@francisdesjardins/bead": "file:bead-release/francisdesjardins-bead-0.20.0.tgz",',
        '+    "@bufbuild/protobuf": "^2.17.0",',
        `+    "@francisdesjardins/bead": "${BEAD}/releases/download/v${version}/francisdesjardins-bead-${version}.tgz",`,
      ];
    },
  },
  {
    language: 'csharp',
    manifest: 'Demo.csproj',
    text: `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <ImplicitUsings>enable</ImplicitUsings>
    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>
    <RootNamespace>Demo</RootNamespace>
  </PropertyGroup>

  <ItemGroup>
    <!-- FrancisDesjardins.Bead.Core through each transport's package, each at the release beadc init wrote it from -->
    <PackageReference Include="FrancisDesjardins.Bead.Transport.WebSockets" Version="0.20.0" />
  </ItemGroup>
</Project>
`,
    linesOf: (version: string): string[] => {
      return [
        '+    <RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>',
        '-    <PackageReference Include="FrancisDesjardins.Bead.Transport.WebSockets" Version="0.20.0" />',
        `+    <PackageReference Include="FrancisDesjardins.Bead.Transport.WebSockets" Version="${version}" />`,
        `+    <PackageReference Include="FrancisDesjardins.Bead.Transport.Http" Version="${version}" />`,
        `+    <PackageReference Include="FrancisDesjardins.Bead.Protobuf" Version="${version}" />`,
        '+    <PackageReference Include="Google.Protobuf" Version="3.36.2" />',
        '+  <Target Name="FetchBeadRelease" BeforeTargets="Restore;CollectPackageReferences">',
        '+  </Target>',
      ];
    },
  },
  {
    language: 'rust',
    manifest: 'Cargo.toml',
    text: `[package]
name = "demo"
version = "0.1.0"
edition = "2024"
rust-version = "1.96"
publish = false

[dependencies]
# Bead's crates, by the git tag of the release beadc init wrote this project from
bead = { package = "francisdesjardins-bead", git = "${BEAD}", tag = "v0.20.0", features = ["websocket"] }
tokio = { version = "1", features = ["macros", "rt-multi-thread", "signal"] }
`,
    linesOf: (version: string): string[] => {
      return [
        `-bead = { package = "francisdesjardins-bead", git = "${BEAD}", tag = "v0.20.0", features = ["websocket"] }`,
        `+bead = { package = "francisdesjardins-bead", git = "${BEAD}", tag = "v${version}", features = ["http", "websocket"] }`,
        `+bead-protobuf = { package = "francisdesjardins-bead-protobuf", git = "${BEAD}", tag = "v${version}" }`,
        '+buffa = { version = "=0.9.2", default-features = false, features = ["std"] }',
        '+buffa-types = { version = "=0.9.2", default-features = false, features = ["std", "reflect"] }',
      ];
    },
  },
] as const;

test("a second init gives in BEADC-TODO.md the line of Bead an earlier beadc's manifest holds, the line that replaces it and each dependency it lacks", async () => {
  const version = beadcVersion();

  for (const { language, manifest, text, linesOf } of OLDER) {
    const folder = test.info().outputPath(language);

    mkdirSync(folder, { recursive: true });
    await initProject('demo', {
      folder,
      version: '0.20.0',
      flags: { language: [language], server: ['websocket'] },
    });
    writeFileSync(join(folder, manifest), text);

    // the wrappers renewed, as a newer beadc asks
    for (const wrapper of ['beadc.sh', 'beadc.ps1']) {
      rmSync(join(folder, wrapper));
    }

    await initProject('demo', {
      folder,
      version,
      flags: { language: [language], server: ['websocket', 'http'] },
    });

    const todo = readFileSync(join(folder, 'BEADC-TODO.md'), 'utf8');
    const [, given = ''] = todo.split(`\`${manifest}\`:\n`);
    const lines = given.split('```')[1]?.split('\n') ?? [];

    for (const line of linesOf(version)) {
      expect(lines, `${manifest}: ${line}`).toContain(line);
    }

    // * a line is given among those the manifest holds
    for (const line of lines.filter((each) => {
      return each.startsWith(' ');
    })) {
      expect(text.split('\n'), `${manifest}: ${line}`).toContain(line.slice(1));
    }

    // ! one line of Bead taken out where one replaces it: a manifest that names it twice is refused
    expect(readFileSync(join(folder, manifest), 'utf8'), manifest).toBe(text);
  }
});

test('a second init of the beadc that wrote a manifest names none of its lines but those the choice changes', async () => {
  const version = beadcVersion();

  for (const { language, manifest } of OLDER) {
    const folder = test.info().outputPath(language);

    mkdirSync(folder, { recursive: true });

    for (const server of [['websocket'], ['websocket', 'http']]) {
      await initProject('demo', { folder, version, flags: { language: [language], server } });
    }

    const todo = readFileSync(join(folder, 'BEADC-TODO.md'), 'utf8');

    // * a TypeScript server over HTTP needs no package; C# adds one, and Rust a feature of its line
    expect(todo.includes(`\`${manifest}\`:`), manifest).toBe(language !== 'typescript');
    expect(todo, manifest).not.toMatch(/^[+-].*(?:bufbuild|Google\.Protobuf|buffa)/mu);
  }
});

// Bead's line and tokio's as other tools write them, and what a second init gives for each
const WRITTEN = [
  {
    // * `cargo add` of a workspace's dependency
    manifest: 'Cargo.toml',
    planned: `[dependencies]\nbead = { git = "${BEAD}", tag = "v2.0.0", features = ["websocket"] }\ntokio = { version = "1" }`,
    after: `[dependencies]\nbead = { git = "${BEAD}", tag = "v2.0.0", features = ["http", "websocket"] }\ntokio = { version = "1" }`,
    held: '[dependencies]\nbead.workspace = true\ntokio.workspace = true\n',
    was: '[dependencies]\ntokio = { version = "1" }',
    is: '[dependencies]\ntokio = { version = "1" }',
    unread: [`bead = { git = "${BEAD}", tag = "v2.0.0", features = ["http", "websocket"] }`],
  },
  {
    manifest: 'Cargo.toml',
    planned: `bead = { git = "${BEAD}", tag = "v2.0.0", features = ["websocket"] }`,
    after: `bead = { git = "${BEAD}", tag = "v2.0.0", features = ["http", "websocket"] }`,
    held: `bead  = { git = "${BEAD}", tag = "v1.0.0", features = ["testing", "websocket"] }`,
    was: `bead  = { git = "${BEAD}", tag = "v1.0.0", features = ["testing", "websocket"] }`,
    // * the project's own feature kept
    is: `bead  = { git = "${BEAD}", tag = "v2.0.0", features = ["http", "testing", "websocket"] }`,
    unread: [],
  },
  {
    // * `cargo add --dev` of the test kit, above: Cargo refuses `bead` at two releases
    manifest: 'Cargo.toml',
    planned: `bead = { git = "${BEAD}", tag = "v2.0.0", features = ["http"] }`,
    after: `bead = { git = "${BEAD}", tag = "v2.0.0", features = ["http"] }`,
    held: `[dev-dependencies]\nbead = { git = "${BEAD}", tag = "v1.0.0", features = ["http", "testing"] }\n\n[dependencies]\nbead = { git = "${BEAD}", tag = "v1.0.0", features = ["http"] }`,
    was: `bead = { git = "${BEAD}", tag = "v1.0.0", features = ["http"] }`,
    is: `bead = { git = "${BEAD}", tag = "v2.0.0", features = ["http"] }`,
    unread: [
      '[dev-dependencies]',
      `bead = { git = "${BEAD}", tag = "v2.0.0", features = ["http", "testing"] }`,
    ],
  },
  {
    // * a workspace's root that is a package too
    manifest: 'Cargo.toml',
    planned: `[dependencies]\nbead = { git = "${BEAD}", tag = "v2.0.0", features = ["http"] }\nbuffa = { version = "=0.9.2" }`,
    after: `[dependencies]\nbead = { git = "${BEAD}", tag = "v2.0.0", features = ["http"] }\nbuffa = { version = "=0.9.2" }`,
    held: `[workspace.dependencies]\nbead = { git = "${BEAD}", tag = "v1.0.0", features = ["http"] }\nbuffa = "0.9"\n\n[dependencies]\nbead.workspace = true`,
    was: '[dependencies]',
    is: '[dependencies]\nbuffa = { version = "=0.9.2" }',
    unread: [
      '[workspace.dependencies]',
      `bead = { git = "${BEAD}", tag = "v2.0.0", features = ["http"] }`,
    ],
  },
  {
    // * a line with no features, what the project wrote on it kept, and the kit's features its own
    manifest: 'Cargo.toml',
    planned: `[dependencies]\nbead = { git = "${BEAD}", tag = "v2.0.0", features = ["http"] }`,
    after: `[dependencies]\nbead = { git = "${BEAD}", tag = "v2.0.0", features = ["http"] }`,
    held: `[dependencies]\nbead = { git = "${BEAD}", tag = "v1.0.0", default-features = false } # since 0.9.0\n\n[dev-dependencies]\nbead = { git = "${BEAD}", tag = "v1.0.0", features = ["testing"] }`,
    was: `[dependencies]\nbead = { git = "${BEAD}", tag = "v1.0.0", default-features = false } # since 0.9.0`,
    is: `[dependencies]\nbead = { git = "${BEAD}", tag = "v2.0.0", default-features = false, features = ["http"] } # since 0.9.0`,
    unread: [
      '[dev-dependencies]',
      `bead = { git = "${BEAD}", tag = "v2.0.0", features = ["testing"] }`,
    ],
  },
  {
    // * central package management, whose versions are Directory.Packages.props'
    manifest: 'Demo.csproj',
    planned: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />',
    after: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />',
    held: '    <PackageReference Include="FrancisDesjardins.Bead.Core" />',
    was: '',
    is: '',
    unread: ['<PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />'],
  },
  {
    // * the release asked, pinned exactly: nothing to change
    manifest: 'Demo.csproj',
    planned: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />',
    after: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />',
    held: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="[2.0.0]" />',
    was: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="[2.0.0]" />',
    is: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="[2.0.0]" />',
    unread: [],
  },
  {
    // * a range that starts at the release asked: NuGet takes its lowest
    manifest: 'Demo.csproj',
    planned: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />',
    after: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />',
    held: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="[2.0.0,3.0.0)" />',
    was: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="[2.0.0,3.0.0)" />',
    is: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="[2.0.0,3.0.0)" />',
    unread: [],
  },
  {
    // * a range that ends at the release asked, which it does not take
    manifest: 'Demo.csproj',
    planned: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />',
    after: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />',
    held: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="[1.0.0,2.0.0)" PrivateAssets="all" />',
    was: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="[1.0.0,2.0.0)" PrivateAssets="all" />',
    is: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" PrivateAssets="all" />',
    unread: [],
  },
  {
    // * `dotnet add package` before the choice that asks for it, and an older line in a comment
    manifest: 'Demo.csproj',
    planned: '  <ItemGroup>\n  </ItemGroup>',
    after:
      '  <ItemGroup>\n    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />\n  </ItemGroup>',
    held: '<!--\n    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="0.9.0" />\n-->\n    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="1.0.0" />',
    was: '  <ItemGroup>\n    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="1.0.0" />\n  </ItemGroup>',
    is: '  <ItemGroup>\n    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />\n  </ItemGroup>',
    unread: [],
  },
  {
    // * `npm install` of a dependency before the choice that asks for it, and one after the last: a
    // script of its name is no dependency
    manifest: 'package.json',
    planned: '    "mqtt": "^5.18.1"',
    after: '    "mqtt": "^5.18.1",\n    "undici": "^8.14.1",\n    "ws": "^8.23.4"',
    held: '{\n  "scripts": {\n    "mqtt": "docker compose up mqtt"\n  },\n  "dependencies": {\n    "mqtt": "^5.19.0",\n    "undici": "^8.15.0",\n    "zod": "^4.6.7"\n  }\n}',
    was: '    "mqtt": "^5.19.0",\n    "undici": "^8.15.0",',
    is: '    "mqtt": "^5.19.0",\n    "undici": "^8.15.0",\n    "ws": "^8.23.4",',
    unread: [],
  },
  {
    // * the last of its group, which another follows
    manifest: 'package.json',
    planned: '    "mqtt": "^5.18.1"',
    after: '    "mqtt": "^5.18.1",\n    "ws": "^8.23.4"',
    held: '{\n  "dependencies": {\n    "mqtt": "5.18.1"\n  }\n}',
    was: '    "mqtt": "5.18.1"',
    is: '    "mqtt": "5.18.1",\n    "ws": "^8.23.4"',
    unread: [],
  },
  {
    // * the project's own, older than the one Bead's package asks, which NuGet refuses (NU1605)
    manifest: 'Demo.csproj',
    planned: '',
    after: '    <PackageReference Include="Google.Protobuf" Version="3.36.2" />',
    held: '    <PackageReference Include="Google.Protobuf" Version="3.9.2" />',
    was: '    <PackageReference Include="Google.Protobuf" Version="3.9.2" />',
    is: '    <PackageReference Include="Google.Protobuf" Version="3.36.2" />',
    unread: [],
  },
  {
    // * a comment beside a line stays the line's
    manifest: 'Demo.csproj',
    planned: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />',
    after: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" />',
    held: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="1.0.0" /> <!-- ours -->',
    was: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="1.0.0" /> <!-- ours -->',
    is: '    <PackageReference Include="FrancisDesjardins.Bead.Core" Version="2.0.0" /> <!-- ours -->',
    unread: [],
  },
  {
    // * an older one the project takes from an archive or by a range of its own, and an older tool of its
    // own, which no package of Bead's asks for
    manifest: 'package.json',
    planned:
      '    "undici": "^8.14.1",\n    "ws": "^8.23.4"\n  },\n  "devDependencies": {\n    "typescript": "^7.0.2"',
    after:
      '    "undici": "^8.14.1",\n    "ws": "^8.23.4"\n  },\n  "devDependencies": {\n    "typescript": "^7.0.2"',
    held: '{\n  "dependencies": {\n    "undici": ">=8.0.0 <9.0.0",\n    "ws": "file:../ws-8.1.0.tgz"\n  },\n  "devDependencies": {\n    "typescript": "~6.9.3"\n  }\n}',
    was: '    "undici": ">=8.0.0 <9.0.0",\n    "ws": "file:../ws-8.1.0.tgz"\n  },\n  "devDependencies": {\n    "typescript": "~6.9.3"',
    is: '    "undici": ">=8.0.0 <9.0.0",\n    "ws": "file:../ws-8.1.0.tgz"\n  },\n  "devDependencies": {\n    "typescript": "~6.9.3"',
    unread: [],
  },
  {
    // * a dependency that stays, by the file's own line
    manifest: 'Cargo.toml',
    planned: 'tokio = { version = "1", features = ["signal"] }',
    after: 'tokio = { version = "1", features = ["signal"] }',
    held: 'tokio = { version = "1", features = ["full"] }',
    was: 'tokio = { version = "1", features = ["full"] }',
    is: 'tokio = { version = "1", features = ["full"] }',
    unread: [],
  },
  {
    // * an override of its name is no dependency
    manifest: 'package.json',
    planned: '    "@bufbuild/protobuf": "^2.17.0",',
    after: '    "@bufbuild/protobuf": "^2.17.0",',
    held: '{"dependencies":{"ws":"^8.23.4"},"overrides":{"@bufbuild/protobuf":"2.17.0"}}',
    was: '',
    is: '    "@bufbuild/protobuf": "^2.17.0",',
    unread: [],
  },
];

test('a dependency another tool wrote is read as it stands, and one of Bead in a form init does not read is named', () => {
  for (const { manifest, planned, after, held, was, is, unread } of WRITTEN) {
    const read = manifestHeldOf(planned, { path: manifest, held, after });

    expect(read.was, held).toBe(was);
    expect(read.after, held).toBe(is);
    expect(read.unread, held).toEqual(unread);
  }
});

test('a dependency its manifest writes another way is not taken for one it lacks', () => {
  const planned = '    <PackageReference Include="Google.Protobuf" Version="3.36.2" />';
  const heldOf = (held: string): string => {
    return manifestHeldOf(planned, { path: 'Demo.csproj', held, after: planned }).was;
  };

  expect(heldOf('<PackageReference Include="Google.Protobuf">\n<Version>3.36.2</Version>')).toBe(
    planned
  );
  expect(heldOf('<PackageReference Include="Google.Protobuf.Tools" Version="3.36.2" />')).toBe('');

  const crate = 'buffa = { version = "=0.9.2" }';
  const crateOf = (held: string): string => {
    return manifestHeldOf(crate, { path: 'Cargo.toml', held, after: crate }).was;
  };

  expect(crateOf('[dependencies.buffa]\nversion = "=0.9.2"')).toBe(crate);
  expect(crateOf('buffa-types = { version = "=0.9.2" }')).toBe('');
});
