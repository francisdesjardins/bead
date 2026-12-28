import { GenericError } from '../transport/errors';

// definition

/**
 * What an adapter fails a subscription with that its broker refused by its own word, before it tells
 * the loss of that link: its participant tells it from what that loss failed (spec 15.21). Where the
 * refusal is the end of the link, that end is its `cause`, one for every subscription it refused.
 */
export class SubscriptionRefusalError extends GenericError {}
