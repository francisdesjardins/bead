import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

interface IToken {
  readonly name: string;
  readonly selector: string;
  readonly value: string;
}

// helpers

/** The names a skin paints with: its faces and its brand. */
const BRAND = /^--app-(?:(?:primary|accent|flame|ring|glow)\b|font-)/u;

const tokensOf = (sheet: string): IToken[] => {
  const text = readFileSync(new URL(`../${sheet}`, import.meta.url), 'utf8').replaceAll(
    /\/\*.*?\*\//gsu,
    ''
  );
  return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].flatMap(([, selector = '', body = '']) => {
    return [...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)].map(([, name = '', value = '']) => {
      return { name, selector: selector.trim(), value: value.replaceAll(/\s+/gu, ' ') };
    });
  });
};

const namesOf = (tokens: readonly IToken[]): string[] => {
  return [
    ...new Set(
      tokens.map(({ name }) => {
        return name;
      })
    ),
  ];
};

test.describe("the skin's sheets", () => {
  const base = [...tokensOf('tokens.system.css'), ...tokensOf('tokens.skin.base.css')];
  const overrides = tokensOf('tokens.overrides.css');
  const skin = tokensOf('tokens.skin.css');

  test('declare the faces and the brand in the skin alone', () => {
    expect(skin.length).toBeGreaterThan(0);
    expect(
      namesOf(skin).filter((name) => {
        return !BRAND.test(name);
      })
    ).toEqual([]);
    expect(
      namesOf([...base, ...overrides]).filter((name) => {
        return BRAND.test(name);
      })
    ).toEqual([]);
  });

  test('override no token of the base by the value it has', () => {
    expect(overrides.length).toBeGreaterThan(0);
    expect(
      overrides.filter((token) => {
        return base.some(({ name, selector, value }) => {
          return name === token.name && selector === token.selector && value === token.value;
        });
      })
    ).toEqual([]);
  });
});
