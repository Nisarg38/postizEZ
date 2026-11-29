// Postiz only imports Prisma *types* (Integration). postizEZ has no database;
// providers get a plain object with the few fields they read.
export type Integration = {
  id: string;
  internalId: string;
  name: string;
  picture: string | null;
  providerIdentifier: string;
  token: string;
  refreshToken: string | null;
  profile: string | null;
  additionalSettings: string | null;
  customInstanceDetails: string | null;
  [key: string]: any;
};
export {};
