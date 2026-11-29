// Postiz's error classes extend Temporal's ApplicationFailure. We keep the same
// shape (type / details / nonRetryable) so errors can be classified.
export class ApplicationFailure extends Error {
  constructor(
    message?: string,
    public readonly type?: string,
    public readonly nonRetryable = false,
    public readonly details: unknown[] = []
  ) {
    super(message);
    this.name = 'ApplicationFailure';
  }
}
// Outside a Temporal activity, Context.current() throws; Postiz's heartbeat
// helper already catches that and does nothing.
export const Context = {
  current(): never {
    throw new Error('not in a Temporal activity');
  },
};
