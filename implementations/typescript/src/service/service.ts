// ── Service ───────────────────────────────────────────────────────────────────

// The entry generated code imports, alone of Bead's: the service layer, the descriptors, the
// definers, the failure catalogue, the payload codecs, a request's violations and the contract with
// generated code (decisions 0018, 0035).

export { definersOf } from './definers';
export type { ServiceDefiners } from './definers';
export { commandOf, requestOf } from './descriptors';
export type {
  AdmissionRule,
  AnsweredName,
  CommandDescriptor,
  CommandName,
  FailureNameOf,
  GivenOf,
  HookName,
  IAdmissionHook,
  IDescriptorInit,
  IRequestInit,
  IServiceDescriptor,
  ListedAdmissionRule,
  NotifyingName,
  RequestDescriptor,
  ServiceProcedures,
  ValueOf,
} from './descriptors';
export { failuresOf } from './failures';
export type { IFailureCatalogue, IListedFailure, IListedFailureError } from './failures';
export {
  GENERATED_CODE_SUPPORTS_VERSION_8,
  GENERATED_CODE_SUPPORTS_VERSION_11,
  GENERATED_CODE_SUPPORTS_VERSION_12,
  GENERATED_CODE_SUPPORTS_VERSION_13,
  GENERATED_CODE_SUPPORTS_VERSION_14,
} from './generated-code';
export { createServiceClient } from './client';
export type { IServiceClient, IServiceClientOptions, ServiceCommandResolvers } from './client';
export { createServiceServer } from './server';
export type {
  IJudgingOptions,
  IServiceConnection,
  IServiceConnections,
  IServiceOutbound,
  IServiceResponse,
  IServiceServer,
  ServiceCommands,
  ServiceNotifiers,
  ServiceResolverCallback,
  ServiceResolvers,
  ServiceServerOptions,
} from './server';
export { PAYLOAD_CODECS, payloadCodecOf } from '../envelope/payloads';
export { detailBoundOf, violationsDetailOf, violationsOf, wordsOf } from '../failures/violations';
export type {
  IJudged,
  IReadViolations,
  IValidateOptions,
  IViolation,
} from '../failures/violations';
export type { IPayloadCodec, JsonValue } from '../envelope/payloads';
export { ProcedureKind } from '../envelope/constants';
export { FailureError } from '../failures/errors';
export { errorLineOf } from '../failures/error-line';
export { attachReporter, reporterOf } from '../failures/reports';
export type { IPartReport } from '../failures/reports';
export { escapedOf } from '../failures/escaped';
export { ProgrammerError } from '../transport/errors';
export type {
  AdmissionFailure,
  IAdmissionRequest,
  IApplicationFailure,
  ICallSession,
  ICommand,
  ICommandOptions,
  INotification,
  INotificationRegistration,
  INotifier,
  INotifyOptions,
  IProcedure,
  IRegistrationOptions,
  IRequest,
  IRequestProps,
  ISubscriber,
} from '../router/types';
