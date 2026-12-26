// ── signUp ───────────────────────────────────────────────────────────────────

// dependencies

import type { IDemoDependencies } from '../../dependencies';
import { signUpDefiners } from '../../generated/demo/v1/sign_up_bead';

// definition

/**
 * Welcomes a sign-up. Its request is held to the rules of its .proto before it comes here: one they
 * refuse is answered PAYLOAD_INVALID, its violations in its detail (spec 18).
 */
export const signUp = signUpDefiners<IDemoDependencies>().signUp(() => {
  return ({ payload }, response) => {
    const { email, name, phone, seats } = payload;
    const held = `${String(seats)} seat${seats === 1 ? '' : 's'}`;

    return response({
      welcome: `welcome, ${name}: ${held} held, confirmed by ${email === '' ? `text to ${phone}` : `email to ${email}`}`,
    });
  };
});
