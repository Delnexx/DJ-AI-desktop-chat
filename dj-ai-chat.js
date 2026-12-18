// DJ Desktop Chat — unofficial Spicetify extension
// Author: Delnexx (https://github.com/Delnexx)
// -----------------------------------------------------------------------------
// Adds a lightweight, phone-style text chat with Spotify's AI DJ to the desktop
// client, including on-screen access to the DJ button/icon.
//
// How it works (minimal-resource path):
//   * No local LLM, no Whisper/TTS, no GPU work, no background daemon, no API key.
//   * Requests are translated (any language -> English) via the free Google
//     Translate web endpoint, with MyMemory as a fallback. Artist and track names
//     are additionally resolved against Spotify's catalog (with phonetic matching
//     against the user's library), so proper names survive translation instead of
//     being mistranslated.
//   * The English prompt is sent to DJ through the player's native "prompt"
//     signal — the same path the current mobile app uses for DJ requests:
//       PromptSignalPayload { user_prompt = 1, input_type = 2 (TEXT) }
//       -> Base64 -> PlayerAPI.sendSignal("prompt", payload)
//     The player advertises this signal while a DJ session is active (including
//     request segments with segment id DI-Segment-1). If the session isn't live,
//     the extension starts the DJ playlist first. The actual DJ backend then
//     picks the music and commentary for the request — tracks, era, mood, count,
//     starting song, deep cuts and all.
//   * Legacy fallback: if the player doesn't expose the "prompt" signal (older
//     clients), the prompt is posted to DJInteractionManagerService's
//     ResolveInteractiveContext endpoint instead.
//   * DJ narration is decoded from the client's own playback metadata, and
//     personalized prompt suggestions come from GetSuggestedPrompts.
//
// Everything is self-contained in this file.
// -----------------------------------------------------------------------------

(function () {
    "use strict";

    // Guard against accidental double-injection in the same renderer.
    if (document.getElementById("djai-host") || window.__djaiChatLoaded) return;
    window.__djaiChatLoaded = true;

    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------

    const DJ_ID_PREFIX = "37i9dQZF1EYkqdzj"; // DJ, DJ X, DJ Livi + other voice variants
    const DJ_PLAYLIST_URI = "spotify:playlist:37i9dQZF1EYkqdzj48dyYq";
    const DJ_API_BASE =
        "https://spclient.wg.spotify.com/dj-interaction-manager/spotify.dj.interactionmanager.v0.DJInteractionManagerService/";
    const DJ_RESOLVE_URL = DJ_API_BASE + "ResolveInteractiveContext";
    const DJ_SUGGESTIONS_URL = DJ_API_BASE + "GetSuggestedPrompts";
    const DJ_ART_URL = "https://lexicon-assets.spotifycdn.com/Your-DJ-Cover-Art-300.png";

    const MAX_INPUT = 500;
    const MAX_HISTORY = 50;
    const REQUEST_TIMEOUT_MS = 30000;
    const TRANSLATE_TIMEOUT_MS = 9000;
    const APPLY_TIMEOUT_MS = 26000;
    const START_DJ_TIMEOUT_MS = 15000;
    const SUGGESTIONS_TTL_MS = 30 * 60 * 1000;
    const INPUT_TYPE_TEXT = 2;
    const PROMPT_SIGNAL_ID = "prompt";

    const LS = {
        history: "djai.history.v1",
        settings: "djai.settings.v1",
        suggestions: "djai.suggestions.v1",
        device: "djai.device.v1",
    };

    // -------------------------------------------------------------------------
    // Localization
    // -------------------------------------------------------------------------

    const STRINGS = {
        ru: {
            title: "DJ AI",
            ariaChat: "Чат с DJ AI",
            online: "В эфире",
            idle: "Готов подобрать музыку",
            welcome:
                "Привет! Я DJ. Напиши, что хочешь услышать, на любом языке — я переведу запрос на английский и попрошу DJ включить подходящее.",
            welcomeIdle: "DJ сейчас не в эфире, но это не проблема: напиши запрос — я включу эфир и передам его DJ.",
            placeholder: "Напиши DJ, что хочешь услышать…",
            send: "Отправить",
            hint: "Enter — отправить · Shift+Enter — перенос",
            translateNote: "Любой язык → English",
            tryLabel: "Попробуй",
            refresh: "Обновить подсказки",
            settings: "Настройки",
            close: "Закрыть чат",
            startDj: "Включить эфир DJ",
            nativeDjAria: "DJ AI — открыть чат",
            nativeDjTooltip: "Открыть чат с DJ AI",
            menuTitle: "Настройки",
            language: "Язык интерфейса",
            clearHistory: "Очистить историю чата",
            privacyNote:
                "Запрос переводится на английский через Google Translate (резерв — MyMemory) и отправляется в Spotify DJ. Имена исполнителей и названия треков уточняются по каталогу Spotify, чтобы перевод не искажал их. Локальные ИИ-модели не используются: без нагрузки на GPU и без фоновых процессов.",
            stageTranslate: "Перевожу запрос на английский…",
            stageStartDj: "Включаю эфир DJ…",
            stagePlay: "Включаю выбранные треки…",
            stageSend: "DJ думает…",
            stageApply: "DJ меняет подборку…",
            directIntro: "Включаю по запросу:",
            albumLabel: "Альбом",
            nowPlaying: "Сейчас играет",
            translatedAs: "Переведено на английский",
            appliedGeneric: "Готово — DJ обновил подборку под твой запрос.",
            acceptedGeneric: "Запрос принят. DJ скоро обновит подборку.",
            errTranslate: "Не удалось перевести запрос. Проверь соединение с интернетом и попробуй ещё раз.",
            errAuth: "Spotify не принял авторизацию. Подожди пару секунд или перезапусти Spotify и попробуй снова.",
            errDevice: "Не удалось определить устройство воспроизведения. Включи музыку на этом компьютере и повтори запрос.",
            errNetwork: "Нет связи с сервером Spotify DJ. Проверь интернет и попробуй ещё раз.",
            errTimeout: "Сервер DJ не ответил вовремя. Попробуй отправить запрос ещё раз.",
            errRate: "Слишком много запросов подряд. Подожди немного и попробуй снова.",
            errForbidden: "Spotify DJ недоступен для этого аккаунта или региона. Нужна подписка Premium и доступ к DJ.",
            errBadRequest: "Spotify DJ не принял запрос. Попробуй переформулировать.",
            errServer: "Сервис Spotify DJ временно недоступен. Попробуй чуть позже.",
            errGeneric: "Не получилось передать запрос. Попробуй ещё раз.",
            errInterrupted: "Запрос был прерван (Spotify перезапускался). Отправь его ещё раз.",
            errStartDj: "Не удалось включить эфир DJ. Попробуй нажать Play на плейлисте DJ.",
            errSignal: "DJ не принял команду. Попробуй включить эфир DJ и повторить запрос.",
            errPlay: "Не удалось включить выбранные треки. Попробуй ещё раз.",
            busy: "DJ уже обрабатывает запрос…",
            suggestionsEmpty: "Подсказки появятся через мгновение…",
            suggestionsLabel: "Персональные подсказки DJ",
        },
        en: {
            title: "DJ AI",
            ariaChat: "Chat with DJ AI",
            online: "On air",
            idle: "Ready to pick your music",
            welcome:
                "Hey, I'm DJ. Tell me what you want to hear in any language — I'll translate it to English and ask DJ to play it.",
            welcomeIdle: "DJ isn't on air right now, but that's fine: send a request and I'll start the session and pass it to DJ.",
            placeholder: "Tell DJ what you want to hear…",
            send: "Send",
            hint: "Enter to send · Shift+Enter for a new line",
            translateNote: "Any language → English",
            tryLabel: "Try",
            refresh: "Refresh suggestions",
            settings: "Settings",
            close: "Close chat",
            startDj: "Start DJ session",
            nativeDjAria: "DJ AI — open chat",
            nativeDjTooltip: "Open the DJ AI chat",
            menuTitle: "Settings",
            language: "Interface language",
            clearHistory: "Clear chat history",
            privacyNote:
                "Your request is translated to English via Google Translate (MyMemory fallback) and sent to Spotify DJ. Artist and track names are verified against the Spotify catalog so translation doesn't garble them. No local AI models, no GPU load and no background processes.",
            stageTranslate: "Translating to English…",
            stageStartDj: "Starting the DJ session…",
            stagePlay: "Starting the requested tracks…",
            stageSend: "DJ is thinking…",
            stageApply: "DJ is changing the mix…",
            directIntro: "Playing your request:",
            albumLabel: "Album",
            nowPlaying: "Now playing",
            translatedAs: "Translated to English",
            appliedGeneric: "Done — DJ refreshed the mix for your request.",
            acceptedGeneric: "Request accepted. DJ will update the mix shortly.",
            errTranslate: "Couldn't translate the request. Check your internet connection and try again.",
            errAuth: "Spotify didn't accept the authorization. Wait a moment or restart Spotify and try again.",
            errDevice: "Couldn't find a playback device. Start playback on this computer and try again.",
            errNetwork: "Can't reach the Spotify DJ service. Check your internet connection and try again.",
            errTimeout: "The DJ service didn't respond in time. Try sending the request again.",
            errRate: "Too many requests in a row. Wait a little and try again.",
            errForbidden: "Spotify DJ isn't available for this account or region. It requires Premium and DJ access.",
            errBadRequest: "Spotify DJ didn't accept the request. Try rephrasing it.",
            errServer: "The Spotify DJ service is temporarily unavailable. Try again a bit later.",
            errGeneric: "Couldn't deliver the request. Please try again.",
            errInterrupted: "The request was interrupted (Spotify restarted). Send it again.",
            errStartDj: "Couldn't start the DJ session. Try pressing Play on the DJ playlist.",
            errSignal: "DJ didn't accept the command. Try starting the DJ session and send it again.",
            errPlay: "Couldn't start the requested tracks. Please try again.",
            busy: "DJ is already working on a request…",
            suggestionsEmpty: "Suggestions will appear in a moment…",
            suggestionsLabel: "DJ's personalized suggestions",
        },
    };

    const ERROR_KEYS = new Set([
        "errTranslate",
        "errAuth",
        "errDevice",
        "errNetwork",
        "errTimeout",
        "errRate",
        "errForbidden",
        "errBadRequest",
        "errServer",
        "errGeneric",
        "errInterrupted",
        "errStartDj",
        "errSignal",
        "errPlay",
    ]);

    const FALLBACK_SUGGESTIONS = [
        { en: "Upbeat music for a workout", ru: "Энергичная музыка для тренировки" },
        { en: "Chill jazz for a relaxing evening", ru: "Спокойный джаз для уютного вечера" },
        { en: "Classic rock from the 80s", ru: "Классический рок 80-х" },
        { en: "Surprise me with something I haven't heard", ru: "Удиви меня чем-нибудь новым" },
    ];

    // -------------------------------------------------------------------------
    // Icons
    // -------------------------------------------------------------------------

    const TOPBAR_ICON =
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
        '<defs><linearGradient id="djai-tb-grad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">' +
        '<stop stop-color="#1ED7BC"/><stop offset=".55" stop-color="#19E68C"/><stop offset="1" stop-color="#0A59B8"/>' +
        "</linearGradient></defs>" +
        '<circle cx="12" cy="12" r="11" fill="url(#djai-tb-grad)"/>' +
        '<path d="M12 5.4c-3.4 0-6 2.4-6 5.5 0 1.8.95 3.05 2.6 3.05h6.8c1.65 0 2.6-1.25 2.6-3.05 0-3.1-2.6-5.5-6-5.5Z" fill="#05261a"/>' +
        '<circle cx="9.7" cy="9.7" r="1.1" fill="#19E68C"/><circle cx="14.3" cy="9.7" r="1.1" fill="#19E68C"/>' +
        '<path d="M9.1 15.1v2.5M12 15.4v2.9M14.9 15.1v2.5" stroke="#05261a" stroke-width="1.6" stroke-linecap="round"/>' +
        "</svg>";

    const MINI_MARK =
        '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true">' +
        '<path d="M12 5.4c-3.4 0-6 2.4-6 5.5 0 1.8.95 3.05 2.6 3.05h6.8c1.65 0 2.6-1.25 2.6-3.05 0-3.1-2.6-5.5-6-5.5Z" fill="#04231a"/>' +
        '<circle cx="9.7" cy="9.7" r="1.05" fill="#19E68C"/><circle cx="14.3" cy="9.7" r="1.05" fill="#19E68C"/>' +
        '<path d="M9.1 15.1v2.5M12 15.4v2.9M14.9 15.1v2.5" stroke="#04231a" stroke-width="1.6" stroke-linecap="round"/>' +
        "</svg>";

    const FALLBACK_LOGO =
        '<svg viewBox="0 0 24 24" width="30" height="30" fill="none" aria-hidden="true">' +
        '<path d="M12 5.4c-3.4 0-6 2.4-6 5.5 0 1.8.95 3.05 2.6 3.05h6.8c1.65 0 2.6-1.25 2.6-3.05 0-3.1-2.6-5.5-6-5.5Z" fill="#04231a"/>' +
        '<circle cx="9.7" cy="9.7" r="1.05" fill="#19E68C"/><circle cx="14.3" cy="9.7" r="1.05" fill="#19E68C"/>' +
        '<path d="M9.1 15.1v2.5M12 15.4v2.9M14.9 15.1v2.5" stroke="#04231a" stroke-width="1.6" stroke-linecap="round"/>' +
        "</svg>";

    const ICONS = {
        play: '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M3 2.2v11.6c0 .55.6.9 1.08.6l9.2-5.8a.7.7 0 0 0 0-1.2l-9.2-5.8A.7.7 0 0 0 3 2.2Z"/></svg>',
        gear: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8.9 19.35a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.54 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.65 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.54h.08A1.7 1.7 0 0 0 10.1 3V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.46 9v.08a1.7 1.7 0 0 0 1.56 1.02H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z"/></svg>',
        close: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
        send: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M3.4 20.4 21.2 12 3.4 3.6l2.1 7.1 9.2 1.3-9.2 1.3-2.1 7.1Z"/></svg>',
        refresh: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
        warn: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5 2.8 19.5h18.4L12 3.5Z"/><path d="M12 9.5v4.5"/><circle cx="12" cy="16.6" r=".8" fill="currentColor" stroke="none"/></svg>',
        note: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M9 18.2V6.4l10-2v11.4a2.8 2.8 0 1 1-1.6-2.5V7.2L10.6 8.5v8.2A2.8 2.8 0 1 1 9 18.2Z"/></svg>',
        trash: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l.8 12.2a1.5 1.5 0 0 0 1.5 1.3h6.4a1.5 1.5 0 0 0 1.5-1.3L17.5 7"/><path d="M10 11v5.5M14 11v5.5"/></svg>',
    };

    // -------------------------------------------------------------------------
    // Small utilities
    // -------------------------------------------------------------------------

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function uid() {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
    }

    function esc(value) {
        return String(value == null ? "" : value)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function normalizeText(value) {
        return String(value || "")
            .trim()
            .replace(/\s+/g, " ")
            .toLowerCase();
    }

    function decodeEntities(value) {
        const s = String(value || "");
        return s
            .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
                const code = parseInt(hex, 16);
                return Number.isFinite(code) ? String.fromCodePoint(code) : _;
            })
            .replace(/&#(\d+);/g, (_, dec) => {
                const code = parseInt(dec, 10);
                return Number.isFinite(code) ? String.fromCodePoint(code) : _;
            })
            .replace(/&quot;/g, '"')
            .replace(/&apos;/g, "'")
            .replace(/&#39;/g, "'")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&amp;/g, "&");
    }

    function readLS(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            return raw == null ? fallback : JSON.parse(raw);
        } catch (e) {
            return fallback;
        }
    }

    function writeLS(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
        } catch (e) {
            // storage may be unavailable or full — the chat still works in memory
        }
    }

    async function fetchWithTimeout(url, options, timeoutMs) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            return await fetch(url, { ...(options || {}), signal: ctrl.signal });
        } finally {
            clearTimeout(timer);
        }
    }

    function makeUserError(key, meta) {
        const err = new Error(key);
        err.userKey = ERROR_KEYS.has(key) ? key : "errGeneric";
        err.meta = meta || null;
        return err;
    }

    // -------------------------------------------------------------------------
    // Protobuf helpers (schema-less, only what these endpoints need)
    // -------------------------------------------------------------------------

    const textEncoder = new TextEncoder();
    const textDecoder = new TextDecoder("utf-8", { fatal: false });

    function pbVarint(value) {
        let n = Number(value) >>> 0;
        const out = [];
        while (n > 0x7f) {
            out.push((n & 0x7f) | 0x80);
            n >>>= 7;
        }
        out.push(n);
        return out;
    }

    function pbString(field, value) {
        const v = String(value == null ? "" : value);
        if (!v) return [];
        const bytes = textEncoder.encode(v);
        return [((field << 3) | 2) >>> 0, ...pbVarint(bytes.length), ...bytes];
    }

    function pbUint(field, value) {
        return [((field << 3) | 0) >>> 0, ...pbVarint(value)];
    }

    function parsePbRepeatedStrings(buffer, wantedField) {
        const bytes = new Uint8Array(buffer);
        const out = [];
        let pos = 0;

        function readVarint() {
            let result = 0;
            let shift = 0;
            while (pos < bytes.length && shift < 35) {
                const b = bytes[pos++];
                result |= (b & 0x7f) << shift;
                if (!(b & 0x80)) return result >>> 0;
                shift += 7;
            }
            throw new Error("bad varint");
        }

        while (pos < bytes.length) {
            const tag = readVarint();
            const field = tag >>> 3;
            const wire = tag & 7;
            if (wire === 2) {
                const len = readVarint();
                const end = pos + len;
                if (end > bytes.length) break;
                if (field === wantedField) out.push(textDecoder.decode(bytes.subarray(pos, end)));
                pos = end;
            } else if (wire === 0) {
                readVarint();
            } else if (wire === 5) {
                pos += 4;
            } else if (wire === 1) {
                pos += 8;
            } else {
                break;
            }
        }
        return out;
    }

    // -------------------------------------------------------------------------
    // Translation (any language -> English, tiny cloud calls only)
    // -------------------------------------------------------------------------

    async function translateText(text, target) {
        let q = String(text || "").trim();
        const tl = target === "ru" ? "ru" : "en";
        if (!q) return { text: "", src: "auto", provider: "none" };
        // Colloquial "something" spellings confuse machine translation, so
        // normalize them to a standard pronoun before sending the request.
        if (tl === "en" && /[а-яё]/i.test(q)) {
            q = q
                .replace(/(^|[^\p{L}])(?:че|чё|чо|что)\s+(?:нить|нибудь)(?![\p{L}])/giu, "$1что-нибудь")
                .replace(/(^|[^\p{L}])(какие|какой|какая|какое|какую|каких)\s+(?:нить|нибудь)(?![\p{L}])/giu, "$1$2-нибудь");
        }

        // Primary: Google Translate's public web endpoint (free, no key).
        try {
            const url =
                "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&dt=t&dj=1&tl=" +
                encodeURIComponent(tl) +
                "&q=" +
                encodeURIComponent(q);
            const res = await fetchWithTimeout(url, { method: "GET", credentials: "omit", cache: "no-store" }, TRANSLATE_TIMEOUT_MS);
            if (res.ok) {
                const data = await res.json();
                const out = Array.isArray(data && data.sentences)
                    ? data.sentences
                          .map((s) => (s && typeof s.trans === "string" ? s.trans : ""))
                          .join("")
                          .trim()
                    : "";
                const src = (data && (data.src || (data.ld_result && data.ld_result.srclangs && data.ld_result.srclangs[0]))) || "auto";
                if (out) return { text: out, src: String(src), provider: "google" };
            }
        } catch (e) {
            // fall through to MyMemory
        }

        // Fallback: MyMemory (free, no key, 500-char input limit).
        try {
            const pair = tl === "en" ? "Autodetect|en" : "en|" + tl;
            const url =
                "https://api.mymemory.translated.net/get?q=" +
                encodeURIComponent(q.slice(0, 500)) +
                "&langpair=" +
                encodeURIComponent(pair);
            const res = await fetchWithTimeout(url, { method: "GET", credentials: "omit", cache: "no-store" }, TRANSLATE_TIMEOUT_MS);
            if (res.ok) {
                const data = await res.json();
                const out = decodeEntities(String((data && data.responseData && data.responseData.translatedText) || "")).trim();
                const status = String((data && data.responseStatus) || "");
                if (out && status === "200" && !/^please select two distinct languages$/i.test(out)) {
                    const detected = (data.responseData && data.responseData.detectedLanguage) || (tl === "en" ? "auto" : "en");
                    return { text: out, src: String(detected), provider: "mymemory" };
                }
                // MyMemory refuses same-language pairs; that usually means the prompt is already English.
                if (tl === "en" && /please select two distinct languages/i.test(out)) {
                    return { text: q, src: "en", provider: "identity" };
                }
            }
        } catch (e) {
            // ignore and report a single clean error below
        }

        throw new Error("translation_failed");
    }

    // -------------------------------------------------------------------------
    // Music catalog entity helpers
    // -------------------------------------------------------------------------

    const GQL_FALLBACK = {
        searchArtists: {
            name: "searchArtists",
            operation: "query",
            sha256Hash: "7bf95d754fdbe32c8b161fbbe54d1ae50974900df4dce4c8f1afcbcad153224d",
            value: null,
        },
        searchTracks: {
            name: "searchTracks",
            operation: "query",
            sha256Hash: "b02683192a98dde7966b5e6655a79eeb62713eab703eda9902c932818dd52751",
            value: null,
        },
        searchSuggestions: {
            name: "searchSuggestions",
            operation: "query",
            sha256Hash: "384b40abf8539c17d0627bc004f87b92b98bead65ff7173f68895633c66b1c06",
            value: null,
        },
    };

    const CYR_TO_LAT = {
        а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y",
        к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f",
        х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
        і: "i", ї: "yi", є: "ye", ґ: "g",
    };

    function transliterate(value) {
        return String(value || "")
            .toLowerCase()
            .replace(/[а-яёіїєґ]/g, (ch) => (CYR_TO_LAT[ch] !== undefined ? CYR_TO_LAT[ch] : ch));
    }

    function normName(value) {
        return transliterate(value)
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "");
    }

    function consonantSkeleton(value) {
        let n = normName(value)
            .replace(/ph/g, "f")
            .replace(/ck|kh/g, "k")
            .replace(/c/g, "k")
            .replace(/q/g, "k")
            .replace(/w/g, "v")
            .replace(/x/g, "ks");
        n = n.replace(/[aeiouy]/g, "").replace(/h/g, "").replace(/(.)\1+/g, "$1");
        return n;
    }

    function levenshtein(a, b) {
        const m = a.length;
        const n = b.length;
        if (!m) return n;
        if (!n) return m;
        let prev = Array.from({ length: n + 1 }, (_, i) => i);
        for (let i = 1; i <= m; i++) {
            const cur = [i];
            for (let j = 1; j <= n; j++) {
                cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            }
            prev = cur;
        }
        return prev[n];
    }

    function stringSim(a, b) {
        const max = Math.max(a.length, b.length);
        return max ? 1 - levenshtein(a, b) / max : 0;
    }

    function commonPrefixLength(a, b) {
        let i = 0;
        const max = Math.min(a.length, b.length);
        while (i < max && a[i] === b[i]) i++;
        return i;
    }

    function nameScore(query, candidate) {
        const qn = normName(query);
        const cn = normName(candidate);
        if (!qn || !cn) return 0;
        let score = stringSim(qn, cn);
        const qs = consonantSkeleton(query);
        const cs = consonantSkeleton(candidate);
        if (qs.length >= 2 && qs === cs) score = Math.max(score, 0.86);
        else if (qs.length >= 3 && cs.length >= 3) score = Math.max(score, stringSim(qs, cs) * 0.8);
        const shorter = qn.length <= cn.length ? qn : cn;
        const longer = qn.length <= cn.length ? cn : qn;
        if (shorter.length >= 4 && longer.indexOf(shorter) === 0 && shorter.length / longer.length >= 0.7) {
            score = Math.max(score, 0.82);
        }
        // Colloquial short forms of a name share a long prefix with the full
        // name even when the endings differ, so reward strong prefix overlap.
        const cp = commonPrefixLength(qn, cn);
        if (shorter.length >= 5 && cp >= 4 && cp < shorter.length && cp >= shorter.length * 0.7) {
            const depth = Math.min(1, cp / 8);
            score = Math.max(score, 0.72 + 0.12 * (cp / shorter.length) * depth);
        }
        return score;
    }

    const GENERIC_STEMS = [
        "music", "muz", "pesn", "pes", "trek", "track", "song", "playlist", "mix", "relax", "rasslab",
        "spokoj", "spokoy", "sleep", "study", "ucheb", "trenirov", "workout", "gym", "party", "vecher",
        "utro", "noch", "leto", "zima", "dozhd", "phonk", "fonk", "jazz", "rock", "rok", "pop", "rap",
        "rep", "classic", "klass", "lofi", "lofy", "house", "techno", "dance", "electronic", "edm",
        "metal", "blues", "soul", "funk", "disco", "ambient", "instrument", "indie", "rnb", "romant",
        "sad", "happy", "upbeat", "chill", "evening", "morning", "night", "summer", "winter", "coffee",
        "coding", "driving", "running", "energy", "energetic", "oldies", "retro", "folk", "country",
        "reggae", "reggaeton", "latin", "punk", "emo", "acoustic", "piano", "guitar", "christmas",
        "halloween", "hits", "best", "top", "new", "fresh", "old", "good", "vibe", "mood", "for", "dlya",
        "the", "some", "any", "hip", "hop", "trap", "drill", "tiktok", "tik", "tok", "newyear", "novogodn", "rozhdestv",
        "son", "sna", "sne", "vesel", "grust", "radost", "schast", "agress", "derzk", "mrachn",
        "tanceval", "bodr", "fun", "cheer", "joy", "lounge", "meditation", "nature", "rain", "ocean",
        "russian", "russk", "soviet", "sovetsk", "foreign", "zarubezhn", "relax", "calm", "soft",
        "slow", "fast", "loud", "quiet", "hard", "heavy", "dark", "light", "warm", "cold", "soulful",
        "dzhaz", "stary", "stara", "staro", "older", "oldest", "novye", "novyh", "novyy", "novaya",
        "novoe", "novinki", "newer", "newest", "populyar", "nepopulyar", "popular", "unpopular",
        "luchsh", "lyubim", "favorite", "favourite", "redkie", "redkih", "redkoe", "rare", "raritety",
        "neizvestn", "zabytye", "zabytyh", "unknown", "forgotten", "rannie", "rannih", "early",
        "earlier", "pozdnie", "pozdnih", "late", "later", "latest", "sovremennye", "modern", "recent",
        "vintage", "deep", "gems", "obscure", "underrated", "kakie", "kakuyu", "kakoy", "kakih", "nit",
        "nibud", "samye", "samyh", "samyy", "samaya", "samoe", "ochen", "prosto", "voobshche", "bolee",
        "menee", "chto", "horoshie", "horoshih", "klassnye", "krutye", "greatest", "horoshee",
        "novuyu", "staruyu", "novogo", "novoy", "starogo", "staroy",
        "dinamichn", "energichn", "drajvov", "drayvov", "kaifov", "kayfov", "ritmichn",
        "zhizneradostn", "zador", "moshchn", "legk", "medlenn", "bystr", "pozitivn", "zhestk",
        "melodichn", "atmosfern", "tantseval", "tants", "danceabl", "dynamic", "lively", "groovy",
        "random", "select", "choose", "pick", "shuffle", "surprise", "different", "school",
        "lyubuyu", "lyuboy", "lyubaya", "lyuboe", "lyubye", "lyubogo", "lyubomu",
        "roka", "roku", "rokom", "roke", "roki", "rokov", "repa", "repu", "repom", "repe",
        "popa", "popu", "popom", "pope", "posledn", "svezh", "nedavn", "perv",
        "albom", "plastink",
    ];

    function isGenericWord(word) {
        const raw = String(word || "").toLowerCase().replace(/ё/g, "е");
        if (raw.length <= 2) return true;
        if (/^\d+(?:s|х|е|ые|ых|х)$/i.test(raw)) return true;
        const tr = transliterate(raw);
        return GENERIC_STEMS.some((stem) => {
            if (raw === stem || tr === stem) return true;
            return stem.length >= 4 && (raw.indexOf(stem) === 0 || tr.indexOf(stem) === 0);
        });
    }

    function isGenericPhrase(phrase) {
        const raw = String(phrase || "").toLowerCase().replace(/ё/g, "е");
        const words = (raw + " " + transliterate(raw)).split(/[^a-zа-я0-9]+/i).filter(Boolean);
        if (!words.length) return true;
        return words.every(isGenericWord);
    }

    function isGenericTokenWord(word) {
        const parts = String(word || "")
            .toLowerCase()
            .replace(/ё/g, "е")
            .split(/[-'’&]+/)
            .filter(Boolean);
        if (!parts.length) return true;
        return parts.every(isGenericWord);
    }

    function stripDecor(value) {
        return String(value || "")
            .replace(/[«»""'`]/g, " ")
            .replace(/[^\p{L}\p{N}\s&+'-]/gu, " ")
            .replace(/\s+/g, " ")
            .trim();
    }

    function stripCommandsForTrack(segment) {
        let s = stripDecor(segment);
        s = s.replace(/\b\d{1,2}\s*(?:трек(?:а|ов|и)?|песн(?:и|ь|ей)?|композиц(?:ии|ий)|tracks?|songs?|tunes?)\b/giu, " ");
        const leadCmd =
            /^(?:(?:включи|включить|поставь|поставить|запусти|сыграй|вруби|дай|давай|please|play|put\s+on|turn\s+on|start|play\s+me|i\s+want\s+to\s+hear|хочу\s+послушать|послушай|послушать)\s+)+/iu;
        const leadNoun = /^(?:(?:песню|трек|композицию|song|track|the\s+song|the\s+track)\s+)+/iu;
        for (let i = 0; i < 3; i++) {
            s = s.replace(leadCmd, "").replace(leadNoun, "").trim();
        }
        return s.replace(/\s+/g, " ").trim();
    }

    function parseMusicRequest(raw) {
        let text = stripDecor(raw);
        let firstTrackText = null;
        let count = null;

        const firstRe =
            /(?:перв(?:ым|ый|ая|ое)|в\s+первую\s+очередь|сначала|сперва|нач(?:ни|нем|нём|ина(?:я|ется|ть)?)\s*(?:с|со)?|first(?:\s+(?:track|song))?|start(?:ing)?\s+with|begin(?:ning)?\s+with)\s*(?:пусть\s+)?(?:трек(?:а|ом|и)?|песн(?:ю|и|ей)?|композици(?:ю|и))?\s*(?:пусть\s+)?(?:будет|играет|звучит|should\s+be|will\s+be|is|be|:|-|—)?\s*(.+)$/iu;
        const fm = text.match(firstRe);
        if (fm && fm[1] && fm[1].trim().length >= 2) {
            firstTrackText = fm[1].replace(/^[\s:\-—]+/, "").replace(/[«»""'`]/g, "").trim();
            text = text.slice(0, fm.index).replace(/[\s\-—:,]+$/, "").trim();
        }

        const countRe = /(\d{1,2})\s*(?:трек(?:а|ов|и)?|песн(?:и|ь|ей)?|композиц(?:ии|ий)|tracks?|songs?|tunes?)/iu;
        let cm = text.match(countRe);
        if (!cm) cm = text.match(/(?:top|first|топ|первые|первых)\s*(\d{1,2})/iu);
        if (!cm) cm = text.match(/^(?:включи|поставь|запусти|сыграй|play|put\s+on|turn\s+on|start)\s+(\d{1,2})\s+(?=\p{L})/iu);
        if (cm) {
            count = Math.max(1, Math.min(30, parseInt(cm[1], 10)));
            text = text.replace(cm[0], " ");
        }

        return { count, firstTrackText, mainText: text.replace(/\s+/g, " ").trim() };
    }

    function splitRequestSegments(mainText) {
        return stripDecor(mainText)
            .split(/\s+(?:и|and|plus|with|along\s+with|а\s+также|вместе\s+с|потом|затем)\s+|\s*[,;]\s*/iu)
            .map((x) => x.trim())
            .filter(Boolean);
    }

    async function catalogSearch(kind, variables) {
        const S = getSpicetify();
        const D = (S && S.GraphQL && S.GraphQL.Definitions) || {};
        const def = D[kind] || GQL_FALLBACK[kind];
        return await S.GraphQL.Request(def, variables);
    }

    async function searchArtistsApi(term, limit) {
        const q = String(term || "").trim();
        if (!q) return [];
        const lim = limit || 5;
        try {
            const r = await catalogSearch("searchArtists", {
                searchTerm: q,
                offset: 0,
                limit: lim,
                numberOfTopResults: lim,
                includeAudiobooks: false,
                includePreReleases: false,
                includeAlbumPreReleases: false,
            });
            return ((r && r.data && r.data.searchV2 && r.data.searchV2.artists && r.data.searchV2.artists.items) || [])
                .map((x) => {
                    const d = (x && x.data) || x || {};
                    return { name: (d.profile && d.profile.name) || d.name || "", uri: d.uri || "" };
                })
                .filter((a) => a.name && a.uri);
        } catch (e) {
            return [];
        }
    }

    async function searchTracksApi(term, limit) {
        const q = String(term || "").trim();
        if (!q) return [];
        const lim = limit || 10;
        try {
            const r = await catalogSearch("searchTracks", {
                searchTerm: q,
                offset: 0,
                limit: lim,
                numberOfTopResults: lim,
                includeAudiobooks: false,
                includePreReleases: false,
                includeAlbumPreReleases: false,
            });
            return ((r && r.data && r.data.searchV2 && r.data.searchV2.tracksV2 && r.data.searchV2.tracksV2.items) || [])
                .map((x) => {
                    const d = (x && x.item && x.item.data) || (x && x.item) || x || {};
                    if (!d.name || !d.uri) return null;
                    const artists = ((d.artists && d.artists.items) || [])
                        .map((a) => {
                            const ad = (a && a.data) || a || {};
                            return { name: (ad.profile && ad.profile.name) || ad.name || "", uri: ad.uri || "" };
                        })
                        .filter((a) => a.name);
                    return { uri: d.uri, name: d.name, artists, artistNames: artists.map((a) => a.name) };
                })
                .filter(Boolean);
        } catch (e) {
            return [];
        }
    }

    let libraryNamesCache = null;

    async function getLibraryNames() {
        if (libraryNamesCache && Date.now() - libraryNamesCache.ts < 120000) return libraryNamesCache.names;
        const names = new Set();
        try {
            const P = getPlatform();
            const root = await P.RootlistAPI.getContents();
            const walk = (node) => {
                if (!node) return;
                if (Array.isArray(node.items)) node.items.forEach(walk);
                let n = node.name;
                if (n && typeof n === "object") n = n.en || Object.values(n)[0];
                if (typeof n === "string" && n.trim()) names.add(n.trim());
            };
            walk(root);
        } catch (e) {
            // ignore
        }
        // Sidebar library rows also expose followed artists, which is useful
        // when the user's spelling is phonetic rather than exact.
        try {
            document
                .querySelectorAll('.main-yourLibraryX-listItem [id^="listrow-title-"], [data-encore-id="listRow"] [id^="listrow-title-"]')
                .forEach((el) => {
                    const txt = (el.textContent || "").trim();
                    if (txt) names.add(txt);
                });
        } catch (e) {
            // ignore
        }
        const ignore = /^(dj|liked songs|local files|your library|create|playlists|artists|downloaded|all|music|podcasts|audiobooks|new releases|recently played|made for you|mix|radio|root|<root>)$/i;
        const arr = [...names].filter((n) => n.length >= 3 && n.length <= 60 && !ignore.test(n) && !/^[<\[]/.test(n));
        libraryNamesCache = { ts: Date.now(), names: arr };
        return arr;
    }

    function bestArtistMatch(phrase, artists) {
        let best = null;
        artists.forEach((a, idx) => {
            const sc = nameScore(phrase, a.name) + (artists.length - idx) * 0.001;
            if (!best || sc > best.score) best = { artist: a, score: sc };
        });
        return best;
    }

    function pickBestArtist(phrase, artists, threshold) {
        const best = bestArtistMatch(phrase, artists);
        return best && best.score >= (threshold || 0.72) ? best.artist : null;
    }

    function simplifyTitle(name) {
        return String(name || "")
            .replace(/\s*[\(\[][^\)\]]*[\)\]]\s*/g, " ")
            .replace(/\s+-\s+.*$/, " ")
            .replace(/\s+/g, " ")
            .trim();
    }

    function bestTrackMatch(phrase, tracks) {
        let best = null;
        tracks.forEach((tr, idx) => {
            const sc =
                Math.max(nameScore(phrase, tr.name), nameScore(phrase, simplifyTitle(tr.name))) +
                (tracks.length - idx) * 0.001;
            if (!best || sc > best.score) best = { track: tr, score: sc };
        });
        return best;
    }

    function pickBestTrack(phrase, tracks, threshold) {
        const best = bestTrackMatch(phrase, tracks);
        return best && best.score >= (threshold || 0.72) ? best.track : null;
    }

    async function resolveTrackMatch(phrase, threshold) {
        const p = String(phrase || "").trim();
        if (!p || isGenericPhrase(p)) return null;
        const tracks = await searchTracksApi(p, 5);
        const best = bestTrackMatch(p, tracks);
        return best && best.score >= (threshold || 0.72) ? best : null;
    }

    async function resolveArtistMatch(phrase, libNames) {
        const p = stripDecor(phrase).trim();
        if (!p || isGenericPhrase(p)) return null;
        const artists = await searchArtistsApi(p, 5);
        const best = bestArtistMatch(p, artists);
        if (best && best.score >= 0.72) return best;

        // Phonetic spelling fallback against the user's own library names:
        // a consonant skeleton match can recover a name from a loose spelling.
        let bestLib = null;
        for (const name of libNames || []) {
            const sc = nameScore(p, name);
            if (sc >= 0.8 && (!bestLib || sc > bestLib.score)) bestLib = { name, score: sc };
        }
        if (bestLib) {
            const libArtists = await searchArtistsApi(bestLib.name, 5);
            const libBest = bestArtistMatch(bestLib.name, libArtists);
            if (libBest && libBest.score >= 0.72) return { artist: libBest.artist, score: Math.max(libBest.score, bestLib.score) };
        }
        return null;
    }

    function catalogArtistMatches(targetName, candidateName) {
        return nameScore(targetName, candidateName) >= 0.72 || normName(targetName) === normName(candidateName);
    }

    const artistCatalogCache = new Map();

    async function artistHasCatalogTracks(artist) {
        if (!artist || !artist.name) return false;
        const key = artist.uri || artist.name.toLowerCase();
        if (artistCatalogCache.has(key)) return artistCatalogCache.get(key);
        let has = false;
        try {
            const tracks = await searchTracksApi(artist.name, 10);
            has = tracks.some((tr) => tr.artists && tr.artists.some((a) => catalogArtistMatches(artist.name, a.name)));
        } catch (e) {
            has = true;
        }
        artistCatalogCache.set(key, has);
        return has;
    }

    async function resolveCatalogCandidate(phrase, libNames) {
        const p = stripCommandsForTrack(phrase);
        if (!p || p.length < 2 || isGenericPhrase(p)) return null;
        // Look up both interpretations in parallel, then pick the stronger match:
        // an artist request resolves to the artist; a song title resolves to the
        // track when its score clearly beats the artist match. Ties go to the artist.
        const [artistMatch, trackMatch] = await Promise.all([resolveArtistMatch(p, libNames), resolveTrackMatch(p)]);
        if (trackMatch && (!artistMatch || trackMatch.score >= artistMatch.score + 0.03)) {
            return { kind: "track", track: trackMatch.track };
        }
        if (artistMatch) {
            // Near-tie: some titles share a name with an empty artist profile.
            // Prefer the track if the artist has no real catalog tracks.
            if (trackMatch && trackMatch.score >= artistMatch.score - 0.04) {
                const hasTracks = await artistHasCatalogTracks(artistMatch.artist);
                if (!hasTracks) return { kind: "track", track: trackMatch.track };
            }
            return { kind: "artist", artist: artistMatch.artist };
        }
        if (trackMatch) return { kind: "track", track: trackMatch.track };
        return null;
    }

    // -------------------------------------------------------------------------
    // Request canonicalization for the DJ prompt signal
    // -------------------------------------------------------------------------
    // Machine translation often garbles proper names (artists and song titles).
    // Before sending the prompt to DJ we locate artist/track mentions in the
    // original text, resolve them against the catalog + user library and rebuild
    // the English prompt with canonical names, while keeping translated modifiers
    // ("old tracks", "but not the most popular ones", etc.).

    const MENTION_TOKEN_RE = /[\p{L}\p{N}]+(?:['’&-][\p{L}\p{N}]+)*|&/gu;
    const MENTION_SPLIT_CONNECTORS = new Set(["и", "and", "plus", "with", "а", "также", "вместе", "потом", "затем"]);
    const BOUNDARY_TRIM_WORDS = new Set(["и", "and", "plus", "with", "а", "также", "вместе", "с", "со", "by", "from", "with", "от", "из", "для", "for", "of", "to", "на", "в", "во", "the"]);
    const LEAD_COMMAND_WORDS = new Set([
        "включи", "включить", "включ", "поставь", "поставить", "постав", "запусти", "запустить", "сыграй", "сыграть",
        "играй", "вруби", "врубить", "дай", "дайте", "давай", "давайте", "заряди", "хочу", "хотим", "послушать",
        "послушай", "послушаем", "услышать", "найди", "найти", "please", "play", "put", "turn", "start", "pump",
        "i", "want", "wanna", "hear", "listen", "find",
    ]);
    const LEAD_NOUN_WORDS = new Set([
        "песню", "песня", "песни", "трек", "треки", "трека", "композицию", "композиции", "подборку", "подборка",
        "плейлист", "сборник", "song", "songs", "track", "tracks", "music", "музыку", "музыка", "музыки",
        "tune", "tunes", "playlist", "mix",
    ]);
    const MENTION_STOP_WORDS = new Set(
        (
            "включи включить включ поставь поставить постав запусти запустить сыграй сыграть играй вруби врубить дай дайте давай давайте " +
            "хочу хотим послушать послушай послушаем услышать заряди найди найти мне нам пожалуйста " +
            "какие какую какой каких какие-то какой-то какие-нибудь что-нибудь что-то чего нить нибудь нито либо че чо чет хоть что сейчас немного пару несколько штук " +
            "типу типа наподобие starting beginning first then also " +
            "пусть будет первым первый первая первое сначала сперва начни начиная начнем начнём " +
            "трек трека треков треки треками песню песня песни песен песней композицию композиции композиций подборку подборка сборник плейлист " +
            "исполнителя исполнитель исполнителей артиста артист артистов группы группа группу " +
            "и а но не с со в во на из от до по для под чтобы также потом затем подряд ещё еще только лишь все всё его ее её их " +
            "the a an some any please play put on turn start music song songs track tracks tune tunes playlist mix me us i want wanna listen to hear " +
            "of for with and plus but not just only stuff something anything my more again from by artist artists band number top " +
            "it its is are be this that these those like &"
        ).split(/\s+/)
    );
    const GENERIC_NOUN_STEMS = ["трек", "песн", "музык", "композиц", "подборк", "плейлист", "сборник", "track", "song", "music", "tune", "playlist", "mix"];

    function normalizeTokenWord(word) {
        return String(word || "")
            .toLowerCase()
            .replace(/ё/g, "е");
    }

    function tokenizeMentions(text) {
        const src = String(text || "");
        const tokens = [];
        MENTION_TOKEN_RE.lastIndex = 0;
        let m;
        while ((m = MENTION_TOKEN_RE.exec(src))) {
            tokens.push({
                word: m[0],
                lower: normalizeTokenWord(m[0]),
                start: m.index,
                end: m.index + m[0].length,
            });
        }
        return tokens;
    }

    function isGenericNounToken(tok) {
        const l = normalizeTokenWord(tok.word || tok.lower);
        const tr = transliterate(l);
        return GENERIC_NOUN_STEMS.some((st) => l.indexOf(st) === 0 || tr.indexOf(st) === 0);
    }

    function isMentionFiller(tok) {
        const l = tok.lower !== undefined ? normalizeTokenWord(tok.lower) : normalizeTokenWord(tok.word);
        if (MENTION_STOP_WORDS.has(l)) return true;
        if (isGenericNounToken(tok)) return true;
        const parts = l.split(/[-'’&]+/).filter(Boolean);
        return parts.length > 1 && parts.every((p) => MENTION_STOP_WORDS.has(p) || isGenericNounToken({ word: p }));
    }

    function isIgnorableForMention(tok) {
        return isMentionFiller(tok) || isGenericTokenWord(tok.word);
    }

    function isMentionBoundaryFiller(tok) {
        const l = normalizeTokenWord(tok.lower);
        if (l === "the" || l === "a" || l === "an") return false;
        return isMentionFiller(tok);
    }

    // Pronouns and question words often sit next to an artist name in natural
    // phrases but are never part of the artist's name, so they cannot be
    // included in an artist mention span.
    const MENTION_EDGE_NOISE = new Set([
        "я", "ты", "он", "она", "оно", "мы", "вы", "они", "меня", "тебя", "нас", "вас",
        "мне", "тебе", "ему", "ей", "нам", "вам", "им", "это", "этот", "эта", "эти",
        "тот", "та", "те", "такой", "такая", "такое", "такие", "какой", "какая", "какое",
        "какие", "какую", "каких", "какого", "который", "которая", "которое", "которые",
        "кто", "что", "чем", "чего", "где", "когда", "как", "так", "там", "тут", "вот",
        "ну", "же", "ли", "бы", "уже", "еще", "ещё", "даже", "ведь", "или", "либо", "то",
        "че", "чо", "чет", "нить", "нибудь",
    ]);

    function isArtistMentionEdgeNoise(tok) {
        if (!tok) return true;
        const l = normalizeTokenWord(tok.lower !== undefined ? tok.lower : tok.word);
        return MENTION_EDGE_NOISE.has(l) || isMentionBoundaryFiller(tok);
    }

    function isLeftoverFiller(tok) {
        if (isMentionFiller(tok)) return true;
        return /^\d+$/.test(normalizeTokenWord(tok.lower));
    }

    function stripLeadingCommandTokens(tokens) {
        let i = 0;
        while (i < tokens.length) {
            const w = normalizeTokenWord(tokens[i].lower);
            if (LEAD_COMMAND_WORDS.has(w) || LEAD_NOUN_WORDS.has(w)) {
                i++;
                continue;
            }
            if (w === "me" || w === "us" || w === "мне" || w === "нам" || w === "on" || w === "to" || w === "some" || w === "any" || w === "a" || w === "an" || w === "пожалуйста" || w === "please") {
                i++;
                continue;
            }
            if (w === "the") {
                const nw = tokens[i + 1] ? normalizeTokenWord(tokens[i + 1].lower) : "";
                if (LEAD_NOUN_WORDS.has(nw) || nw === "best" || nw === "new" || nw === "old" || nw === "latest" || nw === "greatest" || nw === "most" || nw === "top") {
                    i++;
                    continue;
                }
                break;
            }
            break;
        }
        return tokens.slice(i);
    }

    async function analyzeSegmentEntities(segTokens, libNames) {
        const base = stripLeadingCommandTokens(segTokens);
        const mentions = [];
        if (!base.length) return { mentions };

        // 1) Whole segment as one artist or track.
        const basePhrase = base.map((t) => t.word).join(" ");
        const whole = await resolveCatalogCandidate(basePhrase, libNames);
        if (whole) {
            mentions.push({
                startGi: base[0].gi,
                endGi: base[base.length - 1].gi,
                kind: whole.kind,
                artist: whole.artist || null,
                track: whole.track || null,
            });
            return { mentions };
        }

        // 2) Entity embedded in modifiers (e.g. "old tracks by ..." in any language).
        const n = base.length;
        const seen = new Set();
        const candidates = [];
        const maxLen = Math.min(5, n);
        for (let len = maxLen; len >= 1; len--) {
            for (let i = 0; i + len <= n; i++) {
                const slice = base.slice(i, i + len);
                if (isMentionBoundaryFiller(slice[0]) || isMentionBoundaryFiller(slice[len - 1])) continue;
                if (!slice.some((t) => !isIgnorableForMention(t))) continue;
                const phrase = slice.map((t) => t.word).join(" ");
                const key = phrase.toLowerCase();
                if (seen.has(key)) continue;
                seen.add(key);
                candidates.push({
                    i,
                    len,
                    phrase,
                    nonGeneric: slice.filter((t) => !isIgnorableForMention(t)).length,
                });
            }
        }
        candidates.sort((a, b) => b.nonGeneric - a.nonGeneric || b.len - a.len);
        const limited = candidates.slice(0, 6);
        const hits = [];
        await Promise.all(
            limited.map(async (c) => {
                const best = await resolveArtistMatch(c.phrase, libNames).catch(() => null);
                if (!best) return;
                const minScore = c.len === 1 ? 0.72 : 0.8;
                if (best.score < minScore) return;
                hits.push({ ...c, artist: best.artist, score: best.score });
            })
        );
        hits.sort((a, b) => b.score + b.len * 0.02 - (a.score + a.len * 0.02));
        const used = new Set();
        for (const h of hits) {
            if (mentions.length >= 3) break;
            let overlap = false;
            for (let k = h.i; k < h.i + h.len; k++) {
                if (used.has(k)) {
                    overlap = true;
                    break;
                }
            }
            if (overlap) continue;
            for (let k = h.i; k < h.i + h.len; k++) used.add(k);
            mentions.push({
                startGi: base[h.i].gi,
                endGi: base[h.i + h.len - 1].gi,
                kind: "artist",
                artist: h.artist,
                track: null,
            });
        }
        return { mentions };
    }

    async function analyzeRequestEntities(raw) {
        const parsed = parseMusicRequest(raw);
        const libNames = await getLibraryNames();
        if (isAlbumRequest(raw)) {
            const requestedAlbum = await extractRequestedAlbum(raw, libNames).catch(() => null);
            return {
                parsed,
                explicitArtists: [],
                explicitTracks: [],
                firstTrack: null,
                requestedTracks: [],
                requestedAlbum,
                albumRequest: true,
                hasEntities: false,
                hasModifiers: false,
                modifierText: "",
            };
        }
        const allTokens = tokenizeMentions(parsed.mainText).map((t, idx) => ({ ...t, gi: idx }));

        const segments = [];
        let current = [];
        for (const tok of allTokens) {
            if (MENTION_SPLIT_CONNECTORS.has(tok.lower)) {
                if (current.length) {
                    segments.push(current);
                    current = [];
                }
                continue;
            }
            current.push(tok);
        }
        if (current.length) segments.push(current);

        const explicitArtists = [];
        const explicitTracks = [];
        const mentionGis = new Set();
        const addArtist = (a) => {
            if (a && a.uri && !explicitArtists.some((x) => x.uri === a.uri)) explicitArtists.push(a);
        };
        const addTrack = (tr) => {
            if (tr && tr.uri && !explicitTracks.some((x) => x.uri === tr.uri)) explicitTracks.push(tr);
        };

        const firstTrackPromise = parsed.firstTrackText
            ? resolveTrackMatch(parsed.firstTrackText, 0.68)
                  .then((m) => (m && m.track) || null)
                  .catch(() => null)
            : Promise.resolve(null);

        const segResults = await Promise.all(
            segments.map((seg) => analyzeSegmentEntities(seg, libNames).catch(() => ({ mentions: [] })))
        );
        let anyMention = false;
        for (const res of segResults) {
            for (const m of res.mentions || []) {
                anyMention = true;
                for (let gi = m.startGi; gi <= m.endGi; gi++) mentionGis.add(gi);
                if (m.kind === "artist") addArtist(m.artist);
                else if (m.kind === "track") addTrack(m.track);
            }
        }

        // A split phrase can still be a single song title ("You and I").
        if (!anyMention && segments.length > 1) {
            const wholePhrase = allTokens.map((t) => t.word).join(" ");
            const wholeClean = stripCommandsForTrack(wholePhrase);
            if (wholeClean && !isGenericPhrase(wholeClean)) {
                const tm = await resolveTrackMatch(wholeClean, 0.86).catch(() => null);
                if (tm) {
                    addTrack(tm.track);
                    for (const tok of allTokens) mentionGis.add(tok.gi);
                    anyMention = true;
                }
            }
        }

        const firstTrack = await firstTrackPromise;

        const leftover = allTokens.filter((tok) => !mentionGis.has(tok.gi) && !isLeftoverFiller(tok));
        const modWords = allTokens
            .filter((tok) => !mentionGis.has(tok.gi) && !MENTION_SPLIT_CONNECTORS.has(tok.lower))
            .map((tok) => tok.word);
        while (modWords.length && BOUNDARY_TRIM_WORDS.has(normalizeTokenWord(modWords[0]))) modWords.shift();
        while (modWords.length && BOUNDARY_TRIM_WORDS.has(normalizeTokenWord(modWords[modWords.length - 1]))) modWords.pop();

        const requestedTracks = await extractRequestedTracks(raw, libNames).catch(() => []);

        return {
            parsed,
            explicitArtists,
            explicitTracks,
            firstTrack,
            requestedTracks,
            requestedAlbum: null,
            albumRequest: false,
            hasEntities: explicitArtists.length > 0 || explicitTracks.length > 0 || !!firstTrack,
            hasModifiers: leftover.length > 0,
            modifierText: modWords.join(" ").trim(),
        };
    }

    // -------------------------------------------------------------------------
    // Exact track list extraction (for requests that name specific songs)
    // -------------------------------------------------------------------------
    // DJ handles artists, eras, moods and "N tracks starting with X" well, but it
    // cannot reliably play an explicit list of several named tracks. For requests
    // that name concrete song titles we resolve each title against the catalog
    // (using artist mentions in the request as context) and start those tracks
    // directly; everything else keeps going to DJ through the prompt signal.

    function trackMatchesArtist(track, artist) {
        if (!track || !artist) return false;
        return !!(track.artists || []).some((a) => catalogArtistMatches(artist.name, a.name));
    }

    function splitRawIntoExtractSegments(raw) {
        const src = String(raw || "");
        const tokens = tokenizeMentions(src);
        const segments = [];
        let cur = [];
        let prevEnd = null;
        for (const tok of tokens) {
            const gap = prevEnd === null ? "" : src.slice(prevEnd, tok.start);
            const boundary = /[,;:—–]/.test(gap) || /(^|\s)-(?=\s|$)/.test(gap) || /\n/.test(gap);
            const connector = MENTION_SPLIT_CONNECTORS.has(tok.lower) || tok.lower === "then" || tok.lower === "also";
            if (boundary || connector) {
                if (cur.length) {
                    segments.push(cur);
                    cur = [];
                }
                prevEnd = tok.end;
                if (connector) continue;
            }
            cur.push(tok);
            prevEnd = tok.end;
        }
        if (cur.length) segments.push(cur);
        return segments;
    }

    async function tryWholePhraseTrack(raw, libNames) {
        const cleaned = stripCommandsForTrack(raw);
        if (!cleaned || cleaned.length < 3 || isGenericPhrase(cleaned)) return null;
        const [artistMatch, trackMatch] = await Promise.all([
            resolveArtistMatch(cleaned, libNames).catch(() => null),
            resolveTrackMatch(cleaned, 0.88).catch(() => null),
        ]);
        if (!trackMatch) return null;
        if (artistMatch && artistMatch.score >= trackMatch.score - 0.05) {
            const hasTracks = await artistHasCatalogTracks(artistMatch.artist).catch(() => true);
            if (hasTracks) return null;
        }
        return trackMatch.track;
    }

    async function findLibraryArtistMentions(tokens, libNames) {
        if (!libNames || !libNames.length) return [];
        const n = tokens.length;
        const cands = [];
        for (let len = 1; len <= Math.min(3, n); len++) {
            for (let i = 0; i + len <= n; i++) {
                const slice = tokens.slice(i, i + len);
                if (isArtistMentionEdgeNoise(slice[0]) || isArtistMentionEdgeNoise(slice[len - 1])) continue;
                if (!slice.some((t) => !isIgnorableForMention(t))) continue;
                const phrase = slice.map((t) => t.word).join(" ");
                if (phrase.replace(/[^\p{L}\p{N}]/gu, "").length < 3) continue;
                const ranked = [];
                for (const name of libNames) {
                    const sc = nameScore(phrase, name);
                    if (sc >= 0.82) ranked.push({ name, score: sc });
                }
                if (!ranked.length) continue;
                ranked.sort((a, b) => b.score - a.score);
                const names = [];
                const seenNames = new Set();
                for (const r of ranked) {
                    const key = r.name.toLowerCase();
                    if (seenNames.has(key)) continue;
                    seenNames.add(key);
                    names.push(r);
                    if (names.length >= 4) break;
                }
                cands.push({ start: i, end: i + len - 1, len, phrase, libNames: names, score: names[0].score });
            }
        }
        cands.sort((a, b) => b.score + b.len * 0.02 - (a.score + a.len * 0.02));
        const used = new Set();
        const mentions = [];
        for (const c of cands) {
            let overlap = false;
            for (let k = c.start; k <= c.end; k++) {
                if (used.has(k)) {
                    overlap = true;
                    break;
                }
            }
            if (overlap) continue;
            let artist = null;
            for (const ln of c.libNames) {
                try {
                    const artists = await searchArtistsApi(ln.name, 5);
                    const best = bestArtistMatch(ln.name, artists);
                    if (best && best.score >= 0.72) {
                        artist = best.artist;
                        break;
                    }
                } catch (e) {
                    artist = null;
                }
            }
            if (!artist) continue;
            for (let k = c.start; k <= c.end; k++) used.add(k);
            mentions.push({
                start: c.start,
                end: c.end,
                len: c.len,
                phrase: c.phrase,
                artist,
                score: c.score,
                fromLibrary: true,
            });
            if (mentions.length >= 2) break;
        }
        return mentions;
    }

    async function findApiArtistCandidates(tokens) {
        const n = tokens.length;
        const singleCands = [];
        const multiCands = [];
        const seen = new Set();
        const addCand = (list, start, len, phrase) => {
            const key = phrase.toLowerCase();
            if (seen.has(key)) return;
            seen.add(key);
            list.push({ start, end: start + len - 1, len, phrase });
        };
        for (let i = 0; i < n; i++) {
            const tok = tokens[i];
            if (isArtistMentionEdgeNoise(tok) || isIgnorableForMention(tok)) continue;
            if (tok.word.length < 3) continue;
            addCand(singleCands, i, 1, tok.word);
        }
        for (let len = 2; len <= Math.min(4, n); len++) {
            for (let i = 0; i + len <= n; i++) {
                const slice = tokens.slice(i, i + len);
                if (isArtistMentionEdgeNoise(slice[0]) || isArtistMentionEdgeNoise(slice[len - 1])) continue;
                if (!slice.some((t) => !isIgnorableForMention(t))) continue;
                addCand(multiCands, i, len, slice.map((t) => t.word).join(" "));
            }
        }
        multiCands.sort((a, b) => b.len - a.len || a.start - b.start);
        const limited = singleCands.slice(0, 7).concat(multiCands.slice(0, 6));
        const hits = [];
        await Promise.all(
            limited.map(async (c) => {
                let artists = [];
                try {
                    artists = await searchArtistsApi(c.phrase, 5);
                } catch (e) {
                    return;
                }
                const best = bestArtistMatch(c.phrase, artists);
                const minScore = c.len === 1 ? 0.74 : 0.8;
                if (!best || best.score < minScore) return;
                hits.push({ ...c, artist: best.artist, score: best.score, fromLibrary: false });
            })
        );
        return hits;
    }

    async function resolveTrackSpan(phrase, contextArtist) {
        const p = String(phrase || "").trim();
        if (!p || p.length < 2 || isGenericPhrase(p)) return null;
        let list = [];
        try {
            list = await searchTracksApi(p, 6);
        } catch (e) {
            return null;
        }
        let best = null;
        list.forEach((tr, idx) => {
            const titleScore = Math.max(nameScore(p, tr.name), nameScore(p, simplifyTitle(tr.name)));
            if (titleScore < 0.74) return;
            const ctxMatched = !!(contextArtist && trackMatchesArtist(tr, contextArtist));
            const rank = titleScore + (ctxMatched ? 0.06 : 0) + (list.length - idx) * 0.001;
            if (!best || rank > best.rank) best = { track: tr, titleScore, ctxMatched, rank };
        });
        return best;
    }

    async function extractTracksFromSegment(segTokens, libNames, priorContextArtists) {
        const base = stripLeadingCommandTokens(segTokens);
        if (!base.length) return { tracks: [], artists: [], contextArtists: priorContextArtists };
        const n = base.length;

        const libraryMentions = await findLibraryArtistMentions(base, libNames);
        const libCovered = new Set();
        for (const m of libraryMentions) {
            for (let k = m.start; k <= m.end; k++) libCovered.add(k);
        }
        const apiArtistHits = libraryMentions.length ? [] : await findApiArtistCandidates(base);
        const artistCandidates = libraryMentions
            .concat(apiArtistHits)
            .map((m) => ({
                type: "artist",
                start: m.start,
                end: m.end,
                len: m.len,
                phrase: m.phrase,
                artist: m.artist,
                fromLibrary: !!m.fromLibrary,
                score: m.score + m.len * 0.02 + (m.fromLibrary ? 0.03 : 0),
            }));

        const chooseContextArtist = (spanStart, spanEnd) => {
            const outside = artistCandidates.filter((c) => c.end < spanStart || c.start > spanEnd);
            const lib = outside.filter((c) => c.fromLibrary).sort((a, b) => b.score - a.score)[0];
            if (lib) return lib.artist;
            const strongMulti = outside.filter((c) => c.len >= 2 && c.score >= 0.9).sort((a, b) => b.score - a.score)[0];
            if (strongMulti) return strongMulti.artist;
            if (priorContextArtists && priorContextArtists.length) return priorContextArtists[0];
            const top = outside.slice().sort((a, b) => b.score - a.score)[0];
            return top ? top.artist : null;
        };

        const rawTrackCands = [];
        const seenPhrases = new Set();
        for (let len = 1; len <= Math.min(6, n); len++) {
            for (let i = 0; i + len <= n; i++) {
                const end = i + len - 1;
                let containsLib = false;
                for (let k = i; k <= end; k++) {
                    if (libCovered.has(k)) {
                        containsLib = true;
                        break;
                    }
                }
                if (containsLib) continue;
                const slice = base.slice(i, i + len);
                // Trim only leading/trailing filler words; keep articles and
                // short connectors inside a title ("Shape of You", "The Next
                // Episode") so the catalog search gets the actual song title.
                let ts = 0;
                let te = len - 1;
                while (ts <= te && isMentionBoundaryFiller(slice[ts])) ts++;
                while (te >= ts && isMentionBoundaryFiller(slice[te])) te--;
                if (ts > te) continue;
                const kept = slice.slice(ts, te + 1);
                if (!kept.some((t) => !isIgnorableForMention(t))) continue;
                const contentIdx = [];
                kept.forEach((t, off) => {
                    if (!isMentionFiller(t)) contentIdx.push(i + ts + off);
                });
                const phrase = kept.map((t) => t.word).join(" ").trim();
                if (!phrase || phrase.replace(/[^\p{L}\p{N}]/gu, "").length < 2 || isGenericPhrase(phrase)) continue;
                if (contentIdx.length === 1) {
                    const only = contentIdx[0];
                    const partOfPaddedArtist = apiArtistHits.some(
                        (h) =>
                            h.len >= 2 &&
                            h.start <= only &&
                            only <= h.end &&
                            base.slice(h.start, h.end + 1).every((t, off) => h.start + off === only || isIgnorableForMention(t))
                    );
                    if (partOfPaddedArtist) continue;
                }
                const key = phrase.toLowerCase();
                if (seenPhrases.has(key)) continue;
                seenPhrases.add(key);
                rawTrackCands.push({
                    start: i,
                    end,
                    len,
                    phrase,
                    nonGeneric: slice.filter((t) => !isIgnorableForMention(t)).length,
                });
            }
        }
        rawTrackCands.sort((a, b) => b.nonGeneric - a.nonGeneric || b.len - a.len || a.start - b.start);
        const trackCandidates = [];
        await Promise.all(
            rawTrackCands.slice(0, 10).map(async (c) => {
                const ctxArtist = chooseContextArtist(c.start, c.end);
                const hit = await resolveTrackSpan(c.phrase, ctxArtist);
                if (!hit) return;
                const score = hit.titleScore + c.len * 0.02 + (hit.ctxMatched ? 0.05 : ctxArtist ? -0.02 : 0);
                trackCandidates.push({
                    type: "track",
                    start: c.start,
                    end: c.end,
                    len: c.len,
                    phrase: c.phrase,
                    track: hit.track,
                    titleScore: hit.titleScore,
                    ctxMatched: hit.ctxMatched,
                    score,
                });
            })
        );

        const all = artistCandidates.concat(trackCandidates);
        all.sort((a, b) => b.score - a.score || a.start - b.start);
        const used = new Set();
        const selected = [];
        for (const cand of all) {
            if (selected.length >= 6) break;
            let overlap = false;
            for (let k = cand.start; k <= cand.end; k++) {
                if (used.has(k)) {
                    overlap = true;
                    break;
                }
            }
            if (overlap) continue;
            if (cand.type === "artist" && !cand.fromLibrary) {
                const competing = trackCandidates.find(
                    (t) => !(t.end < cand.start || t.start > cand.end) && Math.abs(t.score - cand.score) <= 0.06
                );
                if (competing) {
                    const hasTracks = await artistHasCatalogTracks(cand.artist);
                    if (!hasTracks) continue;
                }
            }
            if (cand.type === "track" && cand.titleScore < 0.95 && !cand.ctxMatched) {
                // A fuzzy title match overlapping a plausible artist name is
                // usually the artist being asked for (a loose short form of the
                // name accidentally resembles some other song title).
                const rivals = artistCandidates
                    .filter((a) => !(a.end < cand.start || a.start > cand.end) && a.score >= cand.score - 0.12)
                    .sort((a, b) => b.score - a.score);
                let preferArtist = false;
                for (const a of rivals) {
                    if (await artistHasCatalogTracks(a.artist)) {
                        preferArtist = true;
                        break;
                    }
                }
                if (preferArtist) continue;
            }
            if (cand.type === "track" && !cand.ctxMatched) {
                // A single word that is only part of a longer artist name is not
                // a song title ("first last name" split into word matches).
                const covering = artistCandidates
                    .filter((a) => a.len > cand.len && a.start <= cand.start && a.end >= cand.end)
                    .sort((a, b) => b.len - a.len);
                let insideArtist = false;
                for (const a of covering) {
                    if (await artistHasCatalogTracks(a.artist)) {
                        insideArtist = true;
                        break;
                    }
                }
                if (insideArtist) continue;
            }
            for (let k = cand.start; k <= cand.end; k++) used.add(k);
            selected.push(cand);
        }

        const selectedArtists = selected.filter((c) => c.type === "artist").sort((a, b) => a.start - b.start);
        const selectedTracks = selected.filter((c) => c.type === "track").sort((a, b) => a.start - b.start);
        const nextContext = selectedArtists.length ? selectedArtists.map((c) => c.artist) : priorContextArtists;
        return {
            tracks: selectedTracks.map((c) => c.track),
            artists: selectedArtists.map((c) => c.artist),
            contextArtists: nextContext,
        };
    }

    async function extractRequestedTracks(raw, libNames) {
        const whole = await tryWholePhraseTrack(raw, libNames).catch(() => null);
        if (whole) return [whole];

        const segments = splitRawIntoExtractSegments(raw);
        const tracks = [];
        let contextArtists = [];
        for (const seg of segments) {
            const res = await extractTracksFromSegment(seg, libNames, contextArtists).catch(() => null);
            if (!res) continue;
            contextArtists = res.contextArtists || contextArtists;
            for (const tr of res.tracks || []) {
                if (tr && tr.uri && !tracks.some((x) => x.uri === tr.uri)) tracks.push(tr);
            }
            if (tracks.length >= 20) break;
        }
        return tracks;
    }

    // -------------------------------------------------------------------------
    // Album request extraction (play a whole album)
    // -------------------------------------------------------------------------
    // DJ is not an album player, so requests like "play album X by Y" are
    // resolved against Spotify search suggestions and started as an album
    // context, which keeps the album's own track order.

    function isAlbumRequest(raw) {
        const text = String(raw || "").toLowerCase().replace(/ё/g, "е");
        return /(^|[^\p{L}])(?:альбом\p{L}*|пластинк\p{L}*|album(?:'s|s)?)(?=$|[^\p{L}])/iu.test(text);
    }

    function isAlbumKeywordToken(tok) {
        if (!tok) return false;
        const l = normalizeTokenWord(tok.lower !== undefined ? tok.lower : tok.word);
        const tr = transliterate(l);
        return /^альбом/.test(l) || /^albom/.test(tr) || /^album/.test(l) || /^пластинк/.test(l) || /^plastink/.test(tr);
    }

    async function searchAlbumCandidates(term, limit) {
        const q = String(term || "").trim();
        if (!q) return [];
        const lim = limit || 20;
        let r;
        try {
            r = await catalogSearch("searchSuggestions", { query: q, limit: lim });
        } catch (e) {
            return [];
        }
        const items =
            (r && r.data && r.data.searchV2 && r.data.searchV2.topResultsV2 && r.data.searchV2.topResultsV2.itemsV2) || [];
        const out = [];
        const seen = new Set();
        items.forEach((entry) => {
            const it = (entry && entry.item) || {};
            const d = it.data || {};
            const type = String(it.__typename || d.__typename || "");
            if (type.indexOf("Album") === -1 && d.__typename !== "Album") return;
            const uri = String(d.uri || "");
            const name = String(d.name || "").trim();
            if (!name || uri.indexOf("spotify:album:") !== 0 || seen.has(uri)) return;
            seen.add(uri);
            const artists = ((d.artists && d.artists.items) || [])
                .map((a) => {
                    const ad = (a && a.data) || a || {};
                    const profile = ad.profile || {};
                    return { name: String(profile.name || ad.name || "").trim(), uri: String(ad.uri || "") };
                })
                .filter((a) => a.name);
            out.push({ uri, name, artists, artistNames: artists.map((a) => a.name) });
        });
        return out;
    }

    function albumMatchesArtist(album, artist) {
        if (!album || !artist) return false;
        return (album.artists || []).some((a) => catalogArtistMatches(artist.name, a.name));
    }

    function stripLeadingArticleText(value) {
        return String(value || "")
            .replace(/^(?:the|a|an)\s+/i, "")
            .trim();
    }

    function albumTitleScore(query, albumName) {
        const q = String(query || "").trim();
        const n = String(albumName || "").trim();
        if (!q || !n) return 0;
        const qs = stripLeadingArticleText(q);
        const ns = stripLeadingArticleText(n);
        const simplified = simplifyTitle(n);
        return Math.max(
            nameScore(q, n),
            nameScore(qs, ns),
            nameScore(q, simplified),
            nameScore(qs, stripLeadingArticleText(simplified))
        );
    }

    function trimPhraseTokens(tokens) {
        const out = tokens.slice();
        while (out.length && isArtistMentionEdgeNoise(out[0])) out.shift();
        while (out.length && isArtistMentionEdgeNoise(out[out.length - 1])) out.pop();
        return out;
    }

    const ALBUM_EDITION_RE = /[\(\[]|\b(?:remix|remixes|deluxe|expanded|bonus|live|acoustic|instrumental|sped\s*up|slowed|nightcore|version|edition)\b/iu;

    async function extractRequestedAlbum(raw, libNames) {
        const src = String(raw || "");
        if (!isAlbumRequest(src)) return null;
        const tokens = stripLeadingCommandTokens(tokenizeMentions(src)).filter((t) => !isAlbumKeywordToken(t));
        if (!tokens.length) return null;

        const interpretations = [];
        const seenInterp = new Set();
        const addInterp = (artist, titleTokens) => {
            const trimmed = trimPhraseTokens(titleTokens);
            if (!trimmed.length) return;
            const titleText = trimmed.map((t) => t.word).join(" ").trim();
            if (titleText.replace(/[^\p{L}\p{N}]/gu, "").length < 2 || isGenericPhrase(titleText)) return;
            const key = (artist ? artist.name : "") + "|" + titleText.toLowerCase();
            if (seenInterp.has(key)) return;
            seenInterp.add(key);
            interpretations.push({ artist: artist || null, titleText });
        };

        // Interpretation 1: the whole phrase is the album title.
        addInterp(null, tokens);

        // Interpretations 2+: a known library artist plus the remaining title.
        const libMentions = await findLibraryArtistMentions(tokens, libNames).catch(() => []);
        libMentions.slice(0, 2).forEach((m) => {
            const covered = new Set();
            for (let k = m.start; k <= m.end; k++) covered.add(k);
            addInterp(m.artist, tokens.filter((t, idx) => !covered.has(idx)));
        });

        // Without a library artist, try catalog artist mentions too.
        if (!libMentions.length) {
            const apiHits = await findApiArtistCandidates(tokens).catch(() => []);
            apiHits
                .slice()
                .sort((a, b) => b.score + b.len * 0.02 - (a.score + a.len * 0.02))
                .slice(0, 2)
                .forEach((m) => {
                    const covered = new Set();
                    for (let k = m.start; k <= m.end; k++) covered.add(k);
                    addInterp(m.artist, tokens.filter((t, idx) => !covered.has(idx)));
                });
        }
        if (!interpretations.length) return null;

        const queryFor = (interp) => (interp.artist ? interp.artist.name + " " + interp.titleText : interp.titleText);
        const queries = [...new Set(interpretations.map(queryFor))];
        const resultLists = await Promise.all(queries.map((q) => searchAlbumCandidates(q, 20)));
        const listByQuery = new Map();
        queries.forEach((q, i) => listByQuery.set(q, resultLists[i] || []));

        const bestByUri = new Map();
        interpretations.forEach((interp) => {
            const list = listByQuery.get(queryFor(interp)) || [];
            const queryHasEdition = ALBUM_EDITION_RE.test(interp.titleText);
            list.forEach((album, idx) => {
                const titleScore = albumTitleScore(interp.titleText, album.name);
                if (titleScore < 0.74) return;
                const artistMatched = !!(interp.artist && albumMatchesArtist(album, interp.artist));
                const albumIsEdition = ALBUM_EDITION_RE.test(album.name);
                const editionPenalty = albumIsEdition && !queryHasEdition ? 0.03 : 0;
                const editionBonus = queryHasEdition && albumIsEdition ? 0.02 : 0;
                let rank =
                    titleScore +
                    (artistMatched ? 0.1 : 0) +
                    editionBonus -
                    editionPenalty +
                    Math.max(0, 20 - idx) * 0.0005;
                if (interp.artist && !artistMatched) rank -= 0.04;
                const prev = bestByUri.get(album.uri);
                if (!prev || rank > prev.rank) bestByUri.set(album.uri, { album, rank });
            });
        });
        if (!bestByUri.size) return null;
        let best = null;
        bestByUri.forEach((entry) => {
            if (!best || entry.rank > best.rank) best = entry;
        });
        return best ? best.album : null;
    }

    function albumArtistText(album) {
        return ((album && album.artistNames) || []).filter(Boolean).join(", ");
    }

    function exactAlbumSummary(album) {
        const artist = albumArtistText(album);
        return 'Play the album "' + String((album && album.name) || "") + '"' + (artist ? " by " + artist : "") + ".";
    }

    function translationHasName(text, name) {
        const target = normName(name);
        if (!target) return true;
        const tokens = String(text || "")
            .split(/[^\p{L}\p{N}]+/u)
            .filter(Boolean);
        for (let i = 0; i < tokens.length; i++) {
            for (let len = 1; len <= 4 && i + len <= tokens.length; len++) {
                const chunk = tokens.slice(i, i + len).join(" ");
                const chunkNorm = normName(chunk);
                if (!chunkNorm) continue;
                if (chunkNorm === target) return true;
                const ratio = Math.min(chunkNorm.length, target.length) / Math.max(chunkNorm.length, target.length);
                if (ratio >= 0.6 && nameScore(chunk, name) >= 0.88) return true;
            }
        }
        return false;
    }

    function joinArtistsEn(names) {
        const list = (names || []).filter(Boolean);
        if (list.length <= 1) return list[0] || "";
        if (list.length === 2) return list[0] + " and " + list[1];
        return list.slice(0, -1).join(", ") + " and " + list[list.length - 1];
    }

    function trackPrimaryArtist(tr) {
        if (!tr) return "";
        if (tr.artistNames && tr.artistNames.length) return tr.artistNames[0];
        if (tr.artists && tr.artists.length) return tr.artists[0].name || "";
        return "";
    }

    function buildCanonicalPrompt(info) {
        const artistPhrase = joinArtistsEn(info.explicitArtists.map((a) => a.name));
        const first = info.firstTrack;
        const tracks = info.explicitTracks || [];
        const count = info.parsed && info.parsed.count;

        if (first) {
            const who = artistPhrase || trackPrimaryArtist(first);
            if (count && who) return 'Play ' + count + ' tracks by ' + who + ', starting with "' + first.name + '".';
            if (who) return 'Play music by ' + who + ', starting with "' + first.name + '".';
            return 'Play the song "' + first.name + '".';
        }
        if (artistPhrase) {
            if (count) return "Play " + count + " tracks by " + artistPhrase + ".";
            return "Play music by " + artistPhrase + ".";
        }
        if (tracks.length) {
            const tr = tracks[0];
            const primary = trackPrimaryArtist(tr);
            if (count && primary) return 'Play ' + count + ' tracks by ' + primary + ', starting with "' + tr.name + '".';
            return primary ? 'Play the song "' + tr.name + '" by ' + primary + "." : 'Play the song "' + tr.name + '".';
        }
        return "";
    }

    function ensureCommandVerb(modEn) {
        const s = String(modEn || "").trim();
        if (!s) return s;
        if (/^(?:please\s+)?(?:play|put|turn|start|give|find|add|queue|include|i\s+want|i'?d\s+like|can\s+you|could\s+you|more|some|another)\b/i.test(s)) return s;
        return "Play " + s;
    }

    function injectCountIntoModifier(modEn, count) {
        const s = String(modEn || "").trim();
        const n = parseInt(count, 10);
        if (!s || !n || n < 1) return s;
        if (new RegExp("\\b" + n + "\\b").test(s)) return s;
        const stripQuantifier = (v) => v.replace(/^(?:some|any|a few|several)\s+/i, "");
        const m = s.match(/^((?:please\s+)?(?:turn on|put on|play|give me|start|find|put|queue)\s+)(.+)$/i);
        if (m) return m[1] + n + " " + stripQuantifier(m[2]);
        return n + " " + stripQuantifier(s);
    }

    function injectArtistsIntoModifier(modEn, artistPhrase) {
        let s = String(modEn || "")
            .trim()
            .replace(/[.!?]+$/, "");
        if (!s || !artistPhrase) return "";
        const insert = " by " + artistPhrase;
        const m = s.match(/,\s*(?:but|and not|except|without|not|instead)\b/i) || s.match(/\s+(?:but|except|without|instead of)\b/i);
        if (m && typeof m.index === "number") s = s.slice(0, m.index) + insert + s.slice(m.index);
        else s += insert;
        return s.replace(/\s+/g, " ").trim() + ".";
    }

    function appendFirstTrackClause(prompt, firstTrack) {
        if (!firstTrack || !firstTrack.name) return prompt;
        if (translationHasName(prompt, firstTrack.name)) return prompt;
        return (
            String(prompt || "")
                .trim()
                .replace(/[.!?]+$/, "") +
            ', starting with "' +
            firstTrack.name +
            '".'
        );
    }

    // DJ answers the same English prompt with the same starter track every time.
    // Rotating between a few semantically equivalent phrasings keeps repeated
    // requests fresh. The previous group is remembered so two requests in a row
    // never send the same phrasing.
    const promptVarietyMemory = new Map();

    function pickPromptGroup(key, groups) {
        if (!groups || groups.length <= 1) return groups && groups.length ? groups[0] : "";
        const prev = promptVarietyMemory.get(key);
        let choices = groups.map((_, i) => i).filter((i) => i !== prev);
        if (!choices.length) choices = groups.map((_, i) => i);
        const gi = choices[Math.floor(Math.random() * choices.length)];
        promptVarietyMemory.set(key, gi);
        const variants = groups[gi];
        return variants[Math.floor(Math.random() * variants.length)];
    }

    function varyDjPrompt(prompt) {
        const p = String(prompt || "").trim();
        if (!p) return p;

        const oldTracks = p.match(
            /^(?:please\s+)?(?:play|put on|turn on|queue)\s+(?:(?:a\s+)?random\s+selection\s+of\s+|some\s+random\s+|a\s+random\s+)?(?:some\s+|a few\s+)?(?:(?:rare|older|early|old-school|classic|old)\s+)+tracks\s+by\s+([^.!?]+?)[.!?]*$/iu
        );
        if (oldTracks) {
            const artist = oldTracks[1].trim();
            if (!artist || /\b(?:but|not|except|without|instead|only|with|from)\b/i.test(artist)) return p;
            const singleArtist = !/\band\b|,|&/i.test(artist);
            const groups = [
                ["play old tracks by " + artist + "."],
                [
                    "play rare old tracks by " + artist + ".",
                    ...(singleArtist ? ["play old " + artist + " tracks, not the most popular ones."] : []),
                ],
                ["play early tracks by " + artist + "."],
            ];
            return pickPromptGroup("old|" + artist.toLowerCase(), groups) || p;
        }

        const artistOnly = p.match(/^play music by ([^.!?]+?)[.!?]*$/iu);
        if (artistOnly) {
            const artist = artistOnly[1].trim();
            if (!artist || /\b(?:but|not|except|without|instead|only|with|from)\b/i.test(artist)) return p;
            const singleArtist = !/\band\b|,|&/i.test(artist);
            const groups = [
                ["play music by " + artist + "."],
                ["play tracks by " + artist + "."],
                ...(singleArtist ? [["play " + artist + "."]] : []),
            ];
            return pickPromptGroup("artist|" + artist.toLowerCase(), groups) || p;
        }

        return p;
    }

    async function buildPromptAndMeta(raw, tr, info, opts) {
        if (opts && opts.alreadyEnglish) {
            return { prompt: raw, srcLang: "en", translated: null };
        }
        const detectedRaw = String((tr && tr.src) || guessSourceLang(raw) || "auto").toLowerCase();
        const srcLang = displaySourceLang(raw, detectedRaw);
        const trText = tr && tr.text ? String(tr.text).trim() : "";

        if (info && info.albumRequest && !info.requestedAlbum) {
            if (!tr) throw makeUserError("errTranslate");
            const prompt = detectedRaw === "en" ? raw : trText || raw;
            const same = normalizeText(prompt) === normalizeText(raw);
            return { prompt, srcLang, translated: srcLang !== "en" && !same ? prompt : null };
        }

        if (!info || !info.hasEntities) {
            if (!tr) throw makeUserError("errTranslate");
            if (detectedRaw === "en") return { prompt: varyDjPrompt(raw), srcLang, translated: null };
            const prompt = varyDjPrompt(trText || raw);
            const same = normalizeText(prompt) === normalizeText(raw);
            return { prompt, srcLang, translated: same ? null : prompt };
        }

        let prompt = "";
        if (!info.hasModifiers) {
            prompt = buildCanonicalPrompt(info);
        }
        if (!prompt) {
            const names = []
                .concat(info.explicitArtists.map((a) => a.name))
                .concat(info.explicitTracks.map((t) => t.name))
                .concat(info.firstTrack ? [info.firstTrack.name] : [])
                .filter(Boolean);
            const namesOk = !!trText && names.length > 0 && names.every((n) => translationHasName(trText, n));
            if (namesOk) {
                prompt = trText;
            } else {
                const artistPhrase = joinArtistsEn(info.explicitArtists.map((a) => a.name));
                let modEn = "";
                if (info.modifierText && info.modifierText.length >= 2) {
                    if (detectedRaw === "en") {
                        modEn = info.modifierText;
                    } else {
                        try {
                            const mt = await translateText(info.modifierText, "en");
                            modEn = (mt && mt.text) || "";
                        } catch (e) {
                            modEn = "";
                        }
                    }
                }
                if (artistPhrase && modEn) {
                    if (info.parsed && info.parsed.count) modEn = injectCountIntoModifier(modEn, info.parsed.count);
                    modEn = ensureCommandVerb(modEn);
                    prompt = injectArtistsIntoModifier(modEn, artistPhrase);
                    if (info.firstTrack) prompt = appendFirstTrackClause(prompt, info.firstTrack);
                }
                if (!prompt) prompt = buildCanonicalPrompt(info);
            }
        }
        if (!prompt) prompt = trText || raw;
        prompt = varyDjPrompt(prompt);
        const same = normalizeText(prompt) === normalizeText(raw);
        return { prompt, srcLang, translated: srcLang !== "en" && !same ? prompt : null };
    }

    function guessSourceLang(text) {
        if (/[а-яё]/i.test(text)) return "ru";
        if (/^[\x00-\x7F\s]+$/.test(text)) return "en";
        return "auto";
    }

    function displaySourceLang(text, detected) {
        const d = String(detected || "auto").toLowerCase();
        // Google sometimes labels short Russian phrases with Latin names as
        // Bulgarian/Serbian; show the language the user actually typed in.
        if (guessSourceLang(text) === "ru" && /^(bg|mk|sr|be)$/.test(d)) return "ru";
        return d;
    }

    // -------------------------------------------------------------------------
    // Spotify state helpers
    // -------------------------------------------------------------------------

    function getSpicetify() {
        return window.Spicetify || null;
    }

    function getPlatform() {
        const S = getSpicetify();
        return (S && S.Platform) || null;
    }

    function getPlayerState() {
        try {
            const P = getPlatform();
            if (P && P.PlayerAPI && typeof P.PlayerAPI.getState === "function") return P.PlayerAPI.getState() || null;
        } catch (e) {
            // ignore
        }
        return null;
    }

    function getToken() {
        try {
            const P = getPlatform();
            const token = P && P.AuthorizationAPI && P.AuthorizationAPI.getState && P.AuthorizationAPI.getState().token;
            return token && typeof token.accessToken === "string" && token.accessToken.length > 20 ? token.accessToken : null;
        } catch (e) {
            return null;
        }
    }

    function isHex40(value) {
        return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
    }

    function getDeviceId() {
        let id = "";
        try {
            const P = getPlatform();
            const cs = P && P.ConnectAPI && P.ConnectAPI.getState && P.ConnectAPI.getState();
            const active = cs && cs.activeDevice;
            if (active && isHex40(active.connectStateId)) id = active.connectStateId;
            if (!id && cs && Array.isArray(cs.devices)) {
                const local = cs.devices.find((d) => d && d.isLocal && isHex40(d.connectStateId)) || cs.devices.find((d) => d && isHex40(d.connectStateId));
                if (local) id = local.connectStateId;
            }
        } catch (e) {
            // ignore
        }
        if (!id) {
            const cached = readLS(LS.device, "");
            if (isHex40(cached)) id = cached;
        }
        if (id) {
            id = id.toLowerCase();
            writeLS(LS.device, id);
            return id;
        }
        return null;
    }

    function isDjContext(ctx) {
        if (!ctx) return false;
        const uri = typeof ctx.uri === "string" ? ctx.uri : "";
        if (uri.indexOf(DJ_ID_PREFIX) !== -1) return true;
        const meta = ctx.metadata || {};
        return (
            meta.lexicon_set_type === "your_dj" ||
            meta.agentic_product_type === "dj" ||
            meta["dj.interactivity_enabled"] === "true"
        );
    }

    function isDjActive() {
        const s = getPlayerState();
        return !!(s && isDjContext(s.context));
    }

    function decodeNarration(b64) {
        if (!b64 || typeof b64 !== "string") return "";
        try {
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const decoded = textDecoder.decode(bytes);
            const m = decoded.match(/<speak\b[^>]*>([\s\S]*?)<\/speak>/i);
            if (!m) return "";
            const plain = decodeEntities(
                m[1]
                    .replace(/<break\b[^>]*\/?>/gi, " ")
                    .replace(/<\/(?:p|s|voice|prosody|emphasis|say-as|sub|lang)>/gi, " ")
                    .replace(/<[^>]*>/g, "")
            );
            return plain
                .replace(/\s+/g, " ")
                .replace(/\s+([,.;:!?])/g, "$1")
                .trim()
                .slice(0, 600);
        } catch (e) {
            return "";
        }
    }

    function narrationFromItem(item) {
        return decodeNarration(item && item.metadata && item.metadata.auxiliary_media);
    }

    function narrationFromContext(ctx) {
        return decodeNarration(ctx && ctx.metadata && ctx.metadata.auxiliary_media);
    }

    function extractTrackInfo(s) {
        const pick = (it) => {
            if (!it) return null;
            const uri = typeof it.uri === "string" ? it.uri : "";
            const isTrack = it.type === "track" || uri.indexOf("spotify:track:") === 0;
            if (!isTrack) return null;
            const meta = it.metadata || {};
            const name = String(it.name || meta.title || "").trim();
            if (!name) return null;
            let artist = "";
            if (Array.isArray(it.artists) && it.artists.length) {
                artist = it.artists
                    .map((a) => (a && a.name) || "")
                    .filter(Boolean)
                    .join(", ");
            }
            if (!artist) artist = String(meta.artist_name || "").trim();
            return { name, artist };
        };
        const direct = pick(s && s.item);
        if (direct) return direct;
        const next = (s && (s.nextItems || [])) || [];
        for (const it of next) {
            const t = pick(it);
            if (t) return t;
        }
        return null;
    }

    function snapshotPlayback() {
        const s = getPlayerState() || {};
        const itemMeta = (s.item && s.item.metadata) || {};
        const ctxMeta = (s.context && s.context.metadata) || {};
        return {
            contextUri: (s.context && s.context.uri) || "",
            contextIsDj: isDjContext(s.context),
            itemUri: (s.item && s.item.uri) || "",
            itemNarr: narrationFromItem(s.item),
            ctxNarr: narrationFromContext(s.context),
            segment: itemMeta.segment || ctxMeta.segment || "",
            requestedUri: itemMeta.requested_uri || "",
            requestId: itemMeta.idj_request_id || "",
        };
    }

    // -------------------------------------------------------------------------
    // DJ prompt signal (the current DJ request path)
    // -------------------------------------------------------------------------
    // The player advertises the "prompt" signal while a DJ session is active.
    // Sending SignalCommand("prompt", Base64(PromptSignalPayload)) is exactly what
    // the mobile app does for DJ requests; the DJ backend answers by switching
    // playback to a request segment (DI-Segment-1) with matching music and
    // commentary.

    function playerSignals(s) {
        const list = s && s.signals;
        if (!Array.isArray(list)) return [];
        return list.map((x) => (typeof x === "string" ? x : (x && (x.id || x.name)) || "")).filter(Boolean);
    }

    function canSendPromptSignal() {
        const P = getPlatform();
        if (!P || !P.PlayerAPI || typeof P.PlayerAPI.sendSignal !== "function") return false;
        try {
            if (typeof P.PlayerAPI.canSendSignal === "function") return !!P.PlayerAPI.canSendSignal(PROMPT_SIGNAL_ID);
        } catch (e) {
            // fall through to state check
        }
        return playerSignals(getPlayerState()).indexOf(PROMPT_SIGNAL_ID) !== -1;
    }

    function base64FromBytes(bytes) {
        let bin = "";
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin);
    }

    function buildPromptSignalPayload(prompt) {
        // PromptSignalPayload { user_prompt = 1 (string), input_type = 2 (enum, TEXT) }
        const bytes = [...pbString(1, prompt), ...pbUint(2, INPUT_TYPE_TEXT)];
        return base64FromBytes(bytes);
    }

    async function ensureDjPromptSignal() {
        const P = getPlatform();
        if (!P || !P.PlayerAPI || typeof P.PlayerAPI.sendSignal !== "function") return false;
        if (canSendPromptSignal()) return true;

        // Not in an active DJ session (or the DJ hasn't exposed the signal yet):
        // start the DJ playlist and wait until the player advertises "prompt".
        try {
            if (typeof P.PlayerAPI.play !== "function") return false;
            await P.PlayerAPI.play({ uri: DJ_PLAYLIST_URI }, {}, {});
        } catch (e) {
            return false;
        }
        const started = Date.now();
        while (Date.now() - started < START_DJ_TIMEOUT_MS) {
            await sleep(300);
            if (canSendPromptSignal()) return true;
        }
        return false;
    }

    async function sendPromptSignal(prompt) {
        const P = getPlatform();
        if (!P || !P.PlayerAPI || typeof P.PlayerAPI.sendSignal !== "function") throw makeUserError("errSignal");
        try {
            await P.PlayerAPI.sendSignal(PROMPT_SIGNAL_ID, buildPromptSignalPayload(prompt));
        } catch (e) {
            throw makeUserError("errSignal");
        }
    }

    async function waitForPromptResult(baseline, timeoutMs) {
        const started = Date.now();
        let interimNarration = "";
        while (Date.now() - started < timeoutMs) {
            await sleep(300);
            const s = getPlayerState() || {};
            if (!s.item) continue;

            const item = s.item || {};
            const uri = typeof item.uri === "string" ? item.uri : "";
            const isTrack = item.type === "track" || uri.indexOf("spotify:track:") === 0;
            const narr = narrationFromItem(item);
            const baseNarr = baseline.itemNarr || "";

            if (!isTrack) {
                if (narr && narr !== baseNarr) interimNarration = narr;
                continue;
            }

            const meta = item.metadata || {};
            const ctxMeta = (s.context && s.context.metadata) || {};
            const seg = meta.segment || ctxMeta.segment || "";
            const ctxNarr = narrationFromContext(s.context);
            const signals = playerSignals(s);
            const promptReady = signals.indexOf(PROMPT_SIGNAL_ID) !== -1;
            const newNarr = narr && narr !== baseNarr ? narr : "";
            const itemChanged = !!uri && uri !== baseline.itemUri;
            const segmentJumped = !!seg && seg !== baseline.segment;
            const curRequestId = meta.idj_request_id || "";
            const requestChanged = !!curRequestId && curRequestId !== (baseline.requestId || "");

            if (promptReady && (itemChanged || newNarr || requestChanged || (segmentJumped && !baseline.segment))) {
                let narration = newNarr;
                if (!narration && interimNarration) narration = interimNarration;
                if (!narration && ctxNarr && ctxNarr !== baseline.ctxNarr) narration = ctxNarr;
                return { applied: true, narration, track: extractTrackInfo(s) };
            }
        }
        return { applied: false, narration: "", track: null };
    }

    function exactTracksSummary(tracks) {
        const parts = (tracks || []).map((tr) => {
            const title = '"' + String((tr && tr.name) || "") + '"';
            const artist = (tr && tr.artistNames && tr.artistNames[0]) || (tr && tr.artists && tr.artists[0] && tr.artists[0].name) || "";
            return artist ? title + " by " + artist : title;
        });
        return "Play " + parts.join(", ") + ".";
    }

    async function playTrackList(tracks) {
        const P = getPlatform();
        if (!P || !P.PlayerAPI || typeof P.PlayerAPI.play !== "function") throw new Error("no player");
        if (!Array.isArray(tracks) || !tracks.length) throw new Error("no tracks");

        const clearUserQueue = async () => {
            try {
                if (typeof P.PlayerAPI.clearQueue === "function") await P.PlayerAPI.clearQueue();
            } catch (e) {
                // clearing is best-effort; playback should still start
            }
        };

        await clearUserQueue();
        await P.PlayerAPI.play({ uri: tracks[0].uri }, { featureIdentifier: "djai_chat" }, {});
        const rest = tracks
            .slice(1)
            .filter((tr) => tr && tr.uri)
            .map((tr) => ({ uri: tr.uri, uid: null }));
        if (!rest.length) return;

        const settleStart = Date.now();
        while (Date.now() - settleStart < 2500) {
            const s = getPlayerState();
            if (s && s.item && s.item.uri === tracks[0].uri) break;
            await sleep(100);
        }
        await sleep(200);

        const wanted = new Set(rest.map((r) => r.uri));
        for (let attempt = 0; attempt < 3; attempt++) {
            await clearUserQueue();
            try {
                await P.PlayerAPI.addToQueue(rest);
            } catch (e) {
                if (attempt === 2) throw e;
            }
            await sleep(260);
            let queuedUris = new Set();
            try {
                const q = await P.PlayerAPI.getQueue();
                const queued = (q && q.queued) || [];
                queuedUris = new Set(
                    queued.map((x) => (x && ((x.contextTrack && x.contextTrack.uri) || (x.track && x.track.uri) || x.uri)) || "")
                );
            } catch (e) {
                break;
            }
            if ([...wanted].every((uri) => queuedUris.has(uri))) break;
            await sleep(250);
        }
    }

    async function playAlbum(album) {
        const P = getPlatform();
        if (!P || !P.PlayerAPI || typeof P.PlayerAPI.play !== "function") throw new Error("no player");
        if (!album || !album.uri || album.uri.indexOf("spotify:album:") !== 0) throw new Error("no album");
        try {
            if (typeof P.PlayerAPI.clearQueue === "function") await P.PlayerAPI.clearQueue();
        } catch (e) {
            // clearing is best-effort; playback should still start
        }
        await P.PlayerAPI.play({ uri: album.uri }, { featureIdentifier: "djai_chat" }, {});
        const settleStart = Date.now();
        while (Date.now() - settleStart < 2500) {
            const s = getPlayerState();
            if (s && s.context && s.context.uri === album.uri && s.item && s.item.type === "track") break;
            await sleep(100);
        }
    }

    // -------------------------------------------------------------------------
    // Legacy DJ protocol calls (fallback when the player has no prompt signal)
    // -------------------------------------------------------------------------

    function djHeaders(token) {
        const P = getPlatform();
        const platform = (P && P.PlatformData && P.PlatformData.app_platform) || "Win32";
        const version = (P && P.version) || "1.0.0";
        return {
            Authorization: "Bearer " + token,
            "Content-Type": "application/x-protobuf",
            Accept: "application/x-protobuf",
            "App-Platform": platform,
            "Spotify-App-Version": version,
        };
    }

    async function sendDjRequest(prompt) {
        let lastStatus = 0;

        for (let attempt = 0; attempt < 2; attempt++) {
            const token = getToken();
            const deviceId = getDeviceId();
            if (!token) throw makeUserError("errAuth");
            if (!deviceId) throw makeUserError("errDevice");

            const s = getPlayerState() || {};
            const meta = (s.item && s.item.metadata) || {};
            const ctxMeta = (s.context && s.context.metadata) || {};
            const segment = meta.segment || ctxMeta.segment || "";
            const itemUri = (s.item && s.item.uri) || "";
            const currentTrackUri = itemUri.indexOf("spotify:track:") === 0 ? itemUri : "";

            const body = new Uint8Array([
                ...pbString(1, prompt),
                ...pbString(3, deviceId),
                ...pbString(4, segment),
                ...pbString(7, currentTrackUri),
                ...pbUint(8, INPUT_TYPE_TEXT),
            ]);

            let res;
            try {
                res = await fetchWithTimeout(
                    DJ_RESOLVE_URL,
                    { method: "POST", headers: djHeaders(token), body, cache: "no-store" },
                    REQUEST_TIMEOUT_MS
                );
            } catch (e) {
                if (e && e.name === "AbortError") throw makeUserError("errTimeout");
                throw makeUserError("errNetwork");
            }

            lastStatus = res.status;

            // Token may have rotated between reading it and the request. Refresh once.
            if (res.status === 401 && attempt === 0) {
                await sleep(900);
                const fresh = getToken();
                if (fresh && fresh !== token) continue;
            }

            // Always drain the response body so the connection can be reused.
            try {
                await res.arrayBuffer();
            } catch (e) {
                // ignore
            }

            if (res.status === 200) return { ok: true, status: 200 };
            if (res.status === 401) return { ok: false, status: 401 };
            if (res.status === 429) return { ok: false, status: 429, retryAfter: res.headers.get("retry-after") };
            if (res.status === 403) return { ok: false, status: 403 };
            if (res.status === 400 || res.status === 404) return { ok: false, status: res.status };
            if (res.status === 503) return { ok: false, status: 503 };
            return { ok: false, status: res.status || lastStatus };
        }

        return { ok: false, status: 401 };
    }

    function statusToErrorKey(status) {
        if (status === 401) return "errAuth";
        if (status === 403) return "errForbidden";
        if (status === 429) return "errRate";
        if (status === 400 || status === 404) return "errBadRequest";
        if (status === 503) return "errServer";
        return "errGeneric";
    }

    async function waitForDjApply(baseline, timeoutMs) {
        const started = Date.now();
        while (Date.now() - started < timeoutMs) {
            await sleep(450);
            const s = getPlayerState() || {};
            if (!s.item && !s.context) continue;

            const meta = (s.item && s.item.metadata) || {};
            const ctxMeta = (s.context && s.context.metadata) || {};
            const seg = meta.segment || ctxMeta.segment || "";
            const ctxNowIsDj = isDjContext(s.context);
            const ctxUri = (s.context && s.context.uri) || "";
            const itemUri = (s.item && s.item.uri) || "";

            const segChanged = !!seg && seg !== baseline.segment;
            const enteredDj = ctxNowIsDj && (!baseline.contextIsDj || ctxUri !== baseline.contextUri);
            const earlyFallback = !baseline.segment && ctxNowIsDj && itemUri !== baseline.itemUri;

            if (segChanged || enteredDj || earlyFallback) {
                const itemNarr = narrationFromItem(s.item);
                const ctxNarr = narrationFromContext(s.context);
                let narration = "";
                if (itemNarr && itemNarr !== baseline.itemNarr) narration = itemNarr;
                else if (ctxNarr && ctxNarr !== baseline.ctxNarr) narration = ctxNarr;
                return { applied: true, narration, track: extractTrackInfo(s) };
            }
        }
        return { applied: false, narration: "", track: null };
    }

    async function fetchSuggestionsFromApi() {
        const token = getToken();
        const s = getPlayerState() || {};
        const item = s.item;
        const curUri = item && typeof item.uri === "string" && item.uri.indexOf("spotify:track:") === 0 ? item.uri : "";
        if (!token || !curUri) return [];

        let res;
        try {
            res = await fetchWithTimeout(
                DJ_SUGGESTIONS_URL,
                {
                    method: "POST",
                    headers: djHeaders(token),
                    body: new Uint8Array(pbString(3, curUri)),
                    cache: "no-store",
                },
                8000
            );
        } catch (e) {
            return [];
        }
        if (!res.ok) return [];
        try {
            const buf = await res.arrayBuffer();
            const list = parsePbRepeatedStrings(buf, 1)
                .map((x) => x.trim())
                .filter(Boolean);
            return Array.from(new Set(list)).slice(0, 3);
        } catch (e) {
            return [];
        }
    }

    async function startDjStream() {
        try {
            const P = getPlatform();
            if (!P || !P.PlayerAPI || typeof P.PlayerAPI.play !== "function") throw new Error("no player");
            await P.PlayerAPI.play({ uri: DJ_PLAYLIST_URI }, {}, {});
            setTimeout(updateHeaderState, 900);
            return true;
        } catch (e) {
            pushLocalError("errStartDj");
            return false;
        }
    }

    // -------------------------------------------------------------------------
    // State
    // -------------------------------------------------------------------------

    function loadSettings() {
        const raw = readLS(LS.settings, null);
        return { lang: raw && raw.lang === "en" ? "en" : "ru" };
    }

    function loadMessages() {
        const raw = readLS(LS.history, []);
        if (!Array.isArray(raw)) return [];
        return raw
            .filter((m) => m && (m.role === "user" || m.role === "dj"))
            .slice(-MAX_HISTORY)
            .map((m) => {
                const copy = { ...m };
                if (copy.role === "user") {
                    copy.text = String(copy.text || "");
                    copy.translated = copy.translated ? String(copy.translated) : null;
                    copy.srcLang = copy.srcLang ? String(copy.srcLang) : null;
                    return copy;
                }
                copy.text = copy.text ? String(copy.text) : "";
                if (copy.direct && Array.isArray(copy.tracks)) {
                    copy.album = !!copy.album;
                    copy.tracks = copy.tracks
                        .filter((tr) => tr && typeof tr === "object")
                        .slice(0, 30)
                        .map((tr) => ({
                            name: String(tr.name || ""),
                            artist: tr.artist ? String(tr.artist) : "",
                            album: !!tr.album,
                        }));
                } else {
                    delete copy.direct;
                    delete copy.album;
                    delete copy.tracks;
                }
                delete copy.artists;
                if (copy.status === "pending") {
                    copy.status = "error";
                    copy.stage = null;
                    copy.errorKey = "errInterrupted";
                }
                if (copy.status === "error" && !ERROR_KEYS.has(copy.errorKey)) copy.errorKey = "errGeneric";
                return copy;
            });
    }

    function loadSuggestions() {
        const raw = readLS(LS.suggestions, null);
        if (!raw || (raw.lang !== "ru" && raw.lang !== "en") || !Array.isArray(raw.items)) return null;
        const items = raw.items
            .filter((it) => it && typeof it.en === "string" && it.en.trim())
            .slice(0, 3)
            .map((it) => ({ en: it.en.trim(), display: typeof it.display === "string" && it.display.trim() ? it.display.trim() : it.en.trim() }));
        if (!items.length) return null;
        return { lang: raw.lang, ts: Number(raw.ts) || 0, items };
    }

    const state = {
        lang: loadSettings().lang,
        open: false,
        busy: false,
        menuOpen: false,
        messages: loadMessages(),
        suggestions: loadSuggestions(),
        suggestionsLoading: false,
    };

    function t(key) {
        const dict = STRINGS[state.lang] || STRINGS.ru;
        return key in dict ? dict[key] : key;
    }

    function saveMessages() {
        writeLS(LS.history, state.messages.slice(-MAX_HISTORY));
    }

    function saveSettings() {
        writeLS(LS.settings, { lang: state.lang });
    }

    function saveSuggestions() {
        writeLS(LS.suggestions, state.suggestions);
    }

    function fallbackSuggestions(lang) {
        return FALLBACK_SUGGESTIONS.slice(0, 3).map((s) => ({ en: s.en, display: lang === "ru" ? s.ru : s.en }));
    }

    // -------------------------------------------------------------------------
    // Shadow DOM styles
    // -------------------------------------------------------------------------

    const SHADOW_CSS = `
[hidden] { display: none !important; }
.djai-panel, .djai-panel * { box-sizing: border-box; }
.djai-panel {
    position: absolute;
    right: 24px;
    bottom: var(--djai-bottom, 104px);
    width: 404px;
    max-width: calc(100vw - 24px);
    height: min(620px, calc(100vh - var(--djai-bottom, 104px) - 24px));
    min-height: 380px;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    pointer-events: auto;
    border-radius: 22px;
    border: 1px solid rgba(255, 255, 255, 0.13);
    background: linear-gradient(180deg, #0c1c33 0%, #0b1425 36%, #0c1019 100%);
    box-shadow: 0 26px 80px rgba(0, 0, 0, 0.68), 0 0 0 1px rgba(0, 0, 0, 0.35), 0 0 42px rgba(25, 230, 140, 0.08);
    color: #f4f7fb;
    font-family: "SpotifyMixUI", "CircularSp", "CircularSp-Arab", "CircularSp-Arm", "CircularSp-Geo", "CircularSp-Hebr", "CircularSp-Deva", "Segoe UI", Roboto, Arial, sans-serif;
    font-size: 14px;
    line-height: 1.4;
    text-align: left;
    direction: ltr;
    animation: djaiIn 0.18s ease-out both;
    isolation: isolate;
}
.djai-panel::before {
    content: "";
    position: absolute;
    inset: 0;
    z-index: 0;
    pointer-events: none;
    background:
        radial-gradient(120% 72% at 0% 0%, rgba(25, 230, 140, 0.20), transparent 56%),
        radial-gradient(95% 65% at 100% 0%, rgba(30, 149, 215, 0.26), transparent 62%);
}
.djai-panel > * { position: relative; z-index: 1; }
.djai-panel button, .djai-panel textarea { font-family: inherit; }
.djai-panel button { -webkit-tap-highlight-color: transparent; }
.djai-panel button:focus-visible {
    outline: 2px solid #19e68c;
    outline-offset: 2px;
}
.djai-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 14px 14px 12px 16px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
}
.djai-id { display: flex; align-items: center; gap: 11px; min-width: 0; }
.djai-avatar {
    position: relative;
    width: 46px;
    height: 46px;
    flex: 0 0 46px;
    border-radius: 50%;
    overflow: hidden;
    display: grid;
    place-items: center;
    background: linear-gradient(135deg, #1ed7bc 0%, #0a59b8 100%);
    box-shadow: 0 0 0 2px rgba(25, 230, 140, 0.4), 0 6px 16px rgba(10, 89, 184, 0.45);
}
.djai-avatar img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    z-index: 2;
}
.djai-avatar.is-fallback img { display: none; }
.djai-avatar svg { position: relative; z-index: 1; }
.djai-idtext { min-width: 0; }
.djai-title-row { display: flex; align-items: center; gap: 7px; }
.djai-title {
    margin: 0;
    font-size: 16px;
    font-weight: 800;
    letter-spacing: -0.01em;
    line-height: 1.2;
    color: #ffffff;
}
.djai-tag {
    padding: 2px 6px;
    border-radius: 999px;
    background: rgba(25, 230, 140, 0.14);
    border: 1px solid rgba(25, 230, 140, 0.28);
    color: #8ff3d0;
    font-size: 9.5px;
    font-weight: 800;
    letter-spacing: 0.06em;
    line-height: 1.2;
}
.djai-status {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 2px;
    font-size: 11.5px;
    color: rgba(232, 241, 250, 0.62);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.djai-dot {
    width: 7px;
    height: 7px;
    flex: 0 0 7px;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.34);
}
.djai-status[data-active="true"] .djai-dot {
    background: #19e68c;
    box-shadow: 0 0 0 3px rgba(25, 230, 140, 0.16);
    animation: djaiPulse 2.2s ease-in-out infinite;
}
.djai-actions { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; }
.djai-iconbtn {
    width: 32px;
    height: 32px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: rgba(255, 255, 255, 0.7);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease;
}
.djai-iconbtn:hover { background: rgba(255, 255, 255, 0.1); color: #ffffff; }
.djai-startbtn {
    background: linear-gradient(135deg, #19e68c, #1ed7bc);
    color: #04231a;
    box-shadow: 0 4px 14px rgba(25, 230, 140, 0.25);
}
.djai-startbtn:hover { background: linear-gradient(135deg, #2cf09b, #2ee3c9); color: #04231a; }
.djai-menu {
    position: absolute;
    top: 62px;
    right: 12px;
    width: min(300px, calc(100% - 24px));
    z-index: 20;
    padding: 13px;
    border-radius: 16px;
    border: 1px solid rgba(255, 255, 255, 0.13);
    background: #141b29;
    box-shadow: 0 18px 52px rgba(0, 0, 0, 0.62);
}
.djai-menu-title {
    margin: 0 0 10px;
    font-size: 13px;
    font-weight: 800;
    letter-spacing: 0.01em;
    color: #ffffff;
}
.djai-menu-label {
    margin: 0 0 6px;
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: rgba(232, 241, 250, 0.52);
}
.djai-seg {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
    padding: 3px;
    margin-bottom: 11px;
    border-radius: 11px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.07);
}
.djai-seg button {
    padding: 7px 8px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: rgba(232, 241, 250, 0.68);
    font-size: 12.5px;
    font-weight: 700;
    cursor: pointer;
}
.djai-seg button:hover { color: #ffffff; }
.djai-seg button[data-active="true"] {
    background: linear-gradient(135deg, rgba(25, 230, 140, 0.95), rgba(30, 215, 188, 0.95));
    color: #04231a;
}
.djai-menu-btn {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    margin-bottom: 11px;
    border: 1px solid rgba(255, 255, 255, 0.09);
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.04);
    color: #e8eff6;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    text-align: left;
}
.djai-menu-btn:hover { background: rgba(255, 255, 255, 0.09); }
.djai-menu-note {
    margin: 0;
    font-size: 11px;
    line-height: 1.45;
    color: rgba(232, 241, 250, 0.5);
}
.djai-messages {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 14px 6px 14px;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
}
.djai-messages::-webkit-scrollbar { width: 7px; }
.djai-messages::-webkit-scrollbar-track { background: transparent; }
.djai-messages::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.18); border-radius: 999px; }
.djai-row { display: flex; align-items: flex-end; gap: 8px; width: 100%; }
.djai-row-dj { justify-content: flex-start; }
.djai-row-user { justify-content: flex-end; }
.djai-mini-avatar {
    width: 26px;
    height: 26px;
    flex: 0 0 26px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: linear-gradient(135deg, #1ed7bc 0%, #0a59b8 100%);
    box-shadow: 0 2px 8px rgba(10, 89, 184, 0.35);
}
.djai-bubble {
    max-width: 83%;
    padding: 10px 13px;
    border-radius: 16px;
    font-size: 13.5px;
    line-height: 1.45;
    overflow-wrap: anywhere;
    word-break: break-word;
    white-space: pre-wrap;
}
.djai-bubble-dj {
    background: rgba(255, 255, 255, 0.075);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-bottom-left-radius: 5px;
    color: #f0f5fa;
}
.djai-welcome {
    background: linear-gradient(135deg, rgba(25, 230, 140, 0.13), rgba(30, 149, 215, 0.15));
    border: 1px solid rgba(25, 230, 140, 0.18);
    color: #edf7f4;
}
.djai-bubble-user {
    background: linear-gradient(135deg, #25e492 0%, #1ed7bc 100%);
    border-bottom-right-radius: 5px;
    color: #041b12;
    font-weight: 600;
    box-shadow: 0 5px 16px rgba(25, 230, 140, 0.16);
}
.djai-bubble-error {
    background: rgba(255, 99, 99, 0.1);
    border-color: rgba(255, 99, 99, 0.26);
    color: #ffdada;
}
.djai-error { display: flex; align-items: flex-start; gap: 7px; }
.djai-err-ico { flex: 0 0 auto; margin-top: 1px; color: #ff9b9b; display: inline-flex; }
.djai-trans {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid rgba(4, 27, 18, 0.18);
    font-weight: 500;
}
.djai-trans-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 10.5px;
    line-height: 1.2;
    color: rgba(4, 27, 18, 0.68);
}
.djai-trans-badge {
    padding: 2px 6px;
    border-radius: 999px;
    background: rgba(4, 27, 18, 0.14);
    font-size: 9.5px;
    font-weight: 800;
    letter-spacing: 0.04em;
    color: #04231a;
}
.djai-trans-text {
    margin-top: 4px;
    font-size: 12.5px;
    line-height: 1.4;
    font-weight: 600;
    color: #052017;
    white-space: pre-wrap;
}
.djai-pending { display: flex; align-items: center; gap: 9px; color: #cdd9e6; }
.djai-dots { display: inline-flex; align-items: center; gap: 3px; flex: 0 0 auto; }
.djai-dots i {
    display: block;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #19e68c;
    animation: djaiDot 1.1s ease-in-out infinite;
}
.djai-dots i:nth-child(2) { animation-delay: 0.14s; }
.djai-dots i:nth-child(3) { animation-delay: 0.28s; }
.djai-track {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
    margin-top: 9px;
    padding: 6px 9px;
    border-radius: 9px;
    background: rgba(25, 230, 140, 0.09);
    border: 1px solid rgba(25, 230, 140, 0.15);
    font-size: 11.5px;
    line-height: 1.35;
    color: rgba(226, 244, 237, 0.7);
    white-space: normal;
}
.djai-track-ico { display: inline-flex; color: #19e68c; flex: 0 0 auto; }
.djai-track-label { color: rgba(226, 244, 237, 0.6); }
.djai-track-name { color: #f4fffa; font-weight: 700; }
.djai-bubble-direct { max-width: 88%; }
.djai-direct-intro { margin-bottom: 7px; color: #f0f5fa; font-weight: 600; }
.djai-album-label {
    display: inline-block;
    margin-right: 6px;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(25, 230, 140, 0.14);
    border: 1px solid rgba(25, 230, 140, 0.3);
    color: #19e68c;
    font-size: 9.5px;
    font-weight: 800;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    vertical-align: 1px;
}
.djai-tracklist { display: flex; flex-direction: column; gap: 4px; }
.djai-trackitem {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    padding: 4px 8px 4px 6px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.045);
    border: 1px solid rgba(255, 255, 255, 0.055);
    font-size: 11.5px;
    line-height: 1.32;
    white-space: normal;
}
.djai-tracknum {
    flex: 0 0 16px;
    text-align: right;
    color: rgba(25, 230, 140, 0.88);
    font-size: 10.5px;
    font-weight: 800;
    padding-top: 1px;
}
.djai-trackbody { min-width: 0; overflow-wrap: anywhere; }
.djai-tracktitle { color: #f4fffa; font-weight: 700; }
.djai-trackartist { color: rgba(232, 241, 250, 0.58); }
.djai-suggest { padding: 8px 12px 0 12px; flex: 0 0 auto; }
.djai-suggest-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 0 3px 6px 4px;
    font-size: 10.5px;
    font-weight: 800;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: rgba(232, 241, 250, 0.46);
}
.djai-mini {
    width: 24px;
    height: 24px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: rgba(255, 255, 255, 0.52);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
}
.djai-mini:hover { background: rgba(255, 255, 255, 0.09); color: #ffffff; }
.djai-mini[disabled] { opacity: 0.45; cursor: default; }
.djai-chips {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 1px 2px 5px 2px;
}
.djai-chips[data-busy="true"] { opacity: 0.5; pointer-events: none; }
.djai-chip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 9px;
    width: 100%;
    max-width: 100%;
    padding: 8px 11px;
    border-radius: 12px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.06);
    color: #e9f2f9;
    font-size: 12.5px;
    font-weight: 600;
    line-height: 1.32;
    text-align: left;
    white-space: normal;
    overflow-wrap: anywhere;
    cursor: pointer;
    transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
}
.djai-chip::after {
    content: "›";
    flex: 0 0 auto;
    font-size: 17px;
    line-height: 1;
    color: rgba(25, 230, 140, 0.72);
}
.djai-chip:hover { background: rgba(25, 230, 140, 0.14); border-color: rgba(25, 230, 140, 0.38); }
.djai-chip:active { transform: scale(0.99); }
.djai-chip-skel {
    width: 100%;
    height: 34px;
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.07);
    border: 1px solid rgba(255, 255, 255, 0.06);
}
.djai-chip-skel:nth-child(2) { opacity: 0.72; }
.djai-chip-skel:nth-child(3) { opacity: 0.48; }
.djai-suggest-empty { font-size: 12px; color: rgba(232, 241, 250, 0.44); padding: 6px 4px; }
.djai-footer {
    flex: 0 0 auto;
    padding: 7px 12px 11px 12px;
    background: linear-gradient(180deg, rgba(6, 10, 17, 0.12), rgba(4, 7, 12, 0.72));
    border-top: 1px solid rgba(255, 255, 255, 0.055);
}
.djai-inputwrap {
    display: flex;
    align-items: flex-end;
    gap: 7px;
    padding: 6px 6px 6px 14px;
    border-radius: 23px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(15, 21, 33, 0.92);
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.djai-inputwrap:focus-within {
    border-color: rgba(25, 230, 140, 0.58);
    box-shadow: 0 0 0 3px rgba(25, 230, 140, 0.09);
}
.djai-input {
    flex: 1 1 auto;
    width: 100%;
    min-height: 24px;
    max-height: 108px;
    margin: 5px 0;
    padding: 0;
    border: 0;
    outline: 0;
    resize: none;
    background: transparent;
    color: #f4f8fc;
    font-size: 13.5px;
    line-height: 1.45;
    overflow-y: auto;
    scrollbar-width: thin;
}
.djai-input::placeholder { color: rgba(232, 241, 250, 0.38); }
.djai-input:focus-visible { outline: 0; }
.djai-send {
    position: relative;
    width: 36px;
    height: 36px;
    flex: 0 0 36px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: linear-gradient(135deg, #19e68c, #1ed7bc);
    color: #04231a;
    cursor: pointer;
    box-shadow: 0 4px 14px rgba(25, 230, 140, 0.22);
    transition: filter 0.15s ease, transform 0.1s ease, opacity 0.15s ease;
}
.djai-send:hover:not([disabled]) { filter: brightness(1.08); }
.djai-send:active:not([disabled]) { transform: scale(0.95); }
.djai-send[disabled] { opacity: 0.32; cursor: default; box-shadow: none; }
.djai-send[data-busy="true"] svg { display: none; }
.djai-send[data-busy="true"]::after {
    content: "";
    width: 16px;
    height: 16px;
    border-radius: 50%;
    border: 2px solid rgba(4, 35, 26, 0.25);
    border-top-color: #04231a;
    animation: djaiSpin 0.75s linear infinite;
}
.djai-hintrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 4px 0 6px;
    font-size: 10.5px;
    line-height: 1.25;
    color: rgba(232, 241, 250, 0.37);
}
.djai-hint { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.djai-pill {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 999px;
    background: rgba(25, 230, 140, 0.08);
    border: 1px solid rgba(25, 230, 140, 0.16);
    color: #79e7c1;
    white-space: nowrap;
    font-weight: 600;
}
@keyframes djaiIn {
    from { opacity: 0; transform: translateY(14px) scale(0.98); }
    to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes djaiPulse {
    0%, 100% { box-shadow: 0 0 0 3px rgba(25, 230, 140, 0.16); }
    50% { box-shadow: 0 0 0 5px rgba(25, 230, 140, 0.06); }
}
@keyframes djaiDot {
    0%, 60%, 100% { transform: translateY(0); opacity: 0.45; }
    30% { transform: translateY(-3px); opacity: 1; }
}
@keyframes djaiSpin { to { transform: rotate(360deg); } }
@media (max-width: 560px) {
    .djai-panel {
        right: 8px;
        left: 8px;
        width: auto;
        max-width: none;
        height: min(620px, calc(100vh - var(--djai-bottom, 96px) - 12px));
    }
    .djai-hint { display: none; }
    .djai-hintrow { justify-content: flex-end; }
}
@media (prefers-reduced-motion: reduce) {
    .djai-panel, .djai-dot, .djai-dots i, .djai-send[data-busy="true"]::after { animation: none !important; }
    .djai-chip, .djai-send, .djai-iconbtn { transition: none !important; }
}
`;

    // -------------------------------------------------------------------------
    // DOM construction
    // -------------------------------------------------------------------------

    let els = null;

    function injectDocumentStyles() {
        if (document.getElementById("djai-doc-style")) return;
        const style = document.createElement("style");
        style.id = "djai-doc-style";
        style.textContent = `
[data-djai-topbar="true"] {
    display: inline-flex !important;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    padding: 0;
    cursor: pointer;
}
[data-djai-topbar="true"] svg {
    width: 21px !important;
    height: 21px !important;
    display: block;
    filter: drop-shadow(0 0 7px rgba(25, 230, 140, 0.28));
}
[data-djai-topbar="true"][data-djai-open="true"] {
    color: #19e68c !important;
    background-color: rgba(25, 230, 140, 0.10) !important;
}
`;
        document.head.appendChild(style);
    }

    function createChatUI() {
        const host = document.createElement("div");
        host.id = "djai-host";
        host.style.cssText =
            "position:fixed;inset:0;pointer-events:none;z-index:2147483000;";

        const shadow = host.attachShadow({ mode: "open" });
        const style = document.createElement("style");
        style.textContent = SHADOW_CSS;
        shadow.appendChild(style);

        const panel = document.createElement("section");
        panel.className = "djai-panel";
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-label", t("ariaChat"));
        panel.hidden = true;
        panel.innerHTML = `
<div class="djai-menu" hidden>
    <p class="djai-menu-title" data-i18n="menuTitle"></p>
    <p class="djai-menu-label" data-i18n="language"></p>
    <div class="djai-seg" role="group">
        <button type="button" data-act="lang" data-lang="ru">Русский</button>
        <button type="button" data-act="lang" data-lang="en">English</button>
    </div>
    <button type="button" class="djai-menu-btn" data-act="clear-history">
        <span aria-hidden="true">${ICONS.trash}</span><span data-i18n="clearHistory"></span>
    </button>
    <p class="djai-menu-note" data-i18n="privacyNote"></p>
</div>
<header class="djai-header">
    <div class="djai-id">
        <div class="djai-avatar" data-el="avatar">
            ${FALLBACK_LOGO}
            <img src="${DJ_ART_URL}" alt="" draggable="false">
        </div>
        <div class="djai-idtext">
            <div class="djai-title-row">
                <h2 class="djai-title" data-i18n="title"></h2>
                <span class="djai-tag" title="DJ understands English; your prompt is translated automatically">EN</span>
            </div>
            <div class="djai-status" data-el="statusWrap" data-active="false">
                <span class="djai-dot" aria-hidden="true"></span>
                <span data-el="statusText"></span>
            </div>
        </div>
    </div>
    <div class="djai-actions">
        <button type="button" class="djai-iconbtn djai-startbtn" data-act="start-dj" data-el="startBtn" hidden>${ICONS.play}</button>
        <button type="button" class="djai-iconbtn" data-act="menu" data-el="menuBtn">${ICONS.gear}</button>
        <button type="button" class="djai-iconbtn" data-act="close" data-el="closeBtn">${ICONS.close}</button>
    </div>
</header>
<div class="djai-messages" data-el="messages" role="log" aria-live="polite" aria-relevant="additions text"></div>
<div class="djai-suggest">
    <div class="djai-suggest-head">
        <span data-i18n="tryLabel"></span>
        <button type="button" class="djai-mini" data-act="refresh-suggest" data-el="refreshBtn">${ICONS.refresh}</button>
    </div>
    <div class="djai-chips" data-el="chips"></div>
</div>
<div class="djai-footer">
    <div class="djai-inputwrap">
        <textarea class="djai-input" data-el="input" rows="1" maxlength="${MAX_INPUT}" dir="auto" spellcheck="false" autocomplete="off"></textarea>
        <button type="button" class="djai-send" data-act="send" data-el="sendBtn">${ICONS.send}</button>
    </div>
    <div class="djai-hintrow">
        <span class="djai-hint" data-i18n="hint"></span>
        <span class="djai-pill"><span aria-hidden="true">${ICONS.note}</span><span data-i18n="translateNote"></span></span>
    </div>
</div>`;

        shadow.appendChild(panel);
        document.body.appendChild(host);

        const $ = (sel) => panel.querySelector(sel);
        els = {
            host,
            shadow,
            panel,
            menu: $(".djai-menu"),
            avatar: $('[data-el="avatar"]'),
            avatarImg: $('[data-el="avatar"] img'),
            statusWrap: $('[data-el="statusWrap"]'),
            statusText: $('[data-el="statusText"]'),
            startBtn: $('[data-el="startBtn"]'),
            menuBtn: $('[data-el="menuBtn"]'),
            closeBtn: $('[data-el="closeBtn"]'),
            messages: $('[data-el="messages"]'),
            chips: $('[data-el="chips"]'),
            refreshBtn: $('[data-el="refreshBtn"]'),
            input: $('[data-el="input"]'),
            sendBtn: $('[data-el="sendBtn"]'),
            langButtons: Array.from(panel.querySelectorAll('[data-act="lang"]')),
        };

        els.avatarImg.addEventListener("error", () => els.avatar.classList.add("is-fallback"));
        bindUIEvents();
        applyLanguage();
        renderHeader();
        renderMessages(true);
        renderSuggestions();
        updateComposer();
    }

    // -------------------------------------------------------------------------
    // Rendering
    // -------------------------------------------------------------------------

    function currentMessagesForUi() {
        // Pending bubbles are already in state.messages. Errors are stored by key
        // so they follow a live language switch without re-requesting the API.
        return state.messages;
    }

    function messageToHtml(m) {
        if (m.role === "user") {
            const text = esc(String(m.text || ""));
            let transHtml = "";
            if (m.translated && normalizeText(m.translated) !== normalizeText(m.text)) {
                const src = esc(String(m.srcLang || "auto").toUpperCase());
                transHtml =
                    '<div class="djai-trans">' +
                    '<div class="djai-trans-head"><span class="djai-trans-badge">' +
                    src +
                    " → EN</span><span>" +
                    esc(t("translatedAs")) +
                    "</span></div>" +
                    '<div class="djai-trans-text" lang="en" dir="ltr">' +
                    esc(String(m.translated)) +
                    "</div></div>";
            }
            return (
                '<div class="djai-row djai-row-user"><div class="djai-bubble djai-bubble-user"><div dir="auto">' +
                text +
                "</div>" +
                transHtml +
                "</div></div>"
            );
        }

        let body = "";
        let extraClass = "";
        if (m.status === "pending") {
            const stageMap = { translate: "stageTranslate", startdj: "stageStartDj", play: "stagePlay", apply: "stageApply", send: "stageSend" };
            const stageKey = stageMap[m.stage] || "stageSend";
            body =
                '<div class="djai-pending" role="status"><span class="djai-dots" aria-hidden="true"><i></i><i></i><i></i></span><span>' +
                esc(t(stageKey)) +
                "</span></div>";
        } else if (m.status === "error") {
            extraClass = " djai-bubble-error";
            const key = ERROR_KEYS.has(m.errorKey) ? m.errorKey : "errGeneric";
            body =
                '<div class="djai-error"><span class="djai-err-ico" aria-hidden="true">' +
                ICONS.warn +
                "</span><span>" +
                esc(t(key)) +
                "</span></div>";
        } else if (m.direct && Array.isArray(m.tracks) && m.tracks.length) {
            extraClass = " djai-bubble-direct";
            body += '<div class="djai-direct-intro">' + esc(t("directIntro")) + "</div>";
            body +=
                '<div class="djai-tracklist">' +
                m.tracks
                    .map((tr, idx) => {
                        const name = esc(String((tr && tr.name) || ""));
                        const artist = tr && tr.artist ? '<span class="djai-trackartist"> — ' + esc(String(tr.artist)) + "</span>" : "";
                        if (tr && tr.album) {
                            return (
                                '<div class="djai-trackitem"><span class="djai-trackbody"><span class="djai-album-label">' +
                                esc(t("albumLabel")) +
                                '</span><span class="djai-tracktitle">' +
                                name +
                                "</span>" +
                                artist +
                                "</span></div>"
                            );
                        }
                        return (
                            '<div class="djai-trackitem"><span class="djai-tracknum">' +
                            (idx + 1) +
                            '.</span><span class="djai-trackbody"><span class="djai-tracktitle">' +
                            name +
                            "</span>" +
                            artist +
                            "</span></div>"
                        );
                    })
                    .join("") +
                "</div>";
        } else {
            const text = m.text ? String(m.text) : "";
            if (text) {
                body += '<div lang="en" dir="auto">' + esc(text) + "</div>";
            } else {
                const key = m.generic === "accepted" ? "acceptedGeneric" : "appliedGeneric";
                body += "<div>" + esc(t(key)) + "</div>";
            }
            if (m.track && m.track.name) {
                const artist = m.track.artist ? " — " + esc(String(m.track.artist)) : "";
                body +=
                    '<div class="djai-track"><span class="djai-track-ico" aria-hidden="true">' +
                    ICONS.note +
                    '</span><span class="djai-track-label">' +
                    esc(t("nowPlaying")) +
                    ':</span><span class="djai-track-name">' +
                    esc(String(m.track.name)) +
                    artist +
                    "</span></div>";
            }
        }

        return (
            '<div class="djai-row djai-row-dj"><div class="djai-mini-avatar" aria-hidden="true">' +
            MINI_MARK +
            '</div><div class="djai-bubble djai-bubble-dj' +
            extraClass +
            '">' +
            body +
            "</div></div>"
        );
    }

    function renderMessages(forceScroll) {
        if (!els) return;
        const box = els.messages;
        const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 100;
        const welcome =
            '<div class="djai-row djai-row-dj"><div class="djai-mini-avatar" aria-hidden="true">' +
            MINI_MARK +
            '</div><div class="djai-bubble djai-bubble-dj djai-welcome">' +
            esc(t("welcome")) +
            (isDjActive() ? "" : " " + esc(t("welcomeIdle"))) +
            "</div></div>";

        let html = welcome;
        for (const m of currentMessagesForUi()) html += messageToHtml(m);
        box.innerHTML = html;

        if (forceScroll || nearBottom) {
            box.scrollTop = box.scrollHeight;
        }
    }

    function renderSuggestions() {
        if (!els) return;
        const cache = state.suggestions;
        const usable = cache && cache.lang === state.lang && Array.isArray(cache.items) && cache.items.length ? cache.items : null;

        els.chips.dataset.busy = state.busy ? "true" : "false";
        els.refreshBtn.disabled = state.suggestionsLoading || state.busy;
        els.refreshBtn.title = t("refresh");
        els.refreshBtn.setAttribute("aria-label", t("refresh"));
        els.chips.setAttribute("aria-label", t("suggestionsLabel"));

        if (state.suggestionsLoading && !usable) {
            els.chips.innerHTML =
                '<span class="djai-chip-skel" aria-hidden="true"></span><span class="djai-chip-skel" aria-hidden="true"></span><span class="djai-chip-skel" aria-hidden="true"></span>';
            return;
        }
        if (!usable) {
            els.chips.innerHTML = '<span class="djai-suggest-empty">' + esc(t("suggestionsEmpty")) + "</span>";
            return;
        }
        els.chips.innerHTML = usable
            .map(
                (it) =>
                    '<button type="button" class="djai-chip" data-act="chip" data-en="' +
                    esc(it.en) +
                    '" title="' +
                    esc("EN: " + it.en) +
                    '" dir="auto">' +
                    esc(it.display || it.en) +
                    "</button>"
            )
            .join("");
    }

    function renderHeader() {
        if (!els) return;
        const active = isDjActive();
        els.statusWrap.dataset.active = active ? "true" : "false";
        els.statusText.textContent = active ? t("online") : t("idle");
        els.startBtn.hidden = active;
        els.startBtn.title = t("startDj");
        els.startBtn.setAttribute("aria-label", t("startDj"));
        // Refresh welcome text (idle/on-air suffix) without yanking scroll.
        if (!state.messages.length) renderMessages(false);
        updateTopbarMarker();
        enhanceNativeDjButton();
    }

    function updateHeaderState() {
        if (!els) return;
        renderHeader();
        renderMessages(false);
    }

    function applyLanguage() {
        if (!els) return;
        const setText = (root, sel, value) => {
            const nodes = root.querySelectorAll(sel);
            nodes.forEach((n) => {
                n.textContent = value;
            });
        };
        els.panel.setAttribute("aria-label", t("ariaChat"));
        setText(els.panel, '[data-i18n="title"]', t("title"));
        setText(els.panel, '[data-i18n="menuTitle"]', t("menuTitle"));
        setText(els.panel, '[data-i18n="language"]', t("language"));
        setText(els.panel, '[data-i18n="clearHistory"]', t("clearHistory"));
        setText(els.panel, '[data-i18n="privacyNote"]', t("privacyNote"));
        setText(els.panel, '[data-i18n="tryLabel"]', t("tryLabel"));
        setText(els.panel, '[data-i18n="hint"]', t("hint"));
        setText(els.panel, '[data-i18n="translateNote"]', t("translateNote"));

        els.input.placeholder = t("placeholder");
        els.input.setAttribute("aria-label", t("placeholder"));
        els.menuBtn.title = t("settings");
        els.menuBtn.setAttribute("aria-label", t("settings"));
        els.closeBtn.title = t("close");
        els.closeBtn.setAttribute("aria-label", t("close"));
        els.startBtn.title = t("startDj");
        els.startBtn.setAttribute("aria-label", t("startDj"));
        els.langButtons.forEach((b) => {
            b.dataset.active = b.dataset.lang === state.lang ? "true" : "false";
            b.setAttribute("aria-pressed", b.dataset.lang === state.lang ? "true" : "false");
        });
        enhanceNativeDjButton();
    }

    function updateComposer() {
        if (!els) return;
        const hasText = !!els.input.value.trim();
        const disabled = state.busy || !hasText;
        els.sendBtn.disabled = disabled;
        els.sendBtn.dataset.busy = state.busy ? "true" : "false";
        const label = state.busy ? t("busy") : t("send");
        els.sendBtn.title = label;
        els.sendBtn.setAttribute("aria-label", label);
        els.input.setAttribute("aria-busy", state.busy ? "true" : "false");
    }

    function renderAll() {
        if (!els) return;
        applyLanguage();
        renderHeader();
        renderMessages(true);
        renderSuggestions();
        updateComposer();
        renderMenu();
    }

    function autoResizeInput() {
        if (!els) return;
        const ta = els.input;
        ta.style.height = "auto";
        const next = Math.max(24, Math.min(ta.scrollHeight, 108));
        ta.style.height = next + "px";
        ta.style.overflowY = ta.scrollHeight > 108 ? "auto" : "hidden";
    }

    // -------------------------------------------------------------------------
    // Suggestions
    // -------------------------------------------------------------------------

    function ensureSuggestions() {
        const cache = state.suggestions;
        const fresh = cache && cache.lang === state.lang && Array.isArray(cache.items) && cache.items.length && Date.now() - (cache.ts || 0) < SUGGESTIONS_TTL_MS;
        if (fresh) {
            renderSuggestions();
            return;
        }
        if (!state.suggestions || state.suggestions.lang !== state.lang) {
            state.suggestions = null;
            renderSuggestions();
        }
        fetchSuggestions(false);
    }

    let suggestionsReqSeq = 0;

    async function fetchSuggestions(force) {
        const lang = state.lang;
        const cache = state.suggestions;
        if (!force && cache && cache.lang === lang && cache.items && cache.items.length && Date.now() - (cache.ts || 0) < SUGGESTIONS_TTL_MS) {
            renderSuggestions();
            return;
        }

        // A newer request (refresh, language switch, new prompt) supersedes the old one.
        const reqId = ++suggestionsReqSeq;
        state.suggestionsLoading = true;
        if (cache && cache.lang !== lang) state.suggestions = null;
        renderSuggestions();

        let items = [];
        try {
            const raw = await fetchSuggestionsFromApi();
            if (raw.length) {
                items = raw.map((en) => ({ en, display: en }));
                if (lang !== "en") {
                    items = await Promise.all(
                        items.map(async (it) => {
                            try {
                                const tr = await translateText(it.en, lang);
                                return { en: it.en, display: (tr && tr.text) || it.en };
                            } catch (e) {
                                return it;
                            }
                        })
                    );
                }
            }
        } catch (e) {
            items = [];
        }

        if (reqId !== suggestionsReqSeq) return; // superseded while awaiting

        const fromFallback = !items.length;
        if (fromFallback) items = fallbackSuggestions(lang);

        if (state.lang !== lang) {
            // The user switched the interface language in the meantime.
            state.suggestionsLoading = false;
            renderSuggestions();
            fetchSuggestions(false);
            return;
        }

        state.suggestions = {
            lang,
            ts: fromFallback ? 0 : Date.now(),
            items,
        };
        saveSuggestions();
        state.suggestionsLoading = false;
        renderSuggestions();
    }

    // -------------------------------------------------------------------------
    // Menu, open/close, topbar marker
    // -------------------------------------------------------------------------

    function renderMenu() {
        if (!els) return;
        els.menu.hidden = !state.menuOpen;
        els.menuBtn.setAttribute("aria-expanded", state.menuOpen ? "true" : "false");
    }

    function toggleMenu(force) {
        state.menuOpen = typeof force === "boolean" ? force : !state.menuOpen;
        renderMenu();
    }

    function updateTopbarMarker() {
        const btn = document.querySelector('[data-djai-topbar="true"]');
        if (!btn) return;
        btn.setAttribute("data-djai-open", state.open ? "true" : "false");
        btn.setAttribute("aria-pressed", state.open ? "true" : "false");
    }

    function updatePanelMetrics() {
        if (!els) return;
        let barHeight = 0;
        const selectors = [
            ".main-nowPlayingBar-nowPlayingBar",
            '[data-testid="now-playing-bar"]',
            ".Root__nowPlaying-bar",
            ".main-nowPlayingBar-container",
            "footer",
        ];
        for (const sel of selectors) {
            const nodes = document.querySelectorAll(sel);
            for (const node of nodes) {
                const r = node.getBoundingClientRect();
                if (r.height >= 48 && r.height <= 160 && r.width > window.innerWidth * 0.5) {
                    barHeight = Math.max(barHeight, r.height);
                }
            }
            if (barHeight) break;
        }
        const bottom = Math.round((barHeight || 88) + 16);
        els.host.style.setProperty("--djai-bottom", bottom + "px");
    }

    function openChat() {
        if (!els) return;
        state.menuOpen = false;
        renderMenu();
        updatePanelMetrics();
        state.open = true;
        els.panel.hidden = false;
        renderHeader();
        renderMessages(true);
        renderSuggestions();
        updateComposer();
        ensureSuggestions();
        updateTopbarMarker();
        autoResizeInput();
        setTimeout(() => {
            if (state.open && els) els.input.focus({ preventScroll: true });
        }, 50);
    }

    function closeChat() {
        if (!els) return;
        state.open = false;
        state.menuOpen = false;
        renderMenu();
        els.panel.hidden = true;
        updateTopbarMarker();
    }

    function toggleChat() {
        if (state.open) closeChat();
        else openChat();
    }

    // -------------------------------------------------------------------------
    // Message flow
    // -------------------------------------------------------------------------

    function pushMessage(message) {
        state.messages.push(message);
        if (state.messages.length > MAX_HISTORY) {
            state.messages.splice(0, state.messages.length - MAX_HISTORY);
        }
        saveMessages();
    }

    function pushLocalError(key) {
        const msg = { id: uid(), role: "dj", status: "error", errorKey: key, text: "", ts: Date.now() };
        pushMessage(msg);
        renderMessages(true);
    }

    function setPendingStage(pending, stage) {
        pending.stage = stage;
        saveMessages();
        renderMessages(true);
    }

    async function handleSend(rawText, options) {
        const opts = options || {};
        let raw = String(rawText == null ? "" : rawText).trim();
        if (!raw || state.busy || !els) return;
        if (raw.length > MAX_INPUT) raw = raw.slice(0, MAX_INPUT);

        state.busy = true;
        state.menuOpen = false;
        renderMenu();
        els.input.value = "";
        autoResizeInput();
        updateComposer();
        renderSuggestions();

        const userMsg = {
            id: uid(),
            role: "user",
            text: raw,
            translated: null,
            srcLang: null,
            ts: Date.now(),
        };
        pushMessage(userMsg);

        const pending = {
            id: uid(),
            role: "dj",
            status: "pending",
            stage: opts.alreadyEnglish ? "send" : "translate",
            text: "",
            ts: Date.now(),
        };
        pushMessage(pending);
        renderMessages(true);

        const translationPromise = opts.alreadyEnglish
            ? Promise.resolve({ text: raw, src: "en" })
            : translateText(raw, "en").catch(() => null);

        try {
            // 1) Translate + resolve proper names against Spotify's catalog so the prompt
            let entityInfo = null;
            if (!opts.alreadyEnglish) {
                try {
                    entityInfo = await analyzeRequestEntities(raw);
                } catch (e) {
                    entityInfo = null;
                }
            }
            const tr = await translationPromise;

            // 1a-album) Explicit album requests start the album context directly so
            //           tracks play in the album's own order.
            const directAlbum = entityInfo && entityInfo.requestedAlbum ? entityInfo.requestedAlbum : null;
            if (directAlbum && directAlbum.uri) {
                const detectedRaw = String((tr && tr.src) || guessSourceLang(raw) || "auto").toLowerCase();
                const srcLang = displaySourceLang(raw, detectedRaw);
                const summary = exactAlbumSummary(directAlbum);
                const same = normalizeText(summary) === normalizeText(raw);
                if (srcLang !== "en" && !same) {
                    userMsg.srcLang = srcLang;
                    userMsg.translated = summary;
                    saveMessages();
                    renderMessages(true);
                }
                setPendingStage(pending, "play");
                try {
                    await playAlbum(directAlbum);
                } catch (e) {
                    throw makeUserError("errPlay");
                }
                pending.status = "done";
                pending.stage = null;
                pending.direct = true;
                pending.album = true;
                pending.tracks = [
                    {
                        name: directAlbum.name,
                        artist: albumArtistText(directAlbum),
                        album: true,
                    },
                ];
                pending.text = "";
                pending.track = null;
                pending.generic = "direct";
                pending.ts = Date.now();
                saveMessages();
                renderMessages(true);
                renderHeader();
                return;
            }

            // 1a) Explicit named tracks: resolve them in the catalog and start them in
            //     the requested order. DJ stays in charge of artists, eras, moods,
            //     deep cuts and "N tracks starting with X" requests.
            const namedTracks = entityInfo && Array.isArray(entityInfo.requestedTracks) ? entityInfo.requestedTracks : [];
            const requestedCount = entityInfo && entityInfo.parsed && entityInfo.parsed.count ? entityInfo.parsed.count : 0;
            const directTracks =
                namedTracks.length && !(requestedCount && namedTracks.length < requestedCount)
                    ? namedTracks.slice(0, requestedCount || namedTracks.length)
                    : [];
            if (directTracks.length) {
                const detectedRaw = String((tr && tr.src) || guessSourceLang(raw) || "auto").toLowerCase();
                const srcLang = displaySourceLang(raw, detectedRaw);
                const summary = exactTracksSummary(directTracks);
                const same = normalizeText(summary) === normalizeText(raw);
                if (srcLang !== "en" && !same) {
                    userMsg.srcLang = srcLang;
                    userMsg.translated = summary;
                    saveMessages();
                    renderMessages(true);
                }
                setPendingStage(pending, "play");
                try {
                    await playTrackList(directTracks);
                } catch (e) {
                    throw makeUserError("errPlay");
                }
                pending.status = "done";
                pending.stage = null;
                pending.direct = true;
                pending.tracks = directTracks.map((t) => ({
                    name: t.name,
                    artist: (t.artistNames || []).join(", "),
                }));
                pending.text = "";
                pending.track = null;
                pending.generic = "direct";
                pending.ts = Date.now();
                saveMessages();
                renderMessages(true);
                renderHeader();
                return;
            }

            const built = await buildPromptAndMeta(raw, tr, entityInfo, opts);
            const prompt = built.prompt;
            if (built.translated) {
                userMsg.srcLang = built.srcLang;
                userMsg.translated = built.translated;
                saveMessages();
                renderMessages(true);
            }

            // 2) Make sure DJ is active and the player exposes the "prompt" signal.
            if (!canSendPromptSignal()) setPendingStage(pending, "startdj");
            const useSignal = await ensureDjPromptSignal();
            const baseline = snapshotPlayback();

            let applied;
            if (useSignal) {
                // 3) Send the request through the player's native prompt signal — the real
                //    DJ requests path (mood, genre, artist, era, deep cuts, count, etc.).
                setPendingStage(pending, "send");
                await sendPromptSignal(prompt);
                applied = await waitForPromptResult(baseline, APPLY_TIMEOUT_MS);
            } else {
                // Legacy fallback for players that don't expose the prompt signal.
                setPendingStage(pending, "send");
                const result = await sendDjRequest(prompt);
                if (!result.ok) {
                    throw makeUserError(statusToErrorKey(result.status), { status: result.status, retryAfter: result.retryAfter });
                }
                setPendingStage(pending, "apply");
                applied = await waitForDjApply(baseline, APPLY_TIMEOUT_MS);
            }

            pending.status = "done";
            pending.stage = null;
            pending.ts = Date.now();
            if (applied.applied) {
                pending.text = applied.narration || "";
                pending.track = applied.track || null;
                pending.generic = applied.narration ? "narration" : "applied";
            } else {
                pending.text = "";
                pending.track = null;
                pending.generic = "accepted";
            }
            saveMessages();
            renderMessages(true);
            renderHeader();
            // Refresh personalized suggestions for the new segment in the background.
            fetchSuggestions(true);
        } catch (err) {
            const key = err && err.userKey && ERROR_KEYS.has(err.userKey) ? err.userKey : "errGeneric";
            pending.status = "error";
            pending.stage = null;
            pending.errorKey = key;
            pending.ts = Date.now();
            saveMessages();
            renderMessages(true);
            // Give the user their text back if the composer is still empty.
            if (els.input && !els.input.value.trim() && !opts.fromSuggestion) {
                els.input.value = raw;
                autoResizeInput();
            }
        } finally {
            state.busy = false;
            updateComposer();
            renderSuggestions();
            if (state.open && els) {
                renderHeader();
                els.input.focus({ preventScroll: true });
            }
        }
    }

    function clearHistory() {
        state.messages = [];
        saveMessages();
        state.menuOpen = false;
        renderMenu();
        renderMessages(true);
        updateComposer();
        if (els) els.input.focus({ preventScroll: true });
    }

    async function switchLanguage(lang) {
        if (lang !== "ru" && lang !== "en") return;
        if (state.lang === lang) return;
        state.lang = lang;
        saveSettings();
        renderAll();
        if (!state.suggestions || state.suggestions.lang !== lang) {
            state.suggestions = null;
            renderSuggestions();
            fetchSuggestions(false);
        }
    }

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------

    function bindUIEvents() {
        els.panel.addEventListener("click", (e) => {
            const target = e.target instanceof Element ? e.target : null;
            if (!target) return;

            const langBtn = target.closest('[data-act="lang"]');
            if (langBtn) {
                switchLanguage(langBtn.dataset.lang);
                return;
            }

            const actEl = target.closest("[data-act]");
            if (!actEl) {
                // A click inside the panel, outside the menu, closes the menu.
                if (state.menuOpen && !target.closest(".djai-menu")) {
                    state.menuOpen = false;
                    renderMenu();
                }
                return;
            }
            const act = actEl.dataset.act;
            if (act === "close") closeChat();
            else if (act === "menu") toggleMenu();
            else if (act === "start-dj") startDjStream();
            else if (act === "refresh-suggest") fetchSuggestions(true);
            else if (act === "send") handleSend(els.input.value);
            else if (act === "chip") handleSend(actEl.dataset.en || actEl.textContent || "", { alreadyEnglish: true, fromSuggestion: true });
            else if (act === "clear-history") clearHistory();
        });

        els.input.addEventListener("input", () => {
            autoResizeInput();
            updateComposer();
        });

        els.input.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                if (state.busy) return; // let the user keep typing while DJ is busy
                e.preventDefault();
                handleSend(els.input.value);
            } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (state.menuOpen) {
                    state.menuOpen = false;
                    renderMenu();
                } else {
                    closeChat();
                }
            }
        });

        els.panel.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && e.target !== els.input) {
                e.preventDefault();
                e.stopPropagation();
                if (state.menuOpen) {
                    state.menuOpen = false;
                    renderMenu();
                } else {
                    closeChat();
                }
            }
        });

        // Click outside the panel closes the settings popover.
        window.addEventListener(
            "pointerdown",
            (e) => {
                if (!state.menuOpen || !els) return;
                const path = typeof e.composedPath === "function" ? e.composedPath() : [];
                if (path.indexOf(els.host) === -1) {
                    state.menuOpen = false;
                    renderMenu();
                }
            },
            true
        );

        window.addEventListener("resize", updatePanelMetrics);
    }

    function isDjPlaylistRef(value) {
        return typeof value === "string" && value.indexOf(DJ_ID_PREFIX) !== -1;
    }

    // The desktop client renders its own round blue DJ button in the playbar while a
    // DJ session is active. Natively it "jumps" to different DJ picks; on mobile the
    // same button opens the DJ chat. We turn it into the chat launcher.
    function isNativeDjButton(target) {
        const btn = target instanceof Element ? target.closest("button") : null;
        if (!btn) return false;
        if (btn.classList.contains("Gf9V3C4X_WPPfvjwXujC") || btn.hasAttribute("data-djai-native")) return true;
        const bar = btn.closest(".main-nowPlayingBar-extraControls");
        if (!bar) return false;
        // Other playbar controls have a test id, aria-label or role; the DJ button has none.
        if (btn.hasAttribute("data-testid") || btn.getAttribute("aria-label") || btn.getAttribute("role")) return false;
        if (!btn.parentElement || !btn.parentElement.matches('span[role="presentation"]')) return false;
        if (!btn.querySelector('svg[data-encore-id="icon"]')) return false;
        const bg = btn.style && btn.style.backgroundColor;
        return typeof bg === "string" && bg.length > 0;
    }

    function findNativeDjButton() {
        const direct = document.querySelector("button.Gf9V3C4X_WPPfvjwXujC, button[data-djai-native]");
        if (direct) return direct;
        const bar = document.querySelector(".main-nowPlayingBar-extraControls");
        if (!bar) return null;
        const buttons = bar.querySelectorAll("button");
        for (const btn of buttons) {
            if (isNativeDjButton(btn)) return btn;
        }
        return null;
    }

    function enhanceNativeDjButton() {
        const btn = findNativeDjButton();
        if (!btn) return;
        btn.setAttribute("data-djai-native", "true");
        btn.setAttribute("aria-label", t("nativeDjAria"));
        btn.title = t("nativeDjTooltip");
        const applyTip = () => {
            const label = t("nativeDjTooltip");
            const tip = btn._tippy;
            if (!tip) return;
            try {
                if (typeof tip.setContent === "function") tip.setContent(label);
            } catch (e) {
                // tooltip content is cosmetic; ignore
            }
            // The native tooltip is rendered by React from a fixed element; update its
            // visible text as well so it says "Open the DJ AI chat" instead of "Jump".
            try {
                const popper = tip.popper;
                const node = popper && typeof popper.querySelector === "function" ? popper.querySelector("#hover-or-focus-tooltip") : null;
                if (node && node.textContent !== label) node.textContent = label;
            } catch (e) {
                // ignore
            }
        };
        applyTip();
        if (!btn.dataset.djaiTipBound) {
            btn.dataset.djaiTipBound = "true";
            // Tippy may be created lazily on the first hover/focus, so refresh right after it opens.
            const refreshTip = () => {
                applyTip();
                setTimeout(applyTip, 40);
                setTimeout(applyTip, 160);
                setTimeout(applyTip, 320);
            };
            btn.addEventListener("mouseenter", refreshTip);
            btn.addEventListener("focus", refreshTip);
        }
    }

    let nativeDjObserver = null;
    let nativeDjObservedBar = null;

    function setupNativeDjButtonObserver() {
        const attach = () => {
            const bar = document.querySelector(".main-nowPlayingBar-extraControls");
            if (!bar) return false;
            if (nativeDjObservedBar !== bar) {
                if (nativeDjObserver) nativeDjObserver.disconnect();
                nativeDjObservedBar = bar;
                nativeDjObserver = new MutationObserver(() => enhanceNativeDjButton());
                nativeDjObserver.observe(bar, { childList: true, subtree: true });
            }
            enhanceNativeDjButton();
            return true;
        };
        if (attach()) return;
        let tries = 0;
        const timer = setInterval(() => {
            tries++;
            if (attach() || tries >= 30) clearInterval(timer);
        }, 500);
    }

    function findDjNavTarget(target) {
        if (!(target instanceof Element)) return null;

        // Explicit native buttons inside DJ rows/cards (Pause DJ, Play, etc.) keep their job.
        if (target.closest("button")) return null;

        const row = target.closest('.main-yourLibraryX-listItem, [data-encore-id="listRow"]');
        if (row) {
            const labelledBy = row.getAttribute("aria-labelledby") || "";
            const titleNode = row.querySelector('[id^="listrow-title-"]');
            const titleId = titleNode ? titleNode.id : "";
            if (isDjPlaylistRef(labelledBy) || isDjPlaylistRef(titleId)) return row;
        }

        const anchor = target.closest("a[href]");
        if (anchor && isDjPlaylistRef(anchor.getAttribute("href") || "")) return anchor;

        const container = target.closest(
            ".view-homeShortcutsGrid-shortcut, .view-homeShortcutsGrid-draggable, .main-card-card, [data-encore-id=\"card\"], [data-testid=\"card\"]"
        );
        if (container) {
            const a = container.querySelector("a[href]");
            if (a && isDjPlaylistRef(a.getAttribute("href") || "")) return container;
        }
        return null;
    }

    function onDocumentClickCapture(e) {
        if (e.button !== undefined && e.button !== 0) return;

        // Native blue DJ icon in the playbar → open the DJ AI chat instead of jumping picks.
        if (isNativeDjButton(e.target)) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            if (state.open) {
                if (els) els.input.focus({ preventScroll: true });
            } else {
                openChat();
            }
            return;
        }

        const hit = findDjNavTarget(e.target);
        if (!hit) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (state.open) {
            if (els) els.input.focus({ preventScroll: true });
        } else {
            openChat();
        }
    }

    // -------------------------------------------------------------------------
    // Topbar button
    // -------------------------------------------------------------------------

    function decorateTopbarButton(button, wrapper) {
        if (!button) return;
        button.setAttribute("data-djai-topbar", "true");
        button.setAttribute("aria-label", "DJ AI");
        button.setAttribute("aria-pressed", state.open ? "true" : "false");
        button.setAttribute("data-djai-open", state.open ? "true" : "false");
        if (wrapper && wrapper.classList) wrapper.classList.add("djai-topbar-wrap");
    }

    let topbarCreateTried = false;

    function tryCreateTopbarViaSpicetify() {
        try {
            const S = getSpicetify();
            if (!S || !S.Topbar || typeof S.Topbar.Button !== "function") return false;
            if (topbarCreateTried) return !!document.querySelector('[data-djai-topbar="true"]');
            topbarCreateTried = true;
            const btn = new S.Topbar.Button("DJ AI", TOPBAR_ICON, () => toggleChat(), false, true);
            const button = btn && btn.button;
            const wrapper = btn && btn.element;
            if (!button) return false;
            decorateTopbarButton(button, wrapper);
            return true;
        } catch (e) {
            return false;
        }
    }

    function manualTopbarFallback() {
        if (document.querySelector('[data-djai-topbar="true"]')) return true;
        const container = document.querySelector(
            ".main-globalNav-contentRight > .main-actionButtons, .main-actionButtons, .main-topBar-container .main-actionButtons"
        );
        if (!container) return false;
        const ref = container.querySelector("button");
        const button = document.createElement("button");
        button.type = "button";
        button.className = ref ? ref.className : "main-actionButtons-button";
        button.title = "DJ AI";
        button.innerHTML = TOPBAR_ICON;
        decorateTopbarButton(button);
        button.addEventListener("click", (e) => {
            e.preventDefault();
            toggleChat();
        });
        container.prepend(button);
        return true;
    }

    async function setupTopbar() {
        for (let i = 0; i < 40; i++) {
            if (tryCreateTopbarViaSpicetify()) {
                // Confirm the button really made it into the DOM (Topbar can occasionally be mid-rebuild).
                for (let j = 0; j < 8; j++) {
                    if (document.querySelector('[data-djai-topbar="true"]')) return;
                    await sleep(150);
                }
                // Topbar never attached the button — use a direct DOM fallback instead.
                if (manualTopbarFallback()) return;
            } else if (manualTopbarFallback()) {
                return;
            }
            await sleep(300);
        }
    }

    // -------------------------------------------------------------------------
    // Init
    // -------------------------------------------------------------------------

    async function waitForSpicetify() {
        for (let i = 0; i < 120; i++) {
            const S = getSpicetify();
            if (S && S.Player && S.Platform) return true;
            await sleep(250);
        }
        return false;
    }

    async function init() {
        const ready = await waitForSpicetify();
        if (!ready) {
            console.warn("[DJ AI Chat] Spicetify did not become ready; extension disabled.");
            return;
        }

        injectDocumentStyles();
        createChatUI();

        // Open the chat when the user clicks DJ in the library / home shortcuts / cards,
        // instead of navigating to the playlist. Explicit Play/Pause buttons still work.
        document.addEventListener("click", onDocumentClickCapture, true);
        document.addEventListener("auxclick", onDocumentClickCapture, true);

        // Repurpose the native playbar DJ icon (tooltip, aria-label, live updates).
        setupNativeDjButtonObserver();

        // Keep the "on air" header in sync with playback.
        try {
            const S = getSpicetify();
            if (S.Player && typeof S.Player.addEventListener === "function") {
                S.Player.addEventListener("songchange", updateHeaderState);
                S.Player.addEventListener("onplaypause", () => {
                    if (els) renderHeader();
                });
            }
        } catch (e) {
            // Header still refreshes each time the chat opens.
        }

        await setupTopbar();
    }

    init().catch((err) => {
        console.error("[DJ AI Chat] init failed:", err);
    });
})();
