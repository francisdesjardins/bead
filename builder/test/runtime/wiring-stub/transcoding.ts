// ── The transcoding module, stood in for the wiring ───────────────────────────

// What the goldens' wired output's route table imports at run time: each route as given, and an HTTP
// client that calls nothing.

// definition

export const GENERATED_CODE_SUPPORTS_VERSION_5 = true;

export const routeOf = <Init>(init: Init): Init => {
  return init;
};

export const createHTTPCaller = (): object => {
  return {};
};

export const httpRequesterOf = (): (() => void) => {
  return () => {
    // the TypeScript side's to call
  };
};

export const httpSubscriberOf = (): (() => void) => {
  return () => {
    // the TypeScript side's to subscribe
  };
};
