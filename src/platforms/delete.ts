// Deleting a published post. Postiz's providers have no delete, so this lives
// in our layer: one platform API call each, using the token Postiz connected.
import { TwitterApi } from 'twitter-api-v2';
import type { Account } from '../storage';

const GRAPH = 'https://graph.facebook.com/v25.0';

export async function deletePublished(account: Account, postId: string, env: Env) {
  switch (account.platform) {
    case 'facebook': {
      const res = await fetch(`${GRAPH}/${postId}?access_token=${encodeURIComponent(account.token)}`, { method: 'DELETE' });
      const body: any = await res.json().catch(() => ({}));
      if (!res.ok || body.success !== true) throw new Error(`Facebook refused the delete: ${body?.error?.message || res.status}`);
      return;
    }
    case 'instagram':
      // The Instagram Graph API has no delete for feed posts published this way.
      throw new Error("Instagram's API doesn't allow deleting posts. Delete it in the Instagram app.");
    case 'x': {
      const [accessToken, accessSecret] = account.token.split(':');
      const client = new TwitterApi({ appKey: env.X_API_KEY!, appSecret: env.X_API_SECRET!, accessToken, accessSecret });
      for (const id of postId.split(',').filter(Boolean)) {
        const r = await client.v2.deleteTweet(id);
        if (!r.data?.deleted) throw new Error(`X did not delete ${id}`);
      }
      return;
    }
    case 'reddit': {
      // One post per subreddit; Postiz joins their ids with commas.
      for (const id of postId.split(',').filter(Boolean)) {
        const res = await fetch('https://oauth.reddit.com/api/del', {
          method: 'POST',
          headers: { authorization: `Bearer ${account.token}`, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ id: id.startsWith('t3_') ? id : `t3_${id}` }),
        });
        if (!res.ok) throw new Error(`Reddit refused the delete of ${id}: HTTP ${res.status}`);
      }
      return;
    }
    default:
      throw new Error(`deleting is not supported for ${account.platform}`);
  }
}
