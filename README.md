# DJ Desktop Chat

An unofficial Spicetify extension that adds a phone-style **text chat with Spotify's AI DJ** to the desktop client. Type what you want to hear in any language — or say it with the microphone button — an artist, old tracks, deep cuts, a mood, a genre, how many tracks, or which track should go first — and DJ picks the music and talks back, just like DJ requests on mobile. Not sure what to ask or don't like the current mix? Tap the playbar DJ icon again while the chat is open and DJ automatically picks a different set of tracks.

![DJ Desktop Chat preview](preview.png?v=1.2.0)

> **Unofficial project.** Not affiliated with, endorsed by, or sponsored by Spotify. Requires Spotify Premium with AI DJ available for your account and market.

## Features

- **Chat panel inside Spotify** — open it from Spotify's native DJ button in the playbar (during a DJ session) or by clicking the DJ entry/card in Your Library or Home.
- **Redesigned glass UI** — a wider dark-glass panel with a conic-gradient avatar ring, animated equalizer in the header, live "On air · track" status, labeled action pills ("New mix", "Start DJ"), a compact hero screen instead of a wall of welcome text, redesigned bubbles with timestamps, an "Auto pick" badge on automatic picks, and a refreshed settings popover with its own close button.
- **Now-playing cards with album art** — every DJ reply shows a track card with cover art from the player metadata (graceful gradient fallback), track/artist and a "Now playing" label. The animated visualizer appears only on the card of the track that is actually playing right now: older cards in the history show no visualizer, and pausing/buffering stops both the card bars and the header equalizer. Current track and artist also appear in the header status and its tooltip.
- **Two-step DJ icon: chat first, then "surprise me"** — the first click on the playbar DJ icon always opens the chat so you can type a request. Clicking the icon again while the chat is open skips typing and asks DJ for another automatic pick (the same native DJ "jump" signal / jump-track path Spotify's own button uses, with an automatic English prompt as fallback). If DJ isn't on air yet, the green play button in the chat header (or the same icon, when present) starts the session with a fresh pick. An in-panel labeled "next pick" pill and a dynamic icon tooltip make the action discoverable, while a short grace period after opening prevents an accidental double-click from skipping the mix.
- **Native DJ requests** — requests are sent through the player's own `prompt` signal (`PlayerAPI.sendSignal("prompt", Base64(PromptSignalPayload))`), the same path the current mobile app uses. If DJ isn't on air yet, it is started atomically with the prompt attached through the native `rawSignal` play call.
- **Requests go to DJ AI** — every request is translated as a whole and handed to DJ AI, which picks tracks, era, mood, count, deep cuts and starting song. There is no token splitting or per-word entity guessing, so descriptive phrases in any language reach DJ instead of being hijacked by loosely matching song titles.
- **Explicit albums play directly** — asking for an album by keyword with its full title, with or without an artist (`play album "Born to Run" by Bruce Springsteen`), resolves that whole title in the Spotify catalog and starts it as an album context, keeping the album's own track order. Uncertain, descriptive or "albums like …" requests stay with DJ AI.
- **Quoted song titles play exactly** — when one or more song titles are explicitly quoted (`play "Born in the U.S.A." by Bruce Springsteen`), each quoted title is resolved against the Spotify catalog and started in order. Unquoted wording, soundtracks, "something like …" and "N tracks starting with …" requests go to DJ AI.
- **Repeated requests stay fresh** — equivalent phrasings are rotated between requests (for example, different ways to ask for an artist's older tracks or an artist mix), so DJ does not answer the same prompt with the same opening track every time.
- **Any language → English** — the request is translated to English (Google Translate, MyMemory fallback) and sent to Spotify DJ; if translation is unavailable, the raw request is used as a fallback.
- **Voice input** — click the microphone button in the composer, say your request in English or another European language, and the recognized text is inserted into the input field for review before sending. Transcription uses the free public k2-fsa sherpa-onnx demo on Hugging Face (no API key or account, recordings capped at 35 seconds). See [Voice input setup](#voice-input-setup).
- **DJ voice languages** — choose DJ's spoken language in Settings: English, Español, Deutsch, Français, Português, Italiano switch Spotify's official DJ voice persona through the native product state (no local TTS engine, no extra CPU/GPU load). Requests stay translated to English for accurate routing.
- **Works from any playback state** — if DJ isn't on air yet (regular track playing or paused), the extension starts it with the prompt already attached, resumes paused/buffering playback before sending, then waits for a fresh DJ request id or a new segment on a different track as confirmation. Fallback paths re-snapshot the player right before sending, so an unrelated intro segment is never mistaken for the answer.
- **DJ narration and current track** — the commentary is decoded from the client's playback metadata and shown in the chat together with the track that started playing. Clicking anywhere else in the app window closes the chat panel.
- **Personalized suggestions list** — prompt chips from DJ's `GetSuggestedPrompts`, translated for display into the interface language, shown as a full-width vertical list with a spark icon and arrow so every suggestion is readable in full (long ones wrap onto multiple lines instead of being clipped). The collapse chevron hides the list to free space and the choice is persisted in settings, while the refresh button fetches new suggestions. Click any row to send it.
- **Composer niceties** — live character counter replaces the keyboard hint near the 500-character limit (amber warning in the last 25 characters), a rounded focus glow on the input wrapper (no rectangular outline around the textarea), animated send/mic states, and an inline voice status card.
- **Minimal footprint** — one self-contained JS file; no local models, no GPU work, no background daemon, no API keys, no remote code loading. Only lightweight cloud requests are used: translation for prompts and suggestion chips, plus the public speech-recognition demo when you use voice input.
- **Interface languages** — English and Russian.

## Requirements

- Windows, macOS or Linux with the **Spotify desktop client** (tested on Windows, Spotify `1.3.14.3042`, Spicetify `2.46.7`; other platforms are untested).
- A current Spotify desktop build that exposes the player `prompt` signal during DJ sessions. Older clients fall back to a legacy request path that may ignore the prompt.
- **Spotify Premium** with **AI DJ available** for your account and market.
- Internet access (translation via Google Translate/MyMemory, Spotify catalog, DJ playback, and the public Hugging Face speech-recognition demo for voice input). Official DJ voice languages depend on the voices available for your account/region.
- For voice input: a working microphone and Spotify launched with `--enable-media-stream` and `--use-fake-ui-for-media-stream` (see [Voice input setup](#voice-input-setup)). Text chat works without these flags.
- [Spicetify](https://spicetify.app/) with the extension installed (manually or via Spicetify Marketplace).

## Installation

### Spicetify Marketplace

1. Install [Spicetify Marketplace](https://github.com/spicetify/marketplace) if you don't have it yet.
2. Open **Marketplace → Extensions**, search for **DJ Desktop Chat**, and click **Install**.
3. Restart Spotify. Open the chat from Spotify's native DJ button in the playbar or the DJ entry in Your Library / Home.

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

### Voice input setup

Spotify's embedded browser (CEF) does not answer Chromium's microphone-permission request on its own, so `getUserMedia()` would wait forever unless Spotify is started with two flags:

```text
--enable-media-stream --use-fake-ui-for-media-stream
```

1. Add the flags for Spicetify-managed launches (`spicetify apply`, `spicetify restart`, Spicetify auto-restore) and apply:

   ```powershell
   spicetify config spotify_launch_flags -- "--enable-media-stream|--use-fake-ui-for-media-stream"
   spicetify apply
   ```

2. Add the same flags as separate arguments to every other way you start Spotify. On Windows that is normally the **Spotify shortcut** (Start Menu and taskbar pin, *Target* field):

   ```powershell
   $flags = "--enable-media-stream --use-fake-ui-for-media-stream"
   $sh = New-Object -ComObject WScript.Shell
   foreach ($lnk in @("$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Spotify.lnk",
                      "$env:APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Spotify.lnk")) {
       if (Test-Path $lnk) {
           $s = $sh.CreateShortcut($lnk)
           if ($s.Arguments -notlike "*--use-fake-ui-for-media-stream*") { $s.Arguments = ($s.Arguments + " " + $flags).Trim(); $s.Save() }
       }
   }
   ```

   Spotify rewrites its own autostart entry (`HKCU\Software\Microsoft\Windows\CurrentVersion\Run\Spotify`) every time it starts, so adding the flags there does **not** persist. For autostart, keep Spicetify's Startup shortcut (`Spicetify Auto-Restore.lnk`, which runs `spicetify apply` at login and therefore relaunches Spotify with `spotify_launch_flags`); if you don't use it, replace Spotify's autostart with a Startup shortcut whose arguments include the two flags (for example `Spotify.exe --autostart --minimized --enable-media-stream --use-fake-ui-for-media-stream`).

   On macOS/Linux add the same two flags to however you launch `Spotify` (application arguments, `.desktop` file or autostart entry).

3. Fully quit and restart Spotify. Open the chat and click the microphone button next to Send: the composer should switch to **Listening…** as soon as the microphone is acquired. If the flags are missing, the mic button shows an explanation after a few seconds instead of hanging.

`--use-fake-ui-for-media-stream` auto-approves microphone and camera requests made by pages loaded inside Spotify's CEF client (Spotify only loads its own client pages). It does not substitute a fake audio source (`--use-fake-device-for-media-stream` is not used) and does not change what the extension records: audio is only captured while you are recording and is discarded after transcription. Remove the flags if you prefer not to grant that auto-approval; the mic button will then show the setup hint again.

## Usage

1. Open the chat: click the blue DJ icon in the playbar during a DJ session, or the DJ entry in Your Library / Home.
2. Type a request in any language. Requests are translated as a whole to English and handed to DJ AI; only explicitly quoted titles and explicit album requests are started directly:
   - `play some old Metallica tracks` → DJ picks older tracks and answers with commentary.
   - `play old Metallica tracks, but not the most popular ones` → DJ plays lesser-known tracks.
   - `play music by Bruce Springsteen and Tom Petty` → DJ mixes both American rock artists.
   - `play 10 tracks by Bruce Springsteen, starting with "Born in the U.S.A."` → DJ starts with that track and continues the set.
   - `play calm jazz by Miles Davis for the evening` → DJ picks calm jazz.
   - `play "Born in the U.S.A." by Bruce Springsteen` → the quoted song is resolved and started directly.
   - `play album "Born to Run" by Bruce Springsteen` → the named album is started directly as an album context.
3. Or use voice input: click the microphone button next to Send and say the request (Russian, English or another European language). Click the mic again to stop — or press `Enter` in the input to finish dictation. The composer shows **Transcribing speech…** for a moment; the recognized text is then appended to the input field (up to the 500-character limit) for you to review, edit and send. Click the mic again while transcribing, or press `Esc`, to cancel and discard the recording. The Send button stays disabled until dictation finishes or is cancelled, so a transcript can't be cut off by an accidental send. Recording stops automatically at 35 seconds; clips that are too short, silent or only background noise are rejected locally without uploading.
4. Wait a few seconds: DJ switches the playback segment, the chat shows DJ's commentary and the current track.
5. Don't like the pick or don't know what to ask? Click the **playbar DJ icon again** while the chat is open (or the labeled skip-style "New mix" pill in the chat header): DJ automatically picks different tracks without any typing. Each further click asks for another pick; the chat logs the pending state and the new narration/track with an "Auto pick" badge. If DJ isn't on air yet, the green "Start DJ" pill in the chat header (or the same icon, when present) starts the DJ session and reports its first pick.
6. Click suggestion chips or send follow-up requests ("make it more upbeat", "even older tracks"). Suggestions sit in a full-width list so all of them are visible at once; use the chevron in its header to collapse/expand the list (remembered between sessions) and the refresh icon to fetch fresh prompts.
7. Open the gear menu (with its own close button) to switch the interface language or **DJ voice language** (English, Español, Deutsch, Français, Português, Italiano): DJ's voice and spoken replies switch to the selected language on the next request.
8. Click anywhere outside the chat panel (or press `Esc` while the panel is focused) to close it. Closing the chat while recording cancels the recording and releases the microphone. The next click on the playbar DJ icon opens the chat again.

Keyboard shortcuts in the input: `Enter` to send, `Shift+Enter` for a new line, `Enter` while recording finishes dictation, `Esc` cancels recording/transcription first and otherwise closes the menu/chat. The playbar icon tooltip changes with the chat state: "Open the DJ AI chat" while closed, "Pick different tracks" while open on air, and "Start the session and pick tracks" while open but not on air.

## How it works

1. **Translation.** The whole message is sent as a lightweight GET request to the public Google Translate web endpoint (`translate.googleapis.com/translate_a/single?client=gtx&...&tl=en`), with MyMemory (`api.mymemory.translated.net`) as fallback. No API keys are used. If translation fails, the original text is sent to DJ as a fallback. No token splitting or per-word catalog canonicalization is performed.
2. **Explicit-only direct playback.** Two strict patterns can start playback directly: an album keyword in a command prefix (`play album …` with an optional `by` artist part) and quoted song titles (`play "Song" by Artist`). Album titles use `searchSuggestions` and track titles use `searchTracks` through the running client (`Spicetify.GraphQL.Request`, with `Platform.GraphQLLoader` fallback), requiring a high whole-phrase similarity score and, when given, a matching artist. Descriptive requests, soundtracks, "albums like …", count/starting-with requests and any ambiguous match go to DJ AI. Repeated "old tracks" requests rotate equivalent phrasings to keep the selection varied.
3. **Prompt signal.** The English prompt is encoded as protobuf:

   ```text
   PromptSignalPayload {
     user_prompt = 1 (string)
     input_type  = 2 (enum, TEXT)
   }
   ```

   then Base64-encoded and sent with `PlayerAPI.sendSignal("prompt", payload)` when DJ is active. If DJ isn't active, the same payload is attached to the native DJ start call as a `rawSignal` (`_playlistPlayServiceClient.play`), with the public Player API start-and-wait flow as fallback.
4. **Response.** Before sending, the extension resumes playback if the player is paused/buffering (a cold `--autostart --minimized` launch can otherwise drop the prompt signal). It then waits (up to 30 seconds) for the DJ's answer: either a fresh `idj_request_id` on a real track item or a new segment id (for example `DI-Segment-1` or an `XX-Segment-*` answer without `idj_request_id`) on a different track. The requested track becomes the current item and the DJ commentary is decoded from `metadata.auxiliary_media` (Base64 → SSML `<speak>…</speak>` → plain text). If no new segment or request id appears, the chat shows a timeout error instead of a false success.
5. **Suggestions.** `GetSuggestedPrompts` (same DJ interaction service) returns personalized prompts; they are translated for display and cached locally.
6. **Legacy fallback.** If the player does not expose the `prompt` signal (older clients), the prompt is posted to `DJInteractionManagerService/ResolveInteractiveContext` instead. In that mode DJ may ignore the prompt and play a generic mix.
7. **Quoted track lists.** Only explicitly quoted titles count as direct track requests. Each quoted span is resolved against Spotify search (with an optional `by …` artist right after the quote); if any quoted title fails to resolve, the whole request goes to DJ AI. Resolved tracks are started in order: the queue is cleared, the first track plays, and the rest are added to "Play next". Unquoted song lists, soundtracks, "something like …" and "N tracks starting with …" requests go to DJ AI.
8. **Albums.** Requests with an album keyword inside a play command are parsed as a whole phrase (quoted or unquoted title plus optional artist) and resolved through `searchSuggestions` with a strict title threshold. The best match is started as `spotify:album:…` context through `PlayerAPI.play`, so the album plays in its own order. If the title, artist or confidence doesn't match, the request is translated and sent to DJ AI.
9. **DJ voice languages.** The gear menu writes Spotify's native `dj-language` product state (`Spicetify.Platform.ProductStateAPI.setValues`), selecting one of Spotify's official DJ personas: English (`en-US-x`), Spanish (`es-MX-1`), German (`de-DE-z`), French (`fr-FR-a`), Portuguese (`pt-BR-b`) or Italian (`it-IT-c`). Spotify generates the voice natively on its side; the extension only switches the persona, so there is no local TTS, model download or CPU/GPU load. The change applies on the next DJ request.
10. **Voice input.** The microphone button captures audio with `getUserMedia` + `MediaRecorder` (WebM/Opus on Chromium), decodes it with the Web Audio API, downmixes it to mono, resamples it to 16 kHz and encodes 16-bit PCM WAV in memory. Clips shorter than 0.35 s, empty Opus recordings (silence) or clips below a simple RMS/peak noise gate are rejected locally without any upload. The WAV is uploaded to the public Hugging Face Space `k2-fsa/automatic-speech-recognition` (Next-gen Kaldi / sherpa-onnx) and transcribed through its own Gradio queue: the extension uploads the file (`/gradio_api/upload`), opens a fresh queue session, selects the **25 European languages** model list (`update_model_dropdown`) and runs `process_uploaded_file` with NeMo Parakeet TDT 0.6B v3 int8, which handles 25 European languages with automatic language detection and punctuation. The returned text is appended to the composer; the user reviews it and sends it as usual (translation and explicit-request checks then run exactly as for typed text). Recording auto-stops at 35 seconds, matching the Space's 40-second upload limit; closing the chat or pressing `Esc` cancels recording/transcription and releases the microphone. Spotify's CEF client never answers media-permission requests by itself, which is why the extension requires Spotify to be launched with `--enable-media-stream --use-fake-ui-for-media-stream`; without them `getUserMedia` would never settle, so the extension gives up after 6 seconds and shows setup instructions.
11. **Automatic next pick.** The playbar DJ icon is handled as a two-step control. With the chat closed, a click only opens it (and focuses the composer). With the chat open, another click runs `requestNextPick()`, which mirrors Spotify's own DJ "jump" button: when the player advertises the `jump` signal, the extension sends `PlayerAPI.sendSignal("jump")`; otherwise it calls `PlayerAPI.skipTo(item)` for the upcoming item marked `jump_track` (or carrying `narration.intro.ssml` / `narration.jump.ssml`). If neither native path is available (or the call is rejected), it falls back to asking DJ AI for a different mix with a rotating English prompt through the normal prompt signal (legacy endpoint as last resort). If DJ isn't on air, the green play button in the chat header (or the icon, when present) starts the DJ playlist and reports its first pick; the play button spins while the session starts. Paused/buffering playback is resumed first. The action shares the busy lock with text requests, adds a pending chat bubble, waits for a new track / segment / request id, relays and translates DJ's narration as usual, shows a "first pick" or "different mix" result even without narration, and refreshes suggestions. Clicks within 650 ms of opening the chat (a double-click) only focus the composer, so the current mix is never skipped by accident. The chat header also exposes the same action as a button with a spinner while a pick is in flight.

## Privacy

- Request text is sent to **Google Translate** (`translate.googleapis.com`) or, as fallback, **MyMemory** (`api.mymemory.translated.net`) to detect the language and translate to English. If translation fails, the original text is sent to DJ directly.
- With voice input, the recorded clip (up to 35 seconds, 16 kHz mono WAV; only kept in memory while recording and transcribing) is uploaded to the public **k2-fsa ASR demo** on Hugging Face (`k2-fsa-automatic-speech-recognition.hf.space`) for speech recognition. Silent, too-short or noise-only clips are filtered locally before upload. The extension never saves recordings to disk and does not send them anywhere else.
- Suggestion chips are fetched from Spotify's DJ service and may be translated for display through the same translation endpoints.
- Explicit album titles and quoted song titles are looked up through **Spotify's catalog** inside the Spotify client; other requests do not query the catalog.
- The English prompt is passed to **Spotify DJ** through the Spotify player. The selected DJ voice language is stored in Spotify's own product state.
- **No telemetry, analytics, tracking, ads, or remote code loading.** The extension is a single self-contained JavaScript file and downloads no scripts.
- Spotify access tokens never leave the Spotify client and are never sent to translation services.
- Chat history (last 50 messages), interface language, DJ voice, suggestion cache and device id are stored locally in Spotify's `localStorage` (`djai.history.v1`, `djai.settings.v1`, `djai.suggestions.v1`, `djai.device.v1`).

## Troubleshooting

| Problem | What to do |
|---|---|
| `Spicetify should NOT be run with administrator or root privileges` | Run PowerShell/Terminal as a normal user, not as administrator. |
| `Spotify version and backup version are mismatched` | Quit Spotify and run `spicetify backup apply` in a non-administrator terminal. |
| `GitHub API rate limit exceeded` while running Spicetify | That's Spicetify's own update check, not this extension. Run `spicetify config check_spicetify_update 0`, then retry. |
| Chat doesn't open | Make sure the extension is enabled (`spicetify config extensions`) and applied (`spicetify apply`), then restart Spotify. Open the chat from Spotify's native DJ button in the playbar or the DJ entry in Your Library / Home. |
| DJ plays a generic mix | Update Spotify to the latest desktop version (the legacy fallback is being used because the player has no `prompt` signal), or check that DJ requests are available for your account/market. |
| DJ didn't accept the command | Press Play on the DJ playlist, wait for a track to start, and send the request again. |
| Translation failed | Check the internet connection; if Google Translate/MyMemory is blocked, the raw request is sent as a fallback (names may be less accurate). |
| DJ voice language didn't change | The selected official voice may be unavailable for your account/region; pick another language in Settings and send a new request. |
| Mic button says Spotify didn't give microphone access | Spotify was started without the media flags. Add `--enable-media-stream` and `--use-fake-ui-for-media-stream` to the Spotify shortcut and to `spotify_launch_flags` (for autostart, also make sure Spotify is relaunched by Spicetify or by a Startup shortcut that includes the flags), then fully restart Spotify (see [Voice input setup](#voice-input-setup)). |
| Mic button says microphone access was denied / no microphone found | Allow Spotify to use the microphone in Windows Settings → Privacy & security → Microphone, make sure a microphone is connected and selected as the default input device, then try again. |
| Voice input says no speech was recognized | Speak closer to the microphone. Recordings that are too short, silent or only background noise are rejected locally before upload; check the Windows input level if the mic stays silent. |
| Voice input says it couldn't transcribe speech | Check the internet connection and try again — the free public Hugging Face Space may be busy or waking up (the first request after a long idle period can take a few seconds longer). Voice input understands 25 European languages; type requests in other languages instead. |

## Limitations

- DJ is a personalized recommendation session, not an exact-track jukebox. It honors artist, era ("old"), "not the most popular", track count and a starting track, but the exact tracks are still chosen by DJ.
- Only quoted song titles and explicit album requests are queued directly from the catalog; unquoted named songs still go to DJ AI through the prompt signal.
- Automatic next picks rely on Spotify's internal DJ "jump" signal / jump-track items; when a client exposes neither, the extension falls back to an automatic text prompt to DJ AI, which is slightly slower and may vary the mix less precisely.
- AI DJ and DJ requests are Premium features and are not available in every market.
- Uses internal Spotify player signals, GraphQL catalog operations and a legacy DJ interaction endpoint; these can change after Spotify updates and may require an extension update.
- Only tested on Windows with Spotify `1.3.14.3042` and Spicetify `2.46.7`.
- Voice input recognizes 25 European languages with automatic language detection (including Russian, English, German, French, Spanish, Italian, Portuguese, Polish, Ukrainian and others) through Parakeet TDT 0.6B v3; other languages can still be typed. The transcript is inserted into the input field rather than sent automatically, mixed-language phrases may come back transliterated (broad catalog matching is no longer applied to unquoted requests), and recordings are capped at 35 seconds.
- Voice input depends on the free public Hugging Face Space `k2-fsa/automatic-speech-recognition` (no SLA; it can be asleep, busy or change its UI) and requires Spotify to be launched with `--enable-media-stream --use-fake-ui-for-media-stream`. That flag combination auto-approves media capture requests inside Spotify's embedded browser, so enable it only if you accept that trade-off.

## Technical details

- Single file: `dj-ai-chat.js` (~230 KB, plain non-minified JavaScript, no dependencies, no build step).
- Prompt signal: `PlayerAPI.canSendSignal("prompt")` / `PlayerAPI.sendSignal("prompt", base64(payload))`, payload fields `user_prompt = 1`, `input_type = 2 (TEXT)`. When DJ is inactive, the same payload is passed as `rawSignal` to `_playlistPlayServiceClient.play({ context, rawSignal, playOrigin })`.
- Confirmation: a request is considered applied when a fresh `metadata.idj_request_id` appears on the current or upcoming DJ items, or when a real track item becomes current under a new `metadata.segment` id (some DJ answers use `XX-Segment-*` without an `idj_request_id`). Before sending the prompt signal, the extension resumes paused/buffering playback and waits for the player to become active.
- Catalog: `Spicetify.GraphQL.Request` (with `Platform.GraphQLLoader` fallback) — `searchTracks` for quoted titles and `searchSuggestions` for explicit albums.
- DJ voices: `Spicetify.Platform.ProductStateAPI.setValues({ "dj-language": personaId, "dj-voice-commentary": "default" })`, with `en-US-x`, `es-MX-1`, `de-DE-z`, `fr-FR-a`, `pt-BR-b`, `it-IT-c`.
- Suggestions: `POST https://spclient.wg.spotify.com/dj-interaction-manager/spotify.dj.interactionmanager.v0.DJInteractionManagerService/GetSuggestedPrompts`, `current_track_uri` field 3, repeated string field 1 in the response.
- Voice input: `navigator.mediaDevices.getUserMedia` → `MediaRecorder` (`audio/webm;codecs=opus`, fallbacks `audio/webm`, `audio/ogg;codecs=opus`, `audio/mp4`) → `decodeAudioData` → `OfflineAudioContext` (16 kHz mono) → 16-bit PCM WAV, then `https://k2-fsa-automatic-speech-recognition.hf.space`: `POST /gradio_api/upload` → Gradio queue (`/gradio_api/queue/join` + `/gradio_api/queue/data` SSE, fresh `session_hash`) with function indices resolved from `/config` (`update_model_dropdown`, then `process_uploaded_file` with `language = "25 European languages"`, the Parakeet `parakeet-tdt-0.6b-v3` model id offered for that language, `greedy_search`). No audio is written to `localStorage` or disk; voice settings/state are not persisted.
- Launch flags required for voice input: `--enable-media-stream --use-fake-ui-for-media-stream` (via `spotify_launch_flags` and/or the Spotify shortcut/autostart arguments). Without them getUserMedia never settles, so the extension times out after 6 s with a setup message. If the Space rejects a queue call (e.g., UI/model list changed), supported fallbacks try alternate language lists; otherwise a service error is shown.
- Next pick: `PlayerAPI.sendSignal("jump")` when `state.signals` includes `"jump"`, otherwise `PlayerAPI.skipTo(nextItems.find(jump_track) ?? nextItems.find(narration.intro.ssml || narration.jump.ssml))`. Fallback prompt: rotating English requests such as `"Play something different."` via `sendSignal("prompt", …)` / legacy `ResolveInteractiveContext`. A pick counts as applied when a real track starts with a changed URI, a fresh `idj_request_id` or a new `metadata.segment`; for starting DJ, when the context is the DJ playlist and a changed track / fresh id / new segment arrives (a transient context switch while the old regular track is still shown is ignored). A busy lock prevents overlapping text requests and picks; an in-flight pick survives closing the panel. The header play button (idle) and next button (on air) share this flow and spin while busy.
- UI: Shadow DOM panel in a dark-glass style (428 px wide, layered gradients, conic-gradient avatar ring, header equalizer animated only while a track is actually playing, hero empty state, labeled action pills, full-width wrapping suggestion list with persisted collapse, album-art now-playing cards, timestamps, auto-pick badges, character counter, menu close button); native DJ button detection in the playbar (its tooltip/label switches between "Open the DJ AI chat", "Pick different tracks" and "Start the session and pick tracks"); DJ entry interception in Your Library / Home; click-outside-to-close handling; microphone button with requesting/recording/transcribing/cancel states plus an inline status card.
- Live visualizer: track cards store `track.uri` (normalized from history) and get `.is-live` only when `currentPlaybackInfo().playing` is true and the URI (or name+artist for legacy history) matches the current player item; `.djai-track-eq` is hidden unless `.is-live`, and the header `.djai-eq` animates only with `data-active="true"` + `data-playing="true"`. `songchange` and `onplaypause` call `renderHeader()`, which refreshes both the status text and `updateLiveIndicators()` without rebuilding the message log.
- UI settings: `djai.settings.v1` stores `lang`, `djVoice` and `suggestCollapsed`; track cards read cover art from `item.album.images` / `item.images` / `metadata.image_url`-style fields and fall back to a gradient icon when no HTTPS image is available.
- Keyboard/mouse affordances: the hero hides as soon as the conversation starts; the header status becomes `On air · <track>` and refreshes on `songchange`; the character counter appears from 380 characters; `Esc` still closes menu/chat or cancels dictation; the suggestion toggle persists its state; the textarea has no focus outline of its own — only the rounded `.djai-inputwrap:focus-within` glow is shown.

## License

[MIT](LICENSE) © Delnexx

- GitHub: [github.com/Delnexx](https://github.com/Delnexx)
