import type { IntegrationDeclaration } from "../types.js";

export const twitterIntegration: IntegrationDeclaration = {
  id: "twitter",
  name: "X",
  icon: "𝕏",
  description: "Read posts and look up profiles on X. Posting needs sign-in, which LAX can't do yet",
  category: "media",
  authType: "bearer_token",
  authInstructions: "1. Go to developer.x.com\n2. Sign up for a developer account\n3. Create a Project and App\n4. Under Keys and tokens, generate the Bearer Token and copy it\n\nThis token reads only. X charges for API reads: if Test says X refused this read, your X API plan doesn't include it.",
  baseUrl: "https://api.x.com/2",
  docsUrl: "https://developer.x.com/en/docs/x-api",
  credentials: [{ name: "TWITTER_BEARER_TOKEN" }],
  scopes: ["tweet.read", "users.read"],
  endpoints: [
    { name: "Post", method: "POST", path: "/tweets", description: "Create a new post", authScope: "user", params: { text: { type: "string", required: true, description: "Post text (280 char limit)" } } },
    { name: "Get User Posts", method: "GET", path: "/users/{id}/tweets", description: "Get posts by user ID", params: { max_results: { type: "number", description: "Max posts (5-100)" } } },
    { name: "Search Posts", method: "GET", path: "/tweets/search/recent", description: "Search recent posts", params: { query: { type: "string", required: true, description: "Search query" }, max_results: { type: "number", description: "Max results (10-100)" } } },
    { name: "Get User By Username", method: "GET", path: "/users/by/username/{username}", description: "Look up user by handle" },
    { name: "Get Me", method: "GET", path: "/users/me", description: "Get authenticated user info", authScope: "user" },
  ],
  headers: {},
  auth: { type: "header", header: "Authorization", value: "Bearer {{TWITTER_BEARER_TOKEN}}" },
  check: { path: "/users/by/username/XDevelopers" },
  enabled: true,
  installed: false,
  builtin: true,
};
