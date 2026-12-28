import type { IntegrationDeclaration } from "../types.js";

// X reads with the app's Bearer token the user pastes, and posts as the user
// once they sign in (oauth-signin.ts), which replaces the pasted token with
// theirs. Posting is the default once signed in (the reason to sign in).
//
// Only the user's own app: X bills every call to the developer account that
// owns the app (pay per use since 2026, no free tier), so an app LAX shipped
// would bill LAX for its users' posts. A "Native App" has no secret (PKCE),
// and X matches the callback address exactly, port included, so the sign-in
// listens on the one port the instructions register.
export const twitterIntegration: IntegrationDeclaration = {
  id: "twitter",
  name: "X",
  icon: "𝕏",
  description: "Post on X, and read posts and profiles. Sign in to post; a Bearer token alone reads",
  category: "media",
  authType: "oauth2",
  authInstructions: [
    "1. Go to console.x.com, sign in and add credits under Billing: X charges your developer account for every post and read",
    "2. Create an app",
    "3. In the app's settings, under User authentication settings, press Set up: if it shows App permissions, choose Read and write; Type of App Native App; Callback URI http://127.0.0.1:43917/callback; Website URL any page of yours. Save",
    "4. Under Keys and tokens, copy the OAuth 2.0 Client ID (a Native App has no secret)",
    "5. Open Use your own X app below, paste the Client ID, then Sign in with X",
    "",
    "To read without signing in: under Keys and tokens, generate the Bearer Token and paste it with Set up.",
  ].join("\n"),
  baseUrl: "https://api.x.com/2",
  moneyWrites: "none",
  docsUrl: "https://docs.x.com/x-api",
  credentials: [{ name: "TWITTER_BEARER_TOKEN", description: "Bearer Token, to read without signing in" }],
  endpoints: [
    { name: "Post", method: "POST", path: "/tweets", description: "Post as you: { text }, with { media: { media_ids: [id] } } for an uploaded image", authScope: "user", params: { text: { type: "string", required: true, description: "Post text (280 characters)" }, media: { type: "object", description: "{ media_ids: [...] } from Upload Image" } } },
    { name: "Upload Image", method: "POST", path: "/media/upload", description: "Upload an image (up to 5 MB) to attach to a post: { media: base64, media_category: \"tweet_image\" }; the id is data.id", authScope: "user", params: { media: { type: "string", required: true, description: "The image, base64" }, media_category: { type: "string", required: true, description: "tweet_image" } } },
    { name: "Get User Posts", method: "GET", path: "/users/{id}/tweets", description: "Get posts by user ID", params: { max_results: { type: "number", description: "Max posts (5-100)" } } },
    { name: "Search Posts", method: "GET", path: "/tweets/search/recent", description: "Search recent posts", params: { query: { type: "string", required: true, description: "Search query" }, max_results: { type: "number", description: "Max results (10-100)" } } },
    { name: "Get User By Username", method: "GET", path: "/users/by/username/{username}", description: "Look up user by handle" },
    { name: "Get Me", method: "GET", path: "/users/me", description: "Your own profile", authScope: "user" },
  ],
  headers: {},
  auth: {
    type: "oauth",
    authorizeUrl: "https://x.com/i/oauth2/authorize",
    tokenUrl: "https://api.x.com/2/oauth2/token",
    revokeUrl: "https://api.x.com/2/oauth2/revoke",
    clientId: "TWITTER_OAUTH_CLIENT_ID",
    refreshToken: "TWITTER_REFRESH_TOKEN",
    accessToken: "TWITTER_ACCESS_TOKEN",
    // offline.access is what makes X hand out a refresh token.
    scopes: ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"],
    redirect: { port: 43917, path: "/callback" },
    account: { path: "/users/me", field: "data.username" },
    withoutSignIn: { type: "pasted", token: "TWITTER_BEARER_TOKEN" },
  },
  check: { path: "/users/by/username/XDevelopers" },
  enabled: true,
  installed: false,
  builtin: true,
};
