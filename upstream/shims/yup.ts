// The Mastodon provider imports `number` and `string` from yup but never calls
// them. A stub keeps yup (and its dependencies) out of the bundle.
const unused = (): never => {
  throw new Error('yup is not bundled in postizEZ');
};
export const number = unused;
export const string = unused;
