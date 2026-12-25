// ── download ─────────────────────────────────────────────────────────────────

// dependencies

import { drawGlyph } from '../../glyph';
import { resolver } from '../demo.resolver';

// definition

export const download = resolver.download(() => {
  return (_request, response) => {
    return response(drawGlyph());
  };
});
