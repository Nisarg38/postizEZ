interface Env {
  BUCKET: R2Bucket;
  /** Optional root credential (admin). Prefer client tokens from `postizez setup`. */
  ADMIN_TOKEN?: string;
  PUBLIC_URL?: string;
  /** Where this deployment's source code is (AGPL §13); defaults to the postizEZ repo */
  SOURCE_URL?: string;
  /** Days to keep uploaded media no queued post uses (default 30; 0 keeps it forever) */
  MEDIA_RETENTION_DAYS?: string;
  /** Posts the cron starts per minute (default 3) */
  MAX_POSTS_PER_RUN?: string;
  FACEBOOK_APP_ID?: string;
  FACEBOOK_APP_SECRET?: string;
  X_API_KEY?: string;
  X_API_SECRET?: string;
  REDDIT_CLIENT_ID?: string;
  REDDIT_CLIENT_SECRET?: string;
}
