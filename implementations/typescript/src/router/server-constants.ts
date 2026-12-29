// constants

export const CONNECTION_INACTIVITY_TIMEOUT_CHANGED_EVENT = 'connectionInactivityTimeoutChanged';
export const CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT = 'connectionInactivityTimeoutReached';
/** The detail of the failure of a subscription its connection's session ends. */
export const CONNECTION_SESSION_ENDED = "its connection's session ended";
export const CREATED_EVENT = 'created';
export const DATA_CHANGED_EVENT = 'dataChanged';
export const DELETED_EVENT = 'deleted';
export const LAST_ACTIVITY_CHANGED_EVENT = 'lastActivityChanged';
export const SESSION_INACTIVITY_TIMEOUT_CHANGED_EVENT = 'sessionInactivityTimeoutChanged';
export const SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT = 'sessionInactivityTimeoutReached';
export const UPDATED_EVENT = 'updated';

/**
 * The key of a server's router's port: a function its server calls, giving what the router's
 * disposes threw first. No entry of the package exports it.
 *
 * @internal
 */
export const DISPOSE_FAILURE: unique symbol = Symbol('bead.dispose-failure');

/**
 * The key of a session manager's port: a function its server calls, giving it where to report what
 * a listener of its events throws. No entry of the package exports it.
 *
 * @internal
 */
export const REPORT_TO: unique symbol = Symbol('bead.report-to');

/**
 * The key of the functions by which a router tells its server, and that server its session manager,
 * whether a connection authenticated. No entry of the package exports it.
 *
 * @internal
 */
export const HAS_AUTHENTICATED: unique symbol = Symbol('bead.has-authenticated');

/**
 * Where a server's router registers and declares what a service offers, all or none: the package's
 * own, which `IRouterServer` leaves optional.
 *
 * @internal
 */
export const TOGETHER: unique symbol = Symbol('bead.together');

/**
 * The key of the function by which a session manager gives its server a session's data for
 * notifications' filters. No entry of the package exports it.
 *
 * @internal
 */
export const FILTERED_DATA_OF: unique symbol = Symbol('bead.filtered-data-of');

/**
 * The key of the function by which a session manager tells its server whether a listener hears its
 * sessions' activity. No entry of the package exports it.
 *
 * @internal
 */
export const IS_ACTIVITY_HEARD: unique symbol = Symbol('bead.is-activity-heard');

/**
 * The key of the option by which a server gives its router the session the message being taken came
 * in. No entry of the package exports it.
 *
 * @internal
 */
export const SESSION_CAME_IN: unique symbol = Symbol('bead.session-came-in');

/**
 * The key of the option by which a server tells its router whether the connection's session a call
 * runs in ended. No entry of the package exports it.
 *
 * @internal
 */
export const HAS_SESSION_ENDED: unique symbol = Symbol('bead.has-session-ended');

/**
 * The key of the option by which a server gives its router the telling they share, so what its
 * sessions tell of a message and of a close runs within it. No entry of the package exports it.
 *
 * @internal
 */
export const TELLING: unique symbol = Symbol('bead.telling');

/**
 * The key of the option by which a server gives its router a connection's own session, for its
 * notifications' filters. No entry of the package exports it.
 *
 * @internal
 */
export const CONNECTION_SESSION_OF: unique symbol = Symbol('bead.connection-session-of');

// types

export type CONNECTION_INACTIVITY_TIMEOUT_CHANGED_EVENT =
  typeof CONNECTION_INACTIVITY_TIMEOUT_CHANGED_EVENT;
export type CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT =
  typeof CONNECTION_INACTIVITY_TIMEOUT_REACHED_EVENT;
export type CREATED_EVENT = typeof CREATED_EVENT;
export type DATA_CHANGED_EVENT = typeof DATA_CHANGED_EVENT;
export type DELETED_EVENT = typeof DELETED_EVENT;
export type LAST_ACTIVITY_CHANGED_EVENT = typeof LAST_ACTIVITY_CHANGED_EVENT;
export type SESSION_INACTIVITY_TIMEOUT_CHANGED_EVENT =
  typeof SESSION_INACTIVITY_TIMEOUT_CHANGED_EVENT;
export type SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT =
  typeof SESSION_INACTIVITY_TIMEOUT_REACHED_EVENT;
export type UPDATED_EVENT = typeof UPDATED_EVENT;
