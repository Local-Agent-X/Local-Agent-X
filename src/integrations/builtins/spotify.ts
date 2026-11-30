import type { IntegrationDeclaration } from "../types.js";

// Spotify's tokens last an hour, so this takes the app's client ID and secret
// and LAX trades them for tokens itself (app-tokens.ts). That app token reads
// the public catalog; playback and a person's own playlists need them to sign
// in, so those endpoints are user-scoped and not offered until LAX can.
export const spotifyIntegration: IntegrationDeclaration = {
  id: "spotify",
  name: "Spotify",
  icon: "🎵",
  description: "Search Spotify's catalog: songs, artists, albums and public playlists. Playback and your own playlists need sign-in, which LAX can't do yet",
  category: "media",
  authType: "bearer_token",
  authInstructions: "1. Go to developer.spotify.com/dashboard and sign in\n2. Create app: any name and description; for Redirect URI enter http://127.0.0.1:8888/callback (the form needs one, LAX doesn't use it); tick Web API\n3. Open the app's Settings\n4. Copy the Client ID, then View client secret and copy that\n5. Paste both below. LAX trades them for short-lived tokens itself",
  baseUrl: "https://api.spotify.com/v1",
  docsUrl: "https://developer.spotify.com/documentation/web-api",
  credentials: [
    { name: "SPOTIFY_CLIENT_ID", description: "Client ID, from your app's Settings" },
    { name: "SPOTIFY_CLIENT_SECRET", description: "Client secret, from your app's Settings (View client secret)" },
  ],
  scopes: ["user-read-playback-state", "user-modify-playback-state", "playlist-modify-public", "user-library-read"],
  endpoints: [
    { name: "Search", method: "GET", path: "/search", description: "Search for tracks, artists, albums, playlists", params: { q: { type: "string", required: true, description: "Search query" }, type: { type: "string", required: true, description: "track,artist,album,playlist" }, limit: { type: "number", description: "Max results (1-50)" } } },
    { name: "Get Playback", method: "GET", path: "/me/player", description: "Get current playback state", authScope: "user" },
    { name: "Play Track", method: "PUT", path: "/me/player/play", description: "Start/resume playback", authScope: "user", params: { uris: { type: "array", description: "Spotify track URIs to play" } } },
    { name: "Get Playlists", method: "GET", path: "/me/playlists", description: "List your playlists", authScope: "user", params: { limit: { type: "number", description: "Max results" } } },
    { name: "Add to Playlist", method: "POST", path: "/playlists/{playlist_id}/tracks", description: "Add tracks to a playlist", authScope: "user", params: { uris: { type: "array", required: true, description: "Array of Spotify track URIs" } } },
  ],
  headers: {},
  auth: {
    type: "client_credentials",
    tokenUrl: "https://accounts.spotify.com/api/token",
    clientId: "SPOTIFY_CLIENT_ID",
    clientSecret: "SPOTIFY_CLIENT_SECRET",
    accessToken: "SPOTIFY_ACCESS_TOKEN",
  },
  check: { path: "/search", query: "q=test&type=track&limit=1" },
  enabled: true,
  installed: false,
  builtin: true,
};
