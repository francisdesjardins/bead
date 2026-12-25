// ── signUp ───────────────────────────────────────────────────────────────────

// dependencies

import { resolver } from '../sign-up.resolver';

// definition

/**
 * Welcomes a sign-up. Its request is held to the rules of its .proto before it comes here: one they
 * refuse is answered PAYLOAD_INVALID, its violations in its detail (spec 18).
 */
export const signUp = resolver.signUp(() => {
  return ({ payload }, response) => {
    const { email, name, phone, seats } = payload;
    const held = `${String(seats)} seat${seats === 1 ? '' : 's'}`;

    return response({
      welcome: `welcome, ${name}: ${held} held, confirmed by ${email === '' ? `text to ${phone}` : `email to ${email}`}`,
    });
  };
});
