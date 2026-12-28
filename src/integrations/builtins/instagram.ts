import { SIGN_IN_RELAY } from "../signin-relay.js";
import type { IntegrationDeclaration } from "../types.js";

// An Instagram professional (business or creator) account, through the
// Instagram API with Instagram Login and the user's own Meta app: no Facebook
// Page needed, and an app used only for accounts its owner manages needs no
// App Review. Instagram accepts only an https redirect, so the app registers
// the agentxos sign-in relay (integrations/signin-relay.ts). The sign-in is a
// 60-day token LAX renews daily while it is used (integrations/meta-sign-in.ts).
export const instagramIntegration: IntegrationDeclaration = {
  id: "instagram",
  name: "Instagram",
  icon: "📷",
  description: "Your Instagram professional account: read your profile and posts, and publish",
  category: "media",
  authType: "oauth2",
  authInstructions: [
    "Instagram signs in through your own Meta app, with a professional (business or creator) account:",
    "1. Go to developers.facebook.com, open My Apps, and create an app. When asked what it's for, choose managing messages and content on Instagram",
    "2. Open Instagram, then API setup with Instagram login. Under Set up Instagram business login, add this as the redirect URL:",
    `   ${SIGN_IN_RELAY}`,
    "3. On the same page, copy the Instagram app ID and the Instagram app secret (not the Meta app's)",
    "4. While the app is in development mode, only accounts added to it can sign in: add your Instagram account on that page (or under App roles) first",
    "5. Open Use your own Instagram app below, paste both, then Sign in with Instagram",
  ].join("\n"),
  baseUrl: "https://graph.instagram.com/v27.0",
  moneyWrites: "none",
  docsUrl: "https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login",
  credentials: [],
  endpoints: [
    { name: "Get Profile", method: "GET", path: "/me", description: "Your account; user_id is the {ig_user_id} the other calls take", params: { fields: { type: "string", description: "e.g. user_id,username,account_type,followers_count,media_count" } } },
    { name: "Get Media", method: "GET", path: "/me/media", description: "Your posts, newest first", params: { fields: { type: "string", description: "e.g. id,caption,media_type,timestamp,permalink" } } },
    { name: "Create Media Container", method: "POST", path: "/{ig_user_id}/media", description: "Step 1 of publishing: a container for an image at a public URL", params: { image_url: { type: "string", required: true, description: "Public URL of a JPEG" }, caption: { type: "string", description: "Caption" } } },
    { name: "Publish Media", method: "POST", path: "/{ig_user_id}/media_publish", description: "Step 2: publish the container", params: { creation_id: { type: "string", required: true, description: "The container's id" } } },
    { name: "Get Comments", method: "GET", path: "/{media_id}/comments", description: "Comments on one of your posts", scopeOption: "comments" },
    { name: "Reply to Comment", method: "POST", path: "/{comment_id}/replies", description: "Reply to a comment", scopeOption: "comments", params: { message: { type: "string", required: true, description: "Reply text" } } },
  ],
  headers: {},
  auth: {
    type: "oauth",
    authorizeUrl: "https://www.instagram.com/oauth/authorize",
    tokenUrl: "https://api.instagram.com/oauth/access_token",
    clientId: "INSTAGRAM_APP_ID",
    clientSecret: "INSTAGRAM_APP_SECRET",
    refreshToken: "INSTAGRAM_LONG_LIVED_TOKEN",
    accessToken: "INSTAGRAM_ACCESS_TOKEN",
    scopes: ["instagram_business_basic", "instagram_business_content_publish"],
    options: [
      { id: "comments", label: "Read, reply to and hide comments", scopes: ["instagram_business_manage_comments"] },
    ],
    relay: {},
    pkce: false,
    lasting: "instagram",
    account: { path: "/me?fields=username", field: "username" },
  },
  check: { path: "/me", query: "fields=username" },
  enabled: true,
  installed: false,
  builtin: true,
};
