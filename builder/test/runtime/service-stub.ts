// ── The service layer, stood in for ───────────────────────────────────────────

// What a generated file imports of the service layer at run time, each a stand-in that hands back
// what it is given, so that the builder's tests load a generated file and call its descriptors'
// validators with no runtime's install: the layer itself is the TypeScript side's to test.

// definition

export const GENERATED_CODE_SUPPORTS_VERSION_11 = true;

export const PAYLOAD_CODECS = Object.freeze({ raw: {}, text: {}, json: {} });

export const requestOf = <Init>(init: Init): Init => {
  return init;
};

export const commandOf = <Init>(init: Init): Init => {
  return init;
};

export const failuresOf = <Codes>(_serviceId: number, codes: Codes): Codes => {
  return codes;
};

/** Each definer gives its resolver back, as the layer's do. */
export const resolversOf = (): ((procedures: object) => object) => {
  return (procedures) => {
    return Object.fromEntries(
      Object.keys(procedures).map((name) => {
        return [
          name,
          (resolver: unknown): unknown => {
            return resolver;
          },
        ];
      })
    );
  };
};

export const createServiceServer = (): object => {
  return {};
};

export const createServiceClient = (): object => {
  return {};
};
