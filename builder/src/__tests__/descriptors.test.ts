import {
  FieldOptions_CTypeSchema,
  FieldOptions_EditionDefaultSchema,
  FieldOptionsSchema,
  ListValueSchema,
  NullValueSchema,
  StructSchema,
  ValueSchema,
} from '@bufbuild/protobuf/wkt';
import { expect, test } from '@playwright/test';

import {
  definedNumbersOf,
  enumOfField,
  fieldOf,
  foundOf,
  localNameOf,
  messageOfField,
  oneofOf,
} from '../descriptors.ts';
import type { IFieldRulesEntry } from '../model/blueprint.ts';

// a rules entry of `fieldNumber`, the one member fieldOf reads
const entryOf = (fieldNumber: number): IFieldRulesEntry => {
  return { fieldName: 'field', fieldNumber, type: { scalar: 'string' }, presence: 'implicit' };
};

test("a message's field by a rules entry's number, and an error where it holds none", () => {
  expect(fieldOf(ValueSchema, entryOf(3)).name).toBe('string_value');
  expect(() => {
    return fieldOf(ValueSchema, entryOf(99));
  }).toThrow('google.protobuf.Value holds no field 99');
});

test("what a lookup found, and an error where buf's set holds no such message", () => {
  expect(foundOf('a type', 'shop.v1.Order')).toBe('a type');
  expect(() => {
    return foundOf<string>(undefined, 'shop.v1.Order');
  }).toThrow("shop.v1.Order: no message of buf's set");
});

test("a message's name in its package, its enclosing messages' before it", () => {
  expect(localNameOf(ValueSchema)).toBe('Value');
  expect(localNameOf(FieldOptions_EditionDefaultSchema)).toBe('FieldOptions.EditionDefault');
});

test("a message's oneof by its name, and an error where it holds none", () => {
  expect(oneofOf(ValueSchema, 'kind').localName).toBe('kind');
  expect(() => {
    return oneofOf(ValueSchema, 'other');
  }).toThrow('google.protobuf.Value holds no oneof other');
});

test('the numbers an enum defines, in their order, an alias once', () => {
  const { values } = FieldOptions_CTypeSchema;
  const [zero, one, two] = values;

  if (zero === undefined || one === undefined || two === undefined) {
    throw new Error('CType defines three values');
  }

  expect(definedNumbersOf({ ...FieldOptions_CTypeSchema, values: [two, zero, one, two] })).toEqual([
    0, 1, 2,
  ]);
});

test('the enum a field names, singular or an item', () => {
  expect(enumOfField(fieldOf(ValueSchema, entryOf(1)))).toBe(NullValueSchema);
  expect(enumOfField(fieldOf(FieldOptionsSchema, entryOf(19)))?.typeName).toBe(
    'google.protobuf.FieldOptions.OptionTargetType'
  );
  expect(enumOfField(fieldOf(ValueSchema, entryOf(3)))).toBeUndefined();
});

test('the message a field holds, singular, an item or a map value', () => {
  expect(messageOfField(fieldOf(ValueSchema, entryOf(5)))).toBe(StructSchema);
  expect(messageOfField(fieldOf(ListValueSchema, entryOf(1)))).toBe(ValueSchema);
  expect(messageOfField(fieldOf(StructSchema, entryOf(1)))).toBe(ValueSchema);
  expect(messageOfField(fieldOf(ValueSchema, entryOf(1)))).toBeUndefined();
});
