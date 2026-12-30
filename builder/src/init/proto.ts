import { pascalOfSnake } from '../targets/names.ts';

/** The starter contract init writes for a project with its own service. */
export const protoOf = (name: string): string => {
  const pascal = pascalOfSnake(name);

  return [
    'syntax = "proto3";',
    '',
    `package ${name}.v1;`,
    '',
    'import "bead/options.proto";',
    '',
    // ! a blank line keeps these instructions out of the service's description (decision 0022)
    '// To add a procedure, write it in the service below, with an id of its own, then generate its code:',
    '// bash beadc.sh generate, or ./beadc.ps1 generate in PowerShell.',
    '',
    `// ${pascal}'s service: its procedures, each with its id, which a peer calls it by.`,
    `service ${pascal}Service {`,
    '  option (bead.service) = {',
    '    id: 1',
    '    revision: 1',
    '    admission: {',
    '      none: {}',
    '    }',
    '  };',
    '',
    "  // Answers its request's text.",
    '  rpc Echo(bead.Text) returns (bead.Text) {',
    '    option (bead.procedure) = {id: 1};',
    '  }',
    '}',
    '',
  ].join('\n');
};
