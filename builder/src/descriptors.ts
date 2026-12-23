// ── Descriptors ───────────────────────────────────────────────────────────────

// What beadc reads of a protobuf descriptor alike in the front end and in every target: a message a
// lookup finds, its name in its package, its field by its number and its oneof by its name, the enum
// or the message a field holds, a singular one's, an item's or a map value's, its type as a blueprint
// writes it, and an enum's numbers. This module imports types alone.

// dependencies

import type { DescEnum, DescField, DescMessage, DescOneof } from '@bufbuild/protobuf';

import type { FieldType, IFieldRulesEntry, ScalarName } from './model/blueprint.ts';

// constants

// the scalars by their numbers in descriptor.proto's FieldDescriptorProto.Type
const SCALAR_NAMES: Readonly<Record<number, ScalarName>> = Object.freeze({
  1: 'double',
  2: 'float',
  3: 'int64',
  4: 'uint64',
  5: 'int32',
  6: 'fixed64',
  7: 'fixed32',
  8: 'bool',
  9: 'string',
  12: 'bytes',
  13: 'uint32',
  15: 'sfixed32',
  16: 'sfixed64',
  17: 'sint32',
  18: 'sint64',
});

/** `google/protobuf/wrappers.proto`'s messages, by the scalar each wraps (T10). */
export const WRAPPERS: Readonly<Record<string, ScalarName>> = Object.freeze({
  'google.protobuf.DoubleValue': 'double',
  'google.protobuf.FloatValue': 'float',
  'google.protobuf.Int64Value': 'int64',
  'google.protobuf.UInt64Value': 'uint64',
  'google.protobuf.Int32Value': 'int32',
  'google.protobuf.UInt32Value': 'uint32',
  'google.protobuf.BoolValue': 'bool',
  'google.protobuf.StringValue': 'string',
  'google.protobuf.BytesValue': 'bytes',
});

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

/** A field's type as a blueprint writes it, and its label and its key where it is no singular one. */
export const fieldTypeOf = (
  field: DescField
): { readonly type: FieldType; readonly label?: 'repeated' | 'map'; readonly key?: ScalarName } => {
  // * a wrapper is its scalar where it stands alone, as both libraries unbox it there; an item's or
  // a map value's stays its message, whose rules VALIDATE_RULE_UNSUPPORTED refuses
  const messageType = (message: DescMessage, alone: boolean): FieldType => {
    const wrapped = WRAPPERS[message.typeName];

    return wrapped === undefined || !alone ? { message: message.typeName } : { wrapper: wrapped };
  };

  switch (field.fieldKind) {
    case 'scalar': {
      return { type: { scalar: SCALAR_NAMES[field.scalar] ?? 'bytes' } };
    }
    case 'enum': {
      return { type: { enum: field.enum.typeName } };
    }
    case 'message': {
      return { type: messageType(field.message, true) };
    }
    case 'list': {
      switch (field.listKind) {
        case 'scalar': {
          return { type: { scalar: SCALAR_NAMES[field.scalar] ?? 'bytes' }, label: 'repeated' };
        }
        case 'enum': {
          return { type: { enum: field.enum.typeName }, label: 'repeated' };
        }
        case 'message': {
          return { type: messageType(field.message, false), label: 'repeated' };
        }
      }
    }
    // falls through: every list kind returns above
    case 'map': {
      const key = SCALAR_NAMES[field.mapKey] ?? 'string';

      switch (field.mapKind) {
        case 'scalar': {
          return {
            type: { scalar: SCALAR_NAMES[field.scalar] ?? 'bytes' },
            label: 'map',
            key,
          };
        }
        case 'enum': {
          return { type: { enum: field.enum.typeName }, label: 'map', key };
        }
        case 'message': {
          return { type: messageType(field.message, false), label: 'map', key };
        }
      }
    }
  }
};
