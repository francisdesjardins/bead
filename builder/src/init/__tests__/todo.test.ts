import { expect, test } from '@playwright/test';

import { todoText } from '../todo.ts';

test('the TODO checks the sums of the downloaded files, and says they show a download whole and not who made it', () => {
  for (const [language, what, which] of [
    ['typescript', 'tarball', 'its sum'],
    ['csharp', 'packages', 'their sums'],
  ] as const) {
    const todo = todoText({
      language,
      name: 'demo',
      version: '0.18.1',
      proto: false,
      variables: [],
    });

    expect(todo, language).toContain(
      `Download the release's ${what} into \`bead-release/\`, with its \`SHA256SUMS\`, and check\n${which}:`
    );
    expect(todo, language).toContain('sha256sum -c SHA256SUMS --ignore-missing');
    expect(todo, language).toContain(
      "A sum shows a download whole, not who made it. \"Check the release's archives\", in Bead's\ndocs/guides/installing.md, also checks who made it, by the release's attestations."
    );
    expect(todo, language).not.toContain('as the root README');
  }
});
