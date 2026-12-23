// ── Descriptors ───────────────────────────────────────────────────────────────

// What beadc reads of a protobuf descriptor alike in the front end and in every target: a message a
// lookup finds, its name in its package, its field by its number and its oneof by its name, the enum
// or the message a field holds, a singular one's, an item's or a map value's, and an enum's numbers.
// This module imports types alone.

// dependencies

import type { DescEnum, DescField, DescMessage, DescOneof } from '@bufbuild/protobuf';

import type { IFieldRulesEntry } from './model/blueprint.ts';

// definition

/** What a lookup of the message `fullName` found, or an error where buf's set holds none. */
export const foundOf = <Found>(found: Found | undefined, fullName: string): Found => {
  if (found === undefined) {
    throw new Error(`${fullName}: no message of buf's set`);
  }

  return found;
};

/** The name of `message` in its package, its enclosing messages' before it: `Outer.Inner`. */
export const localNameOf = (message: DescMessage): string => {
  const { package: owner } = message.file.proto;

  return owner === '' ? message.typeName : message.typeName.slice(owner.length + 1);
};

/** The field of `message` a rules entry names, by its number; an error where it holds none. */
export const fieldOf = (message: DescMessage, entry: IFieldRulesEntry): DescField => {
  const field = message.fields.find((each) => {
    return each.number === entry.fieldNumber;
  });

  if (field === undefined) {
    throw new Error(`${message.typeName} holds no field ${String(entry.fieldNumber)}`);
  }

  return field;
};

/** The oneof `name` of `message`; an error where it holds none. */
export const oneofOf = (message: DescMessage, name: string): DescOneof => {
  const oneof = message.oneofs.find((each) => {
    return each.name === name;
  });

  if (oneof === undefined) {
    throw new Error(`${message.typeName} holds no oneof ${name}`);
  }

  return oneof;
};

/** The numbers `desc` defines, in their order, one an alias shares once. */
export const definedNumbersOf = (desc: DescEnum): number[] => {
  const numbers = new Set(
    desc.values.map((value) => {
      return value.number;
    })
  );

  return [...numbers].sort((one, other) => {
    return one - other;
  });
};

/** The enum a field names, a singular one's, an item's or a map value's. */
export const enumOfField = (field: DescField): DescEnum | undefined => {
  return field.fieldKind === 'enum' ||
    (field.fieldKind === 'list' && field.listKind === 'enum') ||
    (field.fieldKind === 'map' && field.mapKind === 'enum')
    ? field.enum
    : undefined;
};

/** The message a field holds, a singular one's, an item's or a map value's. */
export const messageOfField = (field: DescField): DescMessage | undefined => {
  return field.fieldKind === 'message' ||
    (field.fieldKind === 'list' && field.listKind === 'message') ||
    (field.fieldKind === 'map' && field.mapKind === 'message')
    ? field.message
    : undefined;
};
