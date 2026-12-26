// ── download ─────────────────────────────────────────────────────────────────

// dependencies

import { definersOf } from '../../../src/service/service';
import type { IDemoDependencies } from '../../dependencies';
import { drawGlyph } from '../../glyph';
import { DemoProcedures } from '../../procedures';

// definition

export const download = definersOf<IDemoDependencies>()(DemoProcedures).download(() => {
  return (_request, response) => {
    return response(drawGlyph());
  };
});
