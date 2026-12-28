// ── Generated code ────────────────────────────────────────────────────────────

// The contract between generated code and this runtime, as a counter: a generated file names the
// highest it needs, and a runtime too old for it lacks the constant, so the file fails its
// type-check and its load. gRPC-Go's `SupportPackageIsVersion` counts the same way.

// constants

/**
 * A server transport's option `procedures`, the addresses it takes, which a generated
 * `bead_served.ts` gives each transport of a server, by the key `beadc.yaml` names it (decision
 * 0048).
 *
 * @example
 * import { GENERATED_CODE_SUPPORTS_VERSION_8 } from '@francisdesjardins/bead/service';
 *
 * // oxlint-disable-next-line typescript/no-meaningless-void-operator
 * void GENERATED_CODE_SUPPORTS_VERSION_8;
 */
export const GENERATED_CODE_SUPPORTS_VERSION_8 = true;

/**
 * What a generated service file and a generated `bead_wiring.ts` need. Of `./service`: the
 * descriptors, a request's rules judged by `validate` among them, the catalogue, the payload codecs
 * and the service layer, whose calls take their payload and their options together, whose server has
 * no session type and names its connections by `to`, `toEach` and `toOthers`, and `definersOf`,
 * which types a resolver by its procedure. Of `./proto`: a schema's codec and what a request's
 * validator is made of. For a wiring: the transports' factories, a server transport's `createServer`
 * and `WebSocketServer` both left out, a broker participant's `client` and `server`, and a client
 * whose dispose disposes its transport after its router. The counter moves only when generated code
 * needs what the runtime did not have. Before 1.0.0, an older constant goes once this runtime lacks
 * what the code that names it needs; from 1.0.0, it stays for the whole major.
 *
 * @example
 * import { GENERATED_CODE_SUPPORTS_VERSION_11 } from '@francisdesjardins/bead/service';
 *
 * // oxlint-disable-next-line typescript/no-meaningless-void-operator
 * void GENERATED_CODE_SUPPORTS_VERSION_11;
 */
export const GENERATED_CODE_SUPPORTS_VERSION_11 = true;

/** Generated code can connect a client over its own transport. */
export const GENERATED_CODE_SUPPORTS_VERSION_12 = true;

/**
 * What a generated service file needs where a procedure it writes holds an admission of several
 * rules: all of {@link GENERATED_CODE_SUPPORTS_VERSION_11}, and a descriptor's `allOf`.
 *
 * @example
 * import { GENERATED_CODE_SUPPORTS_VERSION_13 } from '@francisdesjardins/bead/service';
 *
 * // oxlint-disable-next-line typescript/no-meaningless-void-operator
 * void GENERATED_CODE_SUPPORTS_VERSION_13;
 */
export const GENERATED_CODE_SUPPORTS_VERSION_13 = true;

/**
 * What a generated `bead_wiring.ts` needs beyond the contract 12: `./service`'s `reporterOf` and
 * `attachReporter`, which give the wiring's `report` what each of its parts reports (decision 0058).
 *
 * @example
 * import { GENERATED_CODE_SUPPORTS_VERSION_14 } from '@francisdesjardins/bead/service';
 *
 * // oxlint-disable-next-line typescript/no-meaningless-void-operator
 * void GENERATED_CODE_SUPPORTS_VERSION_14;
 */
export const GENERATED_CODE_SUPPORTS_VERSION_14 = true;
