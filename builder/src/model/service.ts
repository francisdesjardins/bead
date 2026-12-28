// ── Service ───────────────────────────────────────────────────────────────────

// What an output holds of a service, worked out once for every target and for `init`: its server and
// its client, each with the procedures the cut gives it, sorted by kind, and the server's hooks. A
// target writes these facts in its language and works none of them out again. Every list keeps the
// blueprint's order but the hooks, sorted by name.

// dependencies

import { hooksIn } from './admission.ts';
import type { IBinding, IDeprecation, IProcedureEntry, IServiceEntry } from './blueprint.ts';
import type { ICut } from './selection.ts';

// types

/** What a side of a service holds: some of its procedures, one at least. */
export interface IServiceSide {
  readonly held: readonly IProcedureEntry[];
  /** Whether it holds every procedure of the service. */
  readonly whole: boolean;
  /** The requests and the procedures that notify, which a server answers and a client calls. */
  readonly answered: readonly IProcedureEntry[];
  readonly notifying: readonly IProcedureEntry[];
  /** The commands, which a server calls and a client answers. */
  readonly commands: readonly IProcedureEntry[];
}

/** A hook of a service: its name, and the procedures it admits a call to. */
export interface IServiceHook {
  readonly name: string;
  readonly admitted: readonly IProcedureEntry[];
}

/** What the server of a service holds. */
export interface IServedSide extends IServiceSide {
  /** The hooks its procedures name, sorted by name. */
  readonly hooks: readonly IServiceHook[];
}

/** A service, with each side the output writes of it. */
export interface IServiceModel {
  readonly service: IServiceEntry;
  /** Its server; none where the output writes none, or gives it no procedure. */
  readonly server?: IServedSide;
  /** Its client, alike. */
  readonly client?: IServiceSide;
}

// helpers

const sideOf = (
  service: IServiceEntry,
  names: ReadonlySet<string> | undefined
): IServiceSide | undefined => {
  if (names === undefined || names.size === 0) {
    return undefined;
  }

  const held = service.procedures.filter((procedure) => {
    return names.has(procedure.procedureName);
  });

  return {
    held,
    whole: held.length === service.procedures.length,
    answered: held.filter((procedure) => {
      return procedure.procedureKind !== 'command';
    }),
    notifying: held.filter((procedure) => {
      return procedure.procedureKind === 'notifies';
    }),
    commands: held.filter((procedure) => {
      return procedure.procedureKind === 'command';
    }),
  };
};

const hooksOf = (held: readonly IProcedureEntry[]): IServiceHook[] => {
  const hooks = new Map<string, IProcedureEntry[]>();

  for (const procedure of held) {
    for (const hook of hooksIn(procedure.admission)) {
      hooks.set(hook, [...(hooks.get(hook) ?? []), procedure]);
    }
  }

  return [...hooks.keys()].sort().map((name) => {
    return { name, admitted: hooks.get(name) ?? [] };
  });
};

// definition

/** What `cut` holds of `service`: each side over the procedures it names. */
export const serviceModelOf = (
  service: IServiceEntry,
  cut: Pick<ICut, 'served' | 'called'>
): IServiceModel => {
  const server = sideOf(service, cut.served?.get(service.serviceName));
  const client = sideOf(service, cut.called?.get(service.serviceName));

  return {
    service,
    ...(server === undefined ? {} : { server: { ...server, hooks: hooksOf(server.held) } }),
    ...(client === undefined ? {} : { client }),
  };
};

/** A procedure's own deprecation, or its service's, which a blueprint written by hand may give alone. */
export const deprecationOf = (
  service: IServiceEntry,
  procedure: IProcedureEntry
): IDeprecation | undefined => {
  return procedure.deprecation ?? service.deprecation;
};

/** What `procedure` binds: its request, its result, and its notification where it has one. */
export const bindingsOf = (procedure: IProcedureEntry): readonly IBinding[] => {
  return [
    procedure.request,
    procedure.result,
    ...(procedure.notification === undefined ? [] : [procedure.notification]),
  ];
};

/** Whether `binding` binds a message, no native payload. */
export const isMessage = (
  binding: IBinding
): binding is IBinding & { readonly message: string } => {
  return binding.encoding === 'proto' && binding.message !== undefined;
};

/** Whether a procedure of `service` binds a message, which the target's generator of messages writes. */
export const bindsMessages = (service: IServiceEntry): boolean => {
  return service.procedures.some((procedure) => {
    return bindingsOf(procedure).some(isMessage);
  });
};
