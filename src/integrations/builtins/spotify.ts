import type { IntegrationDeclaration } from "../types.js";

// Spotify's catalog with the app's own client ID and secret, traded for
// hour-long app tokens (app-tokens.ts); the person's playback, playlists and
// library once they sign in (oauth-signin.ts), which replaces the app token
// with theirs. By default the agent reads and controls playback; changing
// playlists and the library is the user's to add at sign-in.
//
// Only the user's own app: Spotify caps an app in development mode at five
// users and gives extended access only to organizations with ~250k monthly
// users, so one app LAX shipped could not serve its users. The sign-in uses
// PKCE, which needs no secret, and Spotify lets a 127.0.0.1 address
// registered without a port take any port. Since 2026 the app's owner needs
// Premium, and a sign-in lasts six months before Spotify asks for another.
export const spotifyIntegration: IntegrationDeclaration = {
  id: "spotify",
  name: "Spotify",
  icon: "🎵",
  description: "Search Spotify's catalog, and once you sign in: control playback and read your playlists and library",
  category: "media",
  authType: "oauth2",
  authInstructions: [
    "1. Go to developer.spotify.com/dashboard and sign in (Spotify requires the app's owner to have Premium)",
    "2. Create app: any name and description. Redirect URI: http://127.0.0.1:8888/callback (Spotify needs a port there; LAX may sign in on another one, which Spotify allows for this address). Tick Web API",
    "3. In the app's Settings, copy the Client ID, then View client secret and copy that",
    "4. Set up: paste both. LAX can then search Spotify",
    "5. To control playback and see your playlists, press Sign in with Spotify. If Spotify says you aren't registered for the app, add your name and Spotify email under the app's User Management, then sign in again",
  ].join("\n"),
  baseUrl: "https://api.spotify.com/v1",
  moneyWrites: "none",
  docsUrl: "https://developer.spotify.com/documentation/web-api",
  credentials: [
    { name: "SPOTIFY_CLIENT_ID", description: "Client ID, from your app's Settings" },
    { name: "SPOTIFY_CLIENT_SECRET", description: "Client secret, from your app's Settings (View client secret)" },
  ],
  endpoints: [
    { name: "Search", method: "GET", path: "/search", description: "Search for tracks, artists, albums, playlists", params: { q: { type: "string", required: true, description: "Search query" }, type: { type: "string", required: true, description: "track,artist,album,playlist" }, limit: { type: "number", description: "Max results (1-10)" } } },
    { name: "Now Playing", method: "GET", path: "/me/player", description: "What's playing, on which device", authScope: "user" },
    { name: "Devices", method: "GET", path: "/me/player/devices", description: "Your devices Spotify can play on", authScope: "user" },
    { name: "Play", method: "PUT", path: "/me/player/play", description: "Start or resume playback (Premium); with uris or context_uri in the JSON body, play those; to pick the device, put it in the query: ?device_id=ID", authScope: "user", params: { uris: { type: "array", description: "Spotify track URIs to play" }, context_uri: { type: "string", description: "An album or playlist URI" }, device_id: { type: "string", description: "Query: which device" } } },
    { name: "Pause", method: "PUT", path: "/me/player/pause", description: "Pause playback (Premium)", authScope: "user" },
    { name: "Next Track", method: "POST", path: "/me/player/next", description: "Skip to the next track (Premium)", authScope: "user" },
    { name: "Move Playback", method: "PUT", path: "/me/player", description: "Move playback to another device (Premium)", authScope: "user", params: { device_ids: { type: "array", required: true, description: "One device ID" }, play: { type: "boolean", description: "true to start playing there" } } },
    { name: "Your Playlists", method: "GET", path: "/me/playlists", description: "Your playlists", authScope: "user", params: { limit: { type: "number", description: "Max results" } } },
    { name: "Playlist Songs", method: "GET", path: "/playlists/{playlist_id}/items", description: "The songs in a playlist you own or collaborate on", authScope: "user" },
    { name: "Saved Songs", method: "GET", path: "/me/tracks", description: "Songs saved to your library", authScope: "user", params: { limit: { type: "number", description: "Max results" } } },
    { name: "Create Playlist", method: "POST", path: "/me/playlists", description: "Create a playlist", authScope: "user", scopeOption: "playlists-write", params: { name: { type: "string", required: true, description: "Name" }, public: { type: "boolean", description: "false for private" }, description: { type: "string", description: "Description" } } },
    { name: "Add to Playlist", method: "POST", path: "/playlists/{playlist_id}/items", description: "Add songs to a playlist (up to 100)", authScope: "user", scopeOption: "playlists-write", params: { uris: { type: "array", required: true, description: "Spotify track URIs" } } },
    { name: "Save to Library", method: "PUT", path: "/me/library", description: "Save songs or albums to your library, their URIs in the query and no body: ?uris=spotify:track:ID,spotify:album:ID (up to 40)", authScope: "user", scopeOption: "library-write", params: { uris: { type: "string", required: true, description: "Query: comma-separated Spotify URIs (up to 40)" } } },
  ],
  headers: {},
  auth: {
    type: "oauth",
    authorizeUrl: "https://accounts.spotify.com/authorize",
    tokenUrl: "https://accounts.spotify.com/api/token",
    clientId: "SPOTIFY_CLIENT_ID",
    refreshToken: "SPOTIFY_REFRESH_TOKEN",
    accessToken: "SPOTIFY_ACCESS_TOKEN",
    scopes: ["user-read-playback-state", "user-modify-playback-state", "user-read-currently-playing", "playlist-read-private", "playlist-read-collaborative", "user-library-read"],
    options: [
      { id: "playlists-write", label: "Create playlists and add songs to them", scopes: ["playlist-modify-public", "playlist-modify-private"] },
      { id: "library-write", label: "Save songs and albums to your library", scopes: ["user-library-modify"] },
    ],
    redirect: { path: "/callback" },
    account: { path: "/me", field: "display_name" },
    withoutSignIn: { type: "client_credentials", tokenUrl: "https://accounts.spotify.com/api/token", clientSecret: "SPOTIFY_CLIENT_SECRET" },
  },
  check: { path: "/search", query: "q=test&type=track&limit=1" },
  enabled: true,
  installed: false,
  builtin: true,
};
