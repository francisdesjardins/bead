import { GenericError } from '../transport/errors';

// definition

/**
 * What an adapter fails a subscription or a publication with that its broker refused by its own
 * word, as its call's failure and before it tells that link lost: its participant then tells the
 * refusal from what a loss failed, though its broker ends the link behind it (spec 15.21, 15.24).
 * Where the refusal is the end of the link, that end is its `cause`, one error for every subscription
 * it refused, and a server reports it once.
 *
 * @example
 * throw new BrokerDeniedError('the broker refused the subscription to bead/s/admin: 0x87');
 */
export class BrokerDeniedError extends GenericError {
  public override readonly name: string = 'BrokerDeniedError';
}
