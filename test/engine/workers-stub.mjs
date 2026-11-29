// Stand-in for the runtime's `cloudflare:workers` module in Node tests.
export class WorkerEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
