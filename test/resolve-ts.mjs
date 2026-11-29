// Lets the tests import src/*.ts, whose relative imports have no extension
// (the Worker bundler adds it). Node strips the types itself.
import { register } from 'node:module';

register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  try { return await next(spec, ctx); }
  catch (err) {
    if (spec.startsWith('.') && !/\\.\\w+$/.test(spec)) return next(spec + '.ts', ctx);
    throw err;
  }
}`)
);
