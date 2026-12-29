import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { beadcVersion } from '../../version.ts';
import { hasPinnedBuffa } from '../../__tests__/pinned.ts';
import { initProject } from '../init.ts';

const CONTRACT = `syntax = "proto3";

package clock.v1;

import "bead/options.proto";
import "google/protobuf/timestamp.proto";

service ClockService {
  option (bead.service) = { id: 1 revision: 1 admission: { none: {} } };

  rpc Now(NowRequest) returns (NowResponse) {
    option (bead.procedure) = {id: 1};
  }
}

message NowRequest {
  string zone = 1;
}

message NowResponse {
  google.protobuf.Timestamp at = 1;
}
`;

test('names in Cargo.toml every crate the generated code names, a well-known type among them', async () => {
  test.skip(
    !hasPinnedBuffa(),
    'no protoc-gen-buffa of the pin: node tools/fetch-protoc-gen-buffa.mjs, then BEADC_PROTOC_GEN_BUFFA'
  );

  const folder = test.info().outputPath('clock');

  mkdirSync(join(folder, 'contract', 'proto', 'clock', 'v1'), { recursive: true });
  writeFileSync(join(folder, 'contract', 'proto', 'clock', 'v1', 'clock.proto'), CONTRACT);
  writeFileSync(
    join(folder, 'contract', 'beadc.yaml'),
    `version: 1\ninit:\n  beadc: ${beadcVersion()}\n  name: clock\ncontract:\n  version: 1.0.0\nsource:\n  proto: [proto]\nblueprint: generated/clock.blueprint.json\n`
  );
  await initProject('clock', {
    folder,
    version: beadcVersion(),
    flags: { language: ['rust'], contract: 'contract', server: ['websocket'] },
  });

  const generated = join(folder, 'src', 'generated');
  const named = new Set(
    readdirSync(generated, { recursive: true, encoding: 'utf8' })
      .filter((path) => {
        return path.endsWith('.rs');
      })
      .flatMap((path) => {
        const text = readFileSync(join(generated, path), 'utf8');

        return [...text.matchAll(/::((?:buffa|bead_protobuf)[a-z_]*)::/gu)].map((match) => {
          return String(match[1]).replaceAll('_', '-');
        });
      })
  );
  const cargo = readFileSync(join(folder, 'Cargo.toml'), 'utf8');

  expect([...named].sort()).toEqual(['bead-protobuf', 'buffa', 'buffa-descriptor', 'buffa-types']);

  for (const crate of named) {
    expect(cargo, crate).toContain(`\n${crate} = {`);
  }
});
