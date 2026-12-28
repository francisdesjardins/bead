// ── A main's reports ──────────────────────────────────────────────────────────

// What a main gives its wiring's `report`, by language (decision 0058): the lines each printer
// writes, and those `BEADC-TODO.md` gives a main an older beadc wrote. This module imports a type.

// dependencies

import type { Language } from './init.ts';

// constants

/** The first beadc whose main gives its wiring a `report`. */
export const REPORT_SINCE = '0.22.0';

/** The lines that give a wiring its `report`, printing each on stderr. */
export const REPORT_LINES: Readonly<Record<Language, readonly string[]>> = Object.freeze({
  typescript: [
    '// * what each part reports, a line each',
    'report: ({ line }) => {',
    '  process.stderr.write(`${line}\\n`);',
    '},',
  ],
  csharp: [
    '// * what each part reports, a line each',
    'Report = (report) =>',
    '{',
    '    Console.Error.Write($"{report.Line}\\n");',
    '},',
  ],
  rust: [
    'let mut options = WiringOptions::new(services, transports);',
    '',
    '// * what each part reports, a line each',
    'options.report = Some(Arc::new(|report| eprintln!("{}", report.line)));',
    '',
    'let wiring = Wiring::new(&options)?;',
  ],
});
