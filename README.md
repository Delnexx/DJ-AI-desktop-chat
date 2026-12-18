# DJ Desktop Chat

An unofficial Spicetify extension that adds a phone-style **text chat with Spotify's AI DJ** to the desktop client. Type what you want to hear in any language — an artist, old tracks, deep cuts, a mood, a genre, how many tracks, or which track should go first — and DJ picks the music and talks back, just like DJ requests on mobile.

![DJ Desktop Chat preview](preview.png)

> **Unofficial project.** Not affiliated with, endorsed by, or sponsored by Spotify. Requires Spotify Premium with AI DJ available for your account and market.

## Features

- **Chat panel inside Spotify** — open it from the **DJ Desktop Chat** button in the top bar, the native blue DJ button in the playbar, or the DJ entry in Your Library / Home.
- **Native DJ requests** — requests are sent through the player's own `prompt` signal (`PlayerAPI.sendSignal("prompt", Base64(PromptSignalPayload))`), the same path the current mobile app uses. DJ answers with its own commentary, a request segment (`DI-Segment-1`), and a matching track selection.
- **Named songs are played exactly** — when a request names one or more specific song titles (even several artists/tracks in one message, with loose spellings or extra wording), each title is resolved against the Spotify catalog and started directly in the requested order. Artist, era, mood, deep-cut, count and starting-track requests still go to DJ.
- **Album requests play the whole album** — asking for an album by title, with or without an artist ("play album … by …"), resolves the album in the Spotify catalog and starts it as an album context, so tracks play in their original album order.
- **Repeated requests stay fresh** — equivalent phrasings are rotated between requests (for example, different ways to ask for an artist's older tracks or an artist mix), so DJ does not answer the same prompt with the same opening track every time.
- **Any language → English** — the request is translated automatically (Google Translate, MyMemory fallback). The chat shows the original message and the exact English prompt that was sent to DJ.
- **Artist and track names survive translation** — machine translation often garbles proper names. The extension resolves artist/track mentions against Spotify's catalog in the original language (with phonetic matching and library fallback) and rebuilds the prompt with canonical names while keeping modifiers such as "old tracks", "not the most popular ones" or a track count.
- **Works from any playback state** — if DJ isn't on air yet (regular track playing or paused), the extension starts the DJ playlist, waits for the `prompt` signal, and sends the request.
- **DJ narration and current track** — the commentary is decoded from the client's playback metadata and shown in the chat together with the track that started playing.
- **Personalized suggestions** — prompt chips from DJ's `GetSuggestedPrompts`, translated into the interface language; click one to send it.
- **Minimal footprint** — one self-contained JS file; no local models, no GPU work, no background daemon, no API keys, no remote code loading.
- **Interface languages** — English and Russian.

## Requirements

- Windows, macOS or Linux with the **Spotify desktop client** (tested on Windows, Spotify `1.3.14.3042`, Spicetify `2.46.7`; other platforms are untested).
- A current Spotify desktop build that exposes the player `prompt` signal during DJ sessions. Older clients fall back to a legacy request path that may ignore the prompt.
- **Spotify Premium** with **AI DJ available** for your account and market.
- Internet access (translation, Spotify catalog, DJ playback).
- [Spicetify](https://spicetify.app/) with the extension installed (manually or via Spicetify Marketplace).

## Installation

### Spicetify Marketplace

1. Install [Spicetify Marketplace](https://github.com/spicetify/marketplace) if you don't have it yet.
2. Open **Marketplace → Extensions**, search for **DJ Desktop Chat**, and click **Install**.
3. Restart Spotify. A circular **DJ Desktop Chat** button appears in the top bar.

### Manual installation

1. Copy `dj-ai-chat.js` to the Spicetify extensions folder:
   - Windows: `%APPDATA%\spicetify\Extensions\`
   - macOS/Linux: `~/.config/spicetify/Extensions/`
2. In a **non-administrator** terminal, enable the extension and apply:

   ```powershell
   spicetify config extensions dj-ai-chat.js
   spicetify apply
   ```

3. Restart Spotify.

After a Spotify update, run `spicetify backup apply` (again, not as administrator/root) so Spicetify re-patches the new client. Do not run Spicetify with elevated privileges — it can leave patched files unreadable for Spotify and cause a black window.

## Usage

1. Click the **DJ Desktop Chat** button in the top bar (or the blue DJ icon in the playbar during a DJ session).
2. Type a request in any language. Examples:
   - `play some old Metallica tracks` → prompt: `play some old Metallica tracks.` → DJ picks older tracks and answers with commentary.
   - `play old Metallica tracks, but not the most popular ones` → prompt keeps the modifiers and plays lesser-known tracks.
   - `play music by Rihanna and The Weeknd` → prompt: `Play music by Rihanna and The Weeknd.` → DJ mixes both artists.
   - `play 10 tracks by Rihanna, starting with "Umbrella"` → prompt: `Play 10 tracks by Rihanna, starting with "Umbrella".` → DJ starts with that track and continues the set.
   - `play calm jazz for the evening` → prompt: `play calm jazz for the evening.`
3. Wait a few seconds: DJ switches the playback segment, the chat shows DJ's commentary and the current track.
4. Click suggestion chips or send follow-up requests ("make it more upbeat", "even older tracks").

Keyboard shortcuts in the input: `Enter` to send, `Shift+Enter` for a new line, `Esc` to close the menu/chat.

## How it works

1. **Translation.** Text is sent as a lightweight GET request to the public Google Translate web endpoint (`translate.googleapis.com/translate_a/single?client=gtx&...&tl=en`), with MyMemory (`api.mymemory.translated.net`) as fallback. No API keys are used.
2. **Name canonicalization.** The original text is tokenized and split into segments. Artist/track mentions are resolved via Spotify's own GraphQL catalog (`searchArtists`, `searchTracks`) using the running client. Matching combines transliteration, normalization, Levenshtein distance, a consonant skeleton, and a fallback against the user's library names. If the translated text doesn't contain a canonical name, the prompt is rebuilt: clean structured templates for simple requests, or separately translated modifiers combined with canonical names.
3. **Prompt signal.** The English prompt is encoded as protobuf:

   ```text
   PromptSignalPayload {
     user_prompt = 1 (string)
     input_type  = 2 (enum, TEXT)
   }
   ```

   then Base64-encoded and sent with `PlayerAPI.sendSignal("prompt", payload)`. If DJ isn't active, the extension starts `spotify:playlist:37i9dQZF1EYkqdzj48dyYq` and waits for the `prompt` signal (up to 15 seconds).
4. **Response.** The extension waits until a new track appears with the `prompt` signal available again and a changed narration/track, then decodes the DJ commentary from `metadata.auxiliary_media` (Base64 → SSML `<speak>…</speak>` → plain text).
5. **Suggestions.** `GetSuggestedPrompts` (same DJ interaction service) returns personalized prompts; they are translated for display and cached locally.
6. **Legacy fallback.** If the player does not expose the `prompt` signal (older clients), the English prompt is posted to `DJInteractionManagerService/ResolveInteractiveContext` instead. In that mode DJ may ignore the prompt and play a generic mix.
7. **Exact track lists.** When a request names specific songs, the extension splits the message by punctuation and conjunctions, finds artist mentions (with library fallback for loose spellings) and resolves each song title against Spotify search, using the mentioned artists as context. Unless the request is an "N tracks starting with X" DJ intent, the resolved tracks are started directly: the queue is cleared, the first track starts playing, and the rest are added to "Play next" in order.
8. **Albums.** Requests containing an album keyword are resolved through Spotify's GraphQL search suggestions (`searchSuggestions`), comparing album titles phonetically and using the mentioned artist as context. The best match is started as `spotify:album:…` context through `PlayerAPI.play`, so the album plays in its own order.

## Privacy

- Request text is sent to **Google Translate** (`translate.googleapis.com`) or, as fallback, **MyMemory** (`api.mymemory.translated.net`) to detect the language and translate to English.
- Artist/track names are looked up through **Spotify's catalog** inside the Spotify client.
- The English prompt is passed to **Spotify DJ** through the Spotify player. Suggestions are fetched from Spotify's DJ service using the client's own session.
- **No telemetry, analytics, tracking, ads, or remote code loading.** The extension is a single self-contained JavaScript file and downloads no scripts.
- Spotify access tokens never leave the Spotify client and are never sent to translation services.
- Chat history (last 50 messages), interface language, suggestion cache and device id are stored locally in Spotify's `localStorage` (`djai.history.v1`, `djai.settings.v1`, `djai.suggestions.v1`, `djai.device.v1`).

## Troubleshooting

| Problem | What to do |
|---|---|
| `Spicetify should NOT be run with administrator or root privileges` | Run PowerShell/Terminal as a normal user, not as administrator. |
| `Spotify version and backup version are mismatched` | Quit Spotify and run `spicetify backup apply` in a non-administrator terminal. |
| `GitHub API rate limit exceeded` while running Spicetify | That's Spicetify's own update check, not this extension. Run `spicetify config check_spicetify_update 0`, then retry. |
| Top bar button doesn't appear | Make sure the extension is enabled (`spicetify config extensions`) and applied (`spicetify apply`), then restart Spotify. |
| Request translates, but DJ plays a generic mix | Update Spotify to the latest desktop version (the legacy fallback is being used because the player has no `prompt` signal), or check that DJ requests are available for your account/market. |
| DJ didn't accept the command | Press Play on the DJ playlist, wait for a track to start, and send the request again. |
| Translation failed | Check the internet connection; if Google Translate/MyMemory is blocked in your region, English requests still work without translation. |

## Limitations

- DJ is a personalized recommendation session, not an exact-track jukebox. It honors artist, era ("old"), "not the most popular", track count and a starting track, but the exact tracks are still chosen by DJ.
- Multi-track named requests are queued directly from the catalog, so that one reply has a track list instead of DJ narration; DJ remains the engine for artist, era, mood and count requests.
- AI DJ and DJ requests are Premium features and are not available in every market.
- Uses internal Spotify player signals, GraphQL catalog operations and a legacy DJ interaction endpoint; these can change after Spotify updates and may require an extension update.
- Only tested on Windows with Spotify `1.3.14.3042` and Spicetify `2.46.7`.
- Voice input is not implemented; requests are typed.

## Technical details

- Single file: `dj-ai-chat.js` (~140 KB, plain non-minified JavaScript, no dependencies, no build step).
- Prompt signal: `PlayerAPI.canSendSignal("prompt")` / `PlayerAPI.sendSignal("prompt", base64(payload))`, payload fields `user_prompt = 1`, `input_type = 2 (TEXT)`.
- Catalog: `Spicetify.GraphQL.Request` with `searchArtists` / `searchTracks`.
- Suggestions: `POST https://spclient.wg.spotify.com/dj-interaction-manager/spotify.dj.interactionmanager.v0.DJInteractionManagerService/GetSuggestedPrompts`, `current_track_uri` field 3, repeated string field 1 in the response.
- UI: Shadow DOM panel, top-bar button via `Spicetify.Topbar.Button`, native DJ button detection in the playbar.

## License

[MIT](LICENSE) © Delnexx

- GitHub: [github.com/Delnexx](https://github.com/Delnexx)
