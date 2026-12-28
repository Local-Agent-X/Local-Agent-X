import { SIGN_IN_RELAY } from "../signin-relay.js";
import type { IntegrationDeclaration } from "../types.js";

// A Facebook Page the user manages, through their own Meta app (LAX has none:
// a shared app needs Meta's App Review for every permission, while an app's
// own admin gets them all on their own Pages). Facebook accepts only an https
// redirect, so the app registers the agentxos sign-in relay
// (integrations/signin-relay.ts).
//
// The sign-in leaves a Page token that never expires (integrations/
// meta-sign-in.ts): the agent acts as the Page, so `/me` is the Page and a
// Page token never passes through the agent's results. The user picks the
// Page in Facebook's own dialog; with several, the first is used.
export const facebookIntegration: IntegrationDeclaration = {
  id: "facebook",
  name: "Facebook",
  icon: "📘",
  description: "Your Facebook Page: read its posts and insights, and post to it",
  category: "media",
  authType: "oauth2",
  authInstructions: [
    "Facebook signs in through your own Meta app (it takes a few minutes, once):",
    "1. Go to developers.facebook.com, open My Apps, and create an app. When asked what it's for, choose managing a Page (\"Manage everything on your Page\")",
    "2. In the app's Facebook Login settings, turn on Client OAuth login and Web OAuth login, and add this to Valid OAuth Redirect URIs:",
    `   ${SIGN_IN_RELAY}`,
    "3. In App settings, then Basic, copy the App ID and the App secret",
    "4. Open Use your own Facebook app below, paste both, then Sign in with Facebook. In Facebook's dialog, choose the one Page your agent should manage",
    "",
    "Leave the app in development mode: as its admin you can grant it everything on your own Pages, and no one else can sign in to it.",
  ].join("\n"),
  baseUrl: "https://graph.facebook.com/v27.0",
  // An ad account's campaigns, ad sets and ads spend its budget. One that is
  // there is started, given more to spend or copied by its id alone, where the
  // address says nothing of what it is (Marketing API, campaign and ad set).
  moneyWrites: {
    calls: ["POST /**/act_*/campaigns", "POST /**/act_*/adsets", "POST /**/act_*/ads", "POST /**/act_*/async_batch_requests", "POST /**/act_*/asyncadrequestsets"],
    params: {
      at: ["POST /", "POST /*", "POST /*/*"],
      spend: { status: ["ACTIVE"], status_option: ["ACTIVE", "INHERITED_FROM_SOURCE"], daily_budget: "any", lifetime_budget: "any", spend_cap: "any" },
    },
    method: "method",
    batch: "batch",
  },
  docsUrl: "https://developers.facebook.com/docs/pages-api",
  credentials: [],
  endpoints: [
    { name: "Get Page", method: "GET", path: "/me", description: "The Page your agent acts as", params: { fields: { type: "string", description: "e.g. id,name,link,fan_count,followers_count" } } },
    { name: "Get Page Posts", method: "GET", path: "/me/posts", description: "The Page's posts, newest first", params: { fields: { type: "string", description: "e.g. id,message,created_time,permalink_url" }, limit: { type: "number", description: "Number of posts" } } },
    { name: "Post to Page", method: "POST", path: "/me/feed", description: "Publish a post on the Page", params: { message: { type: "string", required: true, description: "Post text" }, link: { type: "string", description: "URL to share" } } },
    { name: "Post Photo", method: "POST", path: "/me/photos", description: "Publish a photo from a public URL", params: { url: { type: "string", required: true, description: "Public image URL" }, caption: { type: "string", description: "Caption" } } },
    { name: "Get Post Insights", method: "GET", path: "/{post_id}/insights", description: "Views, viewers and clicks for one of the Page's posts; metric is required, e.g. ?metric=post_media_view,post_total_media_view_unique,post_clicks", params: { metric: { type: "string", required: true, description: "Comma-separated, e.g. post_media_view,post_total_media_view_unique,post_clicks" } } },
    { name: "Get Comments", method: "GET", path: "/{post_id}/comments", description: "Comments on one of the Page's posts", scopeOption: "comments" },
    { name: "Reply to Comment", method: "POST", path: "/{comment_id}/comments", description: "Reply to a comment as the Page", scopeOption: "comments", params: { message: { type: "string", required: true, description: "Reply text" } } },
  ],
  headers: {},
  auth: {
    type: "oauth",
    authorizeUrl: "https://www.facebook.com/v27.0/dialog/oauth",
    tokenUrl: "https://graph.facebook.com/v27.0/oauth/access_token",
    clientId: "FACEBOOK_APP_ID",
    clientSecret: "FACEBOOK_APP_SECRET",
    refreshToken: "FACEBOOK_USER_TOKEN",
    accessToken: "FACEBOOK_PAGE_TOKEN",
    // Each Page permission needs the ones before it (Meta's permissions reference).
    scopes: ["pages_show_list", "pages_read_engagement", "pages_manage_posts", "read_insights"],
    options: [
      { id: "comments", label: "Read and reply to comments on the Page", scopes: ["pages_read_user_content", "pages_manage_engagement"] },
    ],
    // Without it, Facebook's dialog never asks again for access the user once
    // declined (Meta's manual login flow, "Re-asking for Declined Permissions").
    authorizeParams: { auth_type: "rerequest" },
    relay: {},
    pkce: false,
    tokenMethod: "GET",
    lasting: "facebook-page",
  },
  check: { path: "/me", query: "fields=name" },
  enabled: true,
  installed: false,
  builtin: true,
};
