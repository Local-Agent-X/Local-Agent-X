import type { IntegrationDeclaration } from "../types.js";
import { googleIntegration } from "./google.js";
import { githubIntegration } from "./github.js";
import { slackIntegration } from "./slack.js";
import { discordIntegration } from "./discord.js";
import { twitterIntegration } from "./twitter.js";
import { facebookIntegration } from "./facebook.js";
import { instagramIntegration } from "./instagram.js";
import { spotifyIntegration } from "./spotify.js";
import { ebayIntegration } from "./ebay.js";
import { notionIntegration } from "./notion.js";
import { emailIntegration } from "./email.js";
import {
  atlassianIntegration, cloudflareIntegration, gitlabIntegration, linearIntegration,
  netlifyIntegration, sentryIntegration, supabaseIntegration, vercelIntegration,
} from "./dev-tools.js";
import {
  airtableIntegration, asanaIntegration, calendlyIntegration, clickupIntegration,
  todoistIntegration, trelloIntegration,
} from "./work-tools.js";
import { postmarkIntegration, resendIntegration, sendgridIntegration, twilioIntegration } from "./send-tools.js";
import { shopifyIntegration, stripeIntegration } from "./commerce.js";
import { googleWorkspaceIntegration } from "./google-workspace.js";
import { microsoft365Integration } from "./microsoft-365.js";

export const BUILTIN_INTEGRATIONS: IntegrationDeclaration[] = [
  googleIntegration,
  githubIntegration,
  slackIntegration,
  discordIntegration,
  twitterIntegration,
  facebookIntegration,
  instagramIntegration,
  spotifyIntegration,
  ebayIntegration,
  notionIntegration,
  emailIntegration,
  gitlabIntegration,
  linearIntegration,
  atlassianIntegration,
  sentryIntegration,
  vercelIntegration,
  netlifyIntegration,
  cloudflareIntegration,
  supabaseIntegration,
  airtableIntegration,
  todoistIntegration,
  trelloIntegration,
  asanaIntegration,
  clickupIntegration,
  calendlyIntegration,
  twilioIntegration,
  resendIntegration,
  sendgridIntegration,
  postmarkIntegration,
  shopifyIntegration,
  stripeIntegration,
  googleWorkspaceIntegration,
  microsoft365Integration,
];
