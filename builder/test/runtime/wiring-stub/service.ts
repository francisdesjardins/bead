// ── The service layer, stood in for the wiring ────────────────────────────────

// What the goldens' wired output imports of the service layer at run time: the service stand-ins
// the validators' tests use, each contract the wiring names, and a server and a client class whose
// registrations and offer take anything and do nothing.

// definition

export * from '../service-stub.ts';

export const GENERATED_CODE_SUPPORTS_VERSION_8 = true;
export const GENERATED_CODE_SUPPORTS_VERSION_14 = true;

const nothing = (): void => {
  // the TypeScript side's to register
};

// the TypeScript side's to give a report by
export const attachReporter = nothing;
export const reporterOf = (): (() => void) => {
  return nothing;
};

export const createServiceServer = (): object => {
  return {
    notify: {},
    offer: nothing,
    on: nothing,
    proceduresWithoutResolver: [],
    to: nothing,
    toEach: nothing,
    toOthers: nothing,
  };
};

export const createServiceClient = (): object => {
  return { request: {}, notifications: {}, on: nothing };
};
