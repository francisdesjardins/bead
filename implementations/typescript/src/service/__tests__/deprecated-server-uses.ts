// ── The server side's uses of what is deprecated ─────────────────────────────

// Each member the server side maps from a descriptor, used by a deprecated name and by its
// replacement's. A use the lint must flag carries the directive that silences it, and
// `deprecationsIn` lints the file apart, every directive bound to be used. Never run.

// dependencies

import { resolversOf } from '../definers';
import { createServiceServer, type ServiceResolvers } from '../service-server';
import { ArchiveProcedures, CONNECTION } from './fixtures';

// constants

/** A resolver of each procedure the server answers, by its key. */
export const ARCHIVE_RESOLVERS: ServiceResolvers<typeof ArchiveProcedures> = {
  fetch: (request, response) => {
    return response(request.payload);
  },
  // oxlint-disable-next-line typescript/no-deprecated -- a resolver's key, mapped from a deprecated descriptor
  fetchAll: (request, response) => {
    return response(request.payload);
  },
  follow: (request, response) => {
    return response(request.payload);
  },
  // oxlint-disable-next-line typescript/no-deprecated -- a resolver's key, of one that notifies
  watch: (request, response) => {
    return response(request.payload);
  },
};

// definition

/**
 * Each command and notifier of the archive's server side, by its name, whatever gives it, and each
 * of its definers.
 */
export const serverSideUses = (): readonly unknown[] => {
  const archive = createServiceServer(ArchiveProcedures);

  const one = archive.to(CONNECTION);
  const each = archive.toEach([CONNECTION]);
  const others = archive.toOthers(CONNECTION);
  const definers = resolversOf()(ArchiveProcedures);

  return [
    one.command.ping,
    // oxlint-disable-next-line typescript/no-deprecated -- a command, mapped from a deprecated descriptor
    one.command.poke,
    archive.notify.follow,
    // oxlint-disable-next-line typescript/no-deprecated -- a notifier, mapped from a deprecated descriptor
    archive.notify.watch,
    one.notify.follow,
    // oxlint-disable-next-line typescript/no-deprecated -- one connection's notifier, mapped alike
    one.notify.watch,
    each.notify.follow,
    // oxlint-disable-next-line typescript/no-deprecated -- a list's notifier, mapped alike
    each.notify.watch,
    others.notify.follow,
    // oxlint-disable-next-line typescript/no-deprecated -- the notifier of every connection but one, mapped alike
    others.notify.watch,
    definers.fetch,
    // oxlint-disable-next-line typescript/no-deprecated -- a definer, mapped from a deprecated descriptor
    definers.fetchAll,
    definers.ping,
    // oxlint-disable-next-line typescript/no-deprecated -- a command's definer, mapped alike
    definers.poke,
  ];
};
