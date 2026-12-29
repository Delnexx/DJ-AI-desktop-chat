# Changelog

## 1.2.0 — 2026-12-29

Added:
**Voice input:** Microphone button in the composer with requesting, recording, transcribing, and cancel states. Audio is captured with `MediaRecorder`, converted in memory to 16 kHz mono WAV, filtered locally for silence and too-short clips, and transcribed through the public k2-fsa sherpa-onnx demo on Hugging Face (Parakeet TDT 0.6B v3, 25 European languages). The transcript is inserted into the input field for review, recordings stop automatically at 35 seconds, and closing the chat or pressing `Esc` cancels and releases the microphone.

**DJ voice languages:** Settings now switch Spotify's official DJ persona through the native `dj-language` product state: English, Español, Deutsch, Français, Português, Italiano. No local TTS, model download, or extra CPU/GPU load.

**Automatic next pick:** Clicking the playbar DJ icon while the chat is open requests a different mix without typing. Uses Spotify's native `jump` signal or jump-track item when available, with a rotating English prompt fallback. Includes a labeled "New mix" header pill, a "Start DJ" action when DJ is idle, an "Auto pick" badge on automatic picks, pending and error states, a busy lock, and a 650 ms grace period so a double-click does not skip the current mix.

**Redesigned dark-glass UI:** Wider panel, conic-gradient avatar ring, animated header equalizer, live "On air · track" status, compact hero state, labeled action pills, timestamps on bubbles, character counter, rounded composer focus glow, and a Settings popover with its own close button.

**Now-playing cards with album art:** Every DJ reply shows cover art from player metadata (with gradient fallback), track and artist, and a "Now playing" label. The visualizer appears only on the card for the track actually playing; pausing or buffering stops both the card bars and the header equalizer.

**Collapsible suggestions list:** Suggestions are shown full-width with wrapping so long prompts are never clipped; collapse and expand state is persisted, and a refresh button fetches new prompts.

**Text-only narration relay for the Russian interface:** DJ narration is translated and shown as chat text without synthesizing or altering audio.

Changed:
**Requests go to DJ AI as a whole:** Every request is translated to English and sent as one prompt. Removed token splitting and per-word catalog canonicalization so descriptive phrases in any language reach DJ AI unchanged.

**Direct playback is explicit-only:** Only explicit album commands (`play album …`) and quoted song titles (`play "Song" by Artist`) are resolved through Spotify's catalog. Unquoted, descriptive, soundtrack, "albums like …", and ambiguous requests go to DJ AI.

**More reliable DJ sessions from any playback state:** Starting DJ from idle attaches the prompt atomically via `rawSignal`; paused or buffering playback is resumed before sending; the answer is confirmed by a fresh `idj_request_id` or a new segment on a different track instead of a fixed timeout.

**Repeated requests stay fresh:** Equivalent phrasings rotate between requests to avoid the same opening track every time.

**Chat entry points:** The extension now opens from Spotify's native DJ button in the playbar or the DJ entry in Your Library or Home; the separate top-bar button was removed.

**Preview and README:** New English preview with American song examples (Miles Davis, Bruce Springsteen) and US-themed suggestions; README examples now use American songs, and the preview link bypasses the GitHub image cache.

**Manifest:** Updated the manifest description and tags.

Fixed:
**Timeouts and false answers:** Timeouts and unrelated intro segments are no longer mistaken for a successful DJ answer; the chat reports a timeout instead of a false success.

**Recording cleanup:** Closing the chat while recording cancels the recording and releases the microphone.

**In-flight picks:** An in-flight next pick survives closing the panel, while overlapping requests remain blocked by the busy lock.

**Translation fallback:** Translation failures fall back to the raw request instead of blocking the request.

**Suggestion clipping:** Suggestion chips no longer clip long prompts.
