# Browser playbook: platform apps and account connection

For an AI agent with browser control (Claude in Chrome, the Claude desktop browser, computer use, Playwright or similar), running **on the owner's own computer**.

**Why the owner's computer?** Platform consoles need the owner's logged-in session, 2FA and a residential IP. Meta, X and Reddit often block or challenge datacenter and headless browsers. A remote server can do everything else: once these steps are done, every secret lives in Cloudflare.

This playbook covers the only two steps that need a human browser:

- **Part A: create each platform's developer app**, then save its keys in Cloudflare (once per platform).
- **Part B: connect accounts** through OAuth (once per account, and again if a token is revoked).

---

## Ground rules for the agent

1. **The owner types credentials.** Never ask for, type or store a platform password, 2FA code or recovery code. At any login screen, hand over to the owner.
2. **Secrets go straight from browser to browser.** Copy an app secret from the platform console directly into the Cloudflare dashboard (Part A, step 4). Never echo it in chat, write it to a file or put it in a command line.
3. **Stop at every handoff point**, marked ✋ below. Tell the owner exactly what to do, then wait until they say they're done. The owner also handles CAPTCHAs, identity or business verification, payment pages, and accepting developer terms.
4. **Verify by outcome, not by screen.** Platform UIs change often, so menu names below are hints. Each step ends with a ✅ check that proves it worked. If the check fails, stop and describe what you see.
5. **One platform at a time.** Finish its ✅ check before starting the next.

### Inputs the agent needs

| Input | Example | Where it comes from |
|---|---|---|
| `WORKER` | `https://postizez.acme.workers.dev` | `postizez status` on the admin machine (`url`) |
| Cloudflare account | Already logged in at dash.cloudflare.com | ✋ The owner logs in |
| Which platforms | `facebook`, `instagram`, `x`, `reddit` | The owner |

The redirect URL for a platform is always `WORKER + /integrations/social/<platform>`.

---

## Part A: create the developer apps

### A1. Meta (Facebook + Instagram: one app covers both)

**Before starting:** the owner must be an admin of each Facebook Page. Each Instagram account must be a Business or Creator account and linked to a Page.

1. Open https://developers.facebook.com/apps. ✋ If it asks the owner to log in or register as a developer, hand over.
2. **Create an app.** Choose the option for business use, or the Facebook Login use case ("Authenticate and request data from users"). Name it something like `postizEZ – <brand>`. ✋ If it asks to pick or create a Business portfolio, let the owner choose.
3. **Add Facebook Login** (it may be called "Facebook Login for Business"). In its settings, find **Valid OAuth Redirect URIs** and add both:
   - `WORKER/integrations/social/facebook`
   - `WORKER/integrations/social/instagram`

   Save.
4. **Request these permissions.** In development mode they work at once for the app's admins:
   - Facebook: `pages_show_list`, `business_management`, `pages_manage_posts`, `pages_manage_engagement`, `pages_read_engagement`, `read_insights`
   - Instagram: `instagram_basic`, `instagram_content_publish`, `instagram_manage_comments`, `instagram_manage_insights`, `pages_show_list`, `pages_read_engagement`, `business_management`
5. **Leave the app in Development mode.** That's enough for posting to the owner's own Pages. Don't submit for App Review unless the owner asks.
6. **Open App settings → Basic** and copy the **App ID** and **App Secret**. ✋ Revealing the secret may ask for the owner's password again.
7. **Save them in Cloudflare.** See [Save keys in Cloudflare](#save-keys-in-cloudflare) with `FACEBOOK_APP_ID` and `FACEBOOK_APP_SECRET`.

✅ **Check:** `postizez status` (or the `get_status` tool) shows `appConfigured: true` for facebook and instagram.

### A2. X

1. Open https://developer.x.com/en/portal/dashboard. ✋ If the owner needs to log in or sign up for a developer account, hand over.
2. Create a Project and an App, or use the default app the free tier creates.
3. In the app, open **User authentication settings → Set up**:
   - App permissions: **Read and write**
   - Type of app: **Web App** (confidential client)
   - Callback URI: `WORKER/integrations/social/x`
   - Website URL: `WORKER`

   Save.
4. Under **Keys and tokens → Consumer Keys**, copy the **API Key** and **API Key Secret**. Regenerating them invalidates the old ones, so ✋ confirm with the owner first.
5. Save them in Cloudflare as `X_API_KEY` and `X_API_SECRET`.

✅ **Check:** `get_status` shows `appConfigured: true` for x.

### A3. Reddit

1. Open https://www.reddit.com/prefs/apps. ✋ Hand over if the owner needs to log in.
2. Click **create another app…**:
   - Type: **web app**
   - Name: `postizEZ`
   - Redirect URI: `WORKER/integrations/social/reddit`
3. Click **create app**. The client ID is the short string under the app name, and the secret is labelled **secret**.
4. Save them in Cloudflare as `REDDIT_CLIENT_ID` and `REDDIT_CLIENT_SECRET`.

✅ **Check:** `get_status` shows `appConfigured: true` for reddit.

### Save keys in Cloudflare

1. Open https://dash.cloudflare.com → **Workers & Pages** → the `postizez` Worker → **Settings** → **Variables and Secrets**. ✋ Hand over if the owner needs to log in.
2. For each key, click **Add**, choose type **Secret**, use the exact name (e.g. `FACEBOOK_APP_SECRET`), and paste the value. Then click **Deploy** (or Save).
3. Alternatively, on the admin machine, export the keys and re-run `postizez setup`. It saves them as Worker secrets for you.

The new value takes effect on the next request, with no redeploy of code needed.

---

## Part B: connect accounts

Connecting uses **one-time links**, so the browser never needs a postizEZ token.

1. **Get a link.** An admin client makes one, typically the agent on the server: the `connect_account` tool with `{platform: "facebook"}`, or `postizez connect facebook`. The link is valid for 30 minutes, once.
2. **Open the link in the owner's browser.** A remote agent sends it to the owner; a local browser agent opens it itself. It goes straight to the platform's consent screen.
3. ✋ **The owner logs in, if needed, and approves.** On Meta, the owner must tick every Page and Instagram account postizEZ should manage. Unticked ones won't appear later.
4. **Facebook and Instagram** return to a **Choose an account** page. Click **Use this** on the right Page or Instagram account. To connect several, get one link per account.
5. The page says **Connected**, and the tab can be closed.

✅ **Check:** `list_accounts` (from any client) includes the new account, e.g. `facebook:1234567890`.

### Common failures

| What you see | What to do |
|---|---|
| "URL blocked" or a redirect URI error | The redirect URL in the platform app doesn't exactly match `WORKER/integrations/social/<platform>`. Fix it in Part A |
| "This connect link expired or was already used" | Get a new link (step 1). Links and OAuth state are single-use |
| Meta: no Pages listed | The owner didn't tick the Page on the consent screen, isn't a Page admin, or (for Instagram) the account isn't linked to a Page |
| Missing permissions error after login | Add the missing permission (A1 step 4), then connect again and approve all permissions |

---

## Handoff message template

When stopping for the owner, say exactly what to do and how you'll know it's done. For example:

> ✋ **Your turn.** Meta wants you to log in to developers.facebook.com in the open tab. Log in (and do 2FA if asked), then tell me "done". I'll continue with creating the app. I won't see or store your password.
