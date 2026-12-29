// DJ Desktop Chat — unofficial Spicetify extension
// Author: Delnexx (https://github.com/Delnexx)
// -----------------------------------------------------------------------------
// Adds a lightweight, phone-style text chat with Spotify's AI DJ to the desktop
// client, opened from Spotify's own DJ button and DJ entries.
//
// How it works (minimal-resource path):
//   * No local LLM, no Whisper/TTS, no GPU work, no background daemon, no API key.
//   * Requests are translated (any language -> English) via the free Google
//     Translate web endpoint, with MyMemory as a fallback, and sent to DJ AI as a
//     whole prompt — no token splitting or entity guessing. Only two explicit
//     cases are started directly from the Spotify catalog: "play album <title>"
//     requests and quoted song titles ("Song" by Artist). Everything else is
//     handled by DJ AI.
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
//   * The desktop playbar DJ icon opens the chat on first click; clicking it
//     again while the chat is open asks DJ for another automatic pick - the
//     same native "jump" signal / jump track path Spotify's own DJ button uses,
//     with an automatic English prompt as fallback.
//   * DJ narration is decoded from the client's own playback metadata and shown
//     in the chat (translated to Russian as text when the interface is Russian).
//   * Official Spotify DJ voices can be switched through the product state; no
//     local text-to-speech or audio processing is involved.
//   * Personalized prompt suggestions come from GetSuggestedPrompts.
//   * Voice input: microphone -> WebM/Opus via MediaRecorder -> 16 kHz mono WAV
//     (Web Audio API) -> public Hugging Face Space k2-fsa/automatic-speech-
//     recognition (sherpa-onnx, 25 European languages incl. Russian + English)
//     -> recognized text is inserted into the composer for review. Spotify must
//     be launched with --enable-media-stream --use-fake-ui-for-media-stream:
//     without them Spotify's CEF client never answers media permission requests.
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
    const APPLY_TIMEOUT_MS = 30000;
    const PROMPT_MAX_LENGTH = 500;
    const START_DJ_TIMEOUT_MS = 15000;
    const SUGGESTIONS_TTL_MS = 30 * 60 * 1000;
    const INPUT_TYPE_TEXT = 2;
    const PROMPT_SIGNAL_ID = "prompt";
    // Native Spotify DJ "jump" signal (the playbar DJ button sends it when the
    // session is live); handled the same way when the icon is clicked again.
    const JUMP_SIGNAL_ID = "jump";
    const NEXT_PICK_TIMEOUT_MS = 30000;
    // A quick second click of a double-click right after opening the chat should
    // only focus the composer, not skip the mix the user hasn't seen yet.
    const OPEN_CLICK_GRACE_MS = 650;
    // Used only when neither the jump signal nor a jump track is available.
    const AUTO_NEXT_PROMPTS = [
        "Play something different.",
        "Pick some different tracks for me.",
        "Give me another selection of songs.",
        "Refresh the music with different tracks.",
        "I want to hear something else. Pick new tracks.",
    ];

    // Voice input: recording is transcoded in memory to 16 kHz mono PCM WAV and
    // transcribed by the public k2-fsa ASR demo Space (sherpa-onnx, Parakeet
    // TDT 0.6B v3 covers 25 European languages including Russian and English).
    // The Space runs on CPU with no account and no daily GPU quota; the Space
    // caps uploads at 40 seconds, hence the 35-second recording limit.
    const VOICE_ASR_URL = "https://k2-fsa-automatic-speech-recognition.hf.space";
    const VOICE_ASR_LANGUAGE = "25 European languages";
    const VOICE_ASR_MODEL = "csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8";
    const VOICE_SAMPLE_RATE = 16000;
    const VOICE_MAX_MS = 35000;
    const VOICE_MIN_MS = 350;
    const VOICE_MIC_TIMEOUT_MS = 6000;
    const VOICE_TRANSCRIBE_TIMEOUT_MS = 60000;
    const VOICE_QUEUE_TIMEOUT_MS = 40000;
    // Below these levels the clip is background noise / silence: don't upload it.
    const VOICE_SILENCE_RMS = 0.005;
    const VOICE_SILENCE_PEAK = 0.02;

    const LS = {
        history: "djai.history.v1",
        settings: "djai.settings.v1",
        suggestions: "djai.suggestions.v1",
        device: "djai.device.v1",
    };

    // Official Spotify DJ personas (same product-state keys the mobile app uses).
    // Selecting a language changes DJ's native voice and spoken language; no local
    // TTS engine is involved. Russian is text-only: with the Russian interface,
    // DJ narration is translated and shown as text in the chat.
    const PRODUCT_STATE_DJ_LANGUAGE = "dj-language";
    const PRODUCT_STATE_DJ_COMMENTARY = "dj-voice-commentary";
    const DEFAULT_DJ_VOICE = "en-US-x";
    const DJ_VOICE_OPTIONS = [
        { personaId: "en-US-x", label: "English", name: "DJ X (US)", lang: "en" },
        { personaId: "es-MX-1", label: "Español", name: "Fabi (MX)", lang: "es" },
        { personaId: "de-DE-z", label: "Deutsch", name: "Ben", lang: "de" },
        { personaId: "fr-FR-a", label: "Français", name: "Maia", lang: "fr" },
        { personaId: "pt-BR-b", label: "Português", name: "Dani (BR)", lang: "pt" },
        { personaId: "it-IT-c", label: "Italiano", name: "Alex", lang: "it" },
    ];

    // -------------------------------------------------------------------------
    // Localization
    // -------------------------------------------------------------------------

    const STRINGS = {
        ru: {
            title: "DJ AI",
            ariaChat: "Чат с DJ AI",
            online: "В эфире",
            idle: "Готов к эфиру",
            heroTitleActive: "Что включаем?",
            heroSubActive: "Опиши настроение, жанр, исполнителя или эпоху — DJ подберёт музыку и объяснит выбор.",
            heroTitleIdle: "DJ пока не в эфире",
            heroSubIdle: "Напиши запрос или нажми «Включить DJ» в шапке — эфир запустится, и DJ сам подберёт первые треки.",
            heroTip1: "Любой язык → English",
            heroTip2: "Иконка DJ ещё раз — новый микс",
            heroTip2Idle: "Нажми «Включить DJ» — эфир запустится",
            heroTip3: "Голосовой ввод — кнопка микрофона",
            placeholder: "Напиши DJ, что хочешь услышать…",
            send: "Отправить",
            hint: "Enter: отправить · DJ-иконка: новый микс",
            voiceInput: "Голосовой ввод",
            voiceStop: "Остановить запись",
            voiceCancel: "Отменить",
            voiceRequesting: "Запрашиваю доступ к микрофону…",
            voiceListening: "Слушаю…",
            voiceStopHint: "нажмите ещё раз, чтобы остановить",
            voiceTranscribing: "Распознаю речь…",
            voiceInserted: "Готово — текст добавлен в поле запроса.",
            voiceLimit: "Достигнут лимит запроса (500 символов) — текст не поместился.",
            translateNote: "Любой язык → English",
            tryLabel: "Попробуй",
            refresh: "Обновить подсказки",
            hideSuggestions: "Свернуть подсказки",
            showSuggestions: "Показать подсказки",
            settings: "Настройки",
            close: "Закрыть чат",
            closeMenu: "Закрыть настройки",
            startDj: "Включить эфир DJ",
            startDjShort: "Включить DJ",
            nextPick: "Подобрать другие треки",
            nextPickShort: "Другой микс",
            autoPickTag: "Автоподбор",
            nativeDjAria: "DJ AI — открыть чат",
            nativeDjTooltip: "Открыть чат с DJ AI",
            nativeDjNextAria: "DJ AI — подобрать другие треки",
            nativeDjNext: "DJ AI: подобрать другие треки",
            nativeDjStartAria: "DJ AI — включить эфир и подобрать треки",
            nativeDjStart: "DJ AI: включить эфир и подобрать треки",
            menuTitle: "Настройки",
            language: "Язык интерфейса",
            djVoiceLanguage: "Язык голоса DJ",
            djVoiceNote: "Голос и язык ответов DJ изменятся при следующем запросе. Используются официальные голоса Spotify.",
            errVoice: "Не удалось сменить голос DJ. Попробуй ещё раз.",
            clearHistory: "Очистить историю чата",
            privacyNote:
                "Запрос переводится на английский через Google Translate (резерв — MyMemory) и отправляется в Spotify DJ. Названия альбомов и треков в кавычках уточняются по каталогу Spotify. Голос DJ выбирается среди официальных голосов Spotify. В русском интерфейсе текст ответа DJ переводится на русский и показывается в чате. При голосовом вводе записанный фрагмент отправляется в публичное демо k2-fsa (sherpa-onnx) на Hugging Face для распознавания речи. Локальные ИИ-модели и озвучка не используются.",
            stageTranslate: "Перевожу запрос на английский…",
            stageStartDj: "Включаю эфир DJ…",
            stagePlay: "Включаю выбранные треки…",
            stageSend: "DJ думает…",
            stageApply: "DJ меняет подборку…",
            stageNext: "Подбираю другие треки…",
            directIntro: "Включаю по запросу:",
            albumLabel: "Альбом",
            nowPlaying: "Сейчас играет",
            translatedAs: "Переведено на английский",
            appliedGeneric: "Готово — DJ обновил подборку под твой запрос.",
            acceptedGeneric: "Запрос принят. DJ скоро обновит подборку.",
            nextDone: "Готово — DJ подобрал другую подборку.",
            nextStarted: "Эфир DJ включён — вот его первая подборка.",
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
            errNextNone: "Не получилось подобрать другие треки. Попробуй ещё раз или напиши запрос.",
            errNextTimeout: "DJ не успел подобрать другие треки. Нажми иконку DJ ещё раз.",
            errMicBlocked:
                "Spotify не открыл доступ к микрофону. Запусти Spotify с флагами --enable-media-stream и --use-fake-ui-for-media-stream (инструкция — в README, раздел «Voice input setup»).",
            errMicDenied: "Доступ к микрофону запрещён. Разреши Spotify использовать микрофон в настройках Windows и попробуй снова.",
            errMicNotFound: "Микрофон не найден. Подключи его и попробуй снова.",
            errMicBusy: "Не удалось получить звук с микрофона — возможно, он занят другим приложением.",
            errVoiceUnsupported: "Голосовой ввод недоступен в этой версии Spotify.",
            errVoiceTooShort: "Слишком короткая запись. Нажми на микрофон и скажи запрос целиком.",
            errVoiceNoSpeech: "Речь не распознана. Попробуй сказать ещё раз чуть громче.",
            errVoiceService: "Не удалось распознать речь. Проверь соединение с интернетом и попробуй ещё раз.",
            errVoiceGeneric: "Не удалось записать голос. Попробуй ещё раз.",
            busy: "DJ уже обрабатывает запрос…",
            suggestionsEmpty: "Подсказки появятся через мгновение…",
            suggestionsLabel: "Персональные подсказки DJ",
        },
        en: {
            title: "DJ AI",
            ariaChat: "Chat with DJ AI",
            online: "On air",
            idle: "Ready to pick your music",
            heroTitleActive: "What are we playing?",
            heroSubActive: "Describe a mood, genre, artist or era — DJ will pick the music and explain the choice.",
            heroTitleIdle: "DJ is off air right now",
            heroSubIdle: "Type a request or press “Start DJ” in the header — the session starts and DJ picks the first tracks.",
            heroTip1: "Any language → English",
            heroTip2: "DJ icon again — new mix",
            heroTip2Idle: "Press “Start DJ” to go live",
            heroTip3: "Voice input — use the mic button",
            placeholder: "Tell DJ what you want to hear…",
            send: "Send",
            hint: "Enter: send · DJ icon again: new mix",
            voiceInput: "Voice input",
            voiceStop: "Stop recording",
            voiceCancel: "Cancel",
            voiceRequesting: "Requesting microphone access…",
            voiceListening: "Listening…",
            voiceStopHint: "click again to stop",
            voiceTranscribing: "Transcribing speech…",
            voiceInserted: "Done — text added to your request.",
            voiceLimit: "Request limit reached (500 characters) — the text didn't fit.",
            translateNote: "Any language → English",
            tryLabel: "Try",
            refresh: "Refresh suggestions",
            hideSuggestions: "Collapse suggestions",
            showSuggestions: "Show suggestions",
            settings: "Settings",
            close: "Close chat",
            closeMenu: "Close settings",
            startDj: "Start DJ session",
            startDjShort: "Start DJ",
            nextPick: "Pick different tracks",
            nextPickShort: "New mix",
            autoPickTag: "Auto pick",
            nativeDjAria: "DJ AI — open chat",
            nativeDjTooltip: "Open the DJ AI chat",
            nativeDjNextAria: "DJ AI — pick different tracks",
            nativeDjNext: "DJ AI: pick different tracks",
            nativeDjStartAria: "DJ AI — start the session and pick tracks",
            nativeDjStart: "DJ AI: start the session and pick tracks",
            menuTitle: "Settings",
            language: "Interface language",
            djVoiceLanguage: "DJ voice language",
            djVoiceNote: "DJ's voice and spoken language change on your next request. Uses official Spotify voices.",
            errVoice: "Couldn't change DJ voice. Please try again.",
            clearHistory: "Clear chat history",
            privacyNote:
                "Your request is translated to English via Google Translate (MyMemory fallback) and sent to Spotify DJ. Album titles and quoted song titles are verified against the Spotify catalog. DJ's voice is chosen from official Spotify voices. With the Russian interface, DJ's narration is translated to Russian and shown as text in the chat. With voice input, the recorded clip is sent to the public k2-fsa (sherpa-onnx) demo on Hugging Face for speech recognition. No local AI models or voice synthesis are used.",
            stageTranslate: "Translating to English…",
            stageStartDj: "Starting the DJ session…",
            stagePlay: "Starting the requested tracks…",
            stageSend: "DJ is thinking…",
            stageApply: "DJ is changing the mix…",
            stageNext: "Picking different tracks…",
            directIntro: "Playing your request:",
            albumLabel: "Album",
            nowPlaying: "Now playing",
            translatedAs: "Translated to English",
            appliedGeneric: "Done — DJ refreshed the mix for your request.",
            acceptedGeneric: "Request accepted. DJ will update the mix shortly.",
            nextDone: "Done — DJ picked a different mix.",
            nextStarted: "DJ session started — here's the first pick.",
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
            errNextNone: "Couldn't pick different tracks. Try again or type a request.",
            errNextTimeout: "DJ didn't manage to pick different tracks in time. Tap the DJ icon again.",
            errMicBlocked:
                "Spotify didn't give microphone access. Launch Spotify with --enable-media-stream and --use-fake-ui-for-media-stream (see the Voice input setup section in the README).",
            errMicDenied: "Microphone access was denied. Allow Spotify to use the microphone in Windows settings and try again.",
            errMicNotFound: "No microphone found. Connect one and try again.",
            errMicBusy: "Couldn't capture audio from the microphone — it may be in use by another app.",
            errVoiceUnsupported: "Voice input isn't available in this Spotify build.",
            errVoiceTooShort: "The recording is too short. Tap the mic and say the whole request.",
            errVoiceNoSpeech: "No speech recognized. Try saying it again a bit louder.",
            errVoiceService: "Couldn't transcribe the speech. Check your internet connection and try again.",
            errVoiceGeneric: "Couldn't record your voice. Please try again.",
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
        "errNextNone",
        "errNextTimeout",
        "errMicBlocked",
        "errMicDenied",
        "errMicNotFound",
        "errMicBusy",
        "errVoiceUnsupported",
        "errVoiceTooShort",
        "errVoiceNoSpeech",
        "errVoiceService",
        "errVoiceGeneric",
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
        next: '<svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true"><path d="M5 5.7v12.6c0 .8.9 1.3 1.6.8l8.2-6.3a1 1 0 0 0 0-1.6L6.6 4.9C5.9 4.4 5 4.9 5 5.7Z"/><rect x="16.6" y="4.6" width="2.2" height="14.8" rx="1"/></svg>',
        spark: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M11 2.8 12.7 7.5c.2.5.6.9 1.1 1.1l4.7 1.7-4.7 1.7c-.5.2-.9.6-1.1 1.1L11 17.8l-1.7-4.7c-.2-.5-.6-.9-1.1-1.1L3.5 10.3l4.7-1.7c.5-.2.9-.6 1.1-1.1L11 2.8Z"/><path d="m18.8 14.6.9 2.2c.1.2.3.4.5.5l2.2.9-2.2.9c-.2.1-.4.3-.5.5l-.9 2.2-.9-2.2c-.1-.2-.3-.4-.5-.5l-2.2-.9 2.2-.9c.2-.1.4-.3.5-.5l.9-2.2Z" opacity=".78"/></svg>',
        chevron: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
        arrow: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
        gear: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8.9 19.35a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.54 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.65 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.54h.08A1.7 1.7 0 0 0 10.1 3V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.46 9v.08a1.7 1.7 0 0 0 1.56 1.02H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z"/></svg>',
        close: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
        closeSm: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
        send: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M3.4 20.4 21.2 12 3.4 3.6l2.1 7.1 9.2 1.3-9.2 1.3-2.1 7.1Z"/></svg>',
        mic: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.2a6.5 6.5 0 0 0 13 0"/><path d="M12 17.7V21M8.7 21h6.6"/></svg>',
        stop: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2.6"/></svg>',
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

    async function catalogSearch(kind, variables) {
        const S = getSpicetify();
        const P = getPlatform();
        const D = (S && S.GraphQL && S.GraphQL.Definitions) || {};
        const def = D[kind] || GQL_FALLBACK[kind];
        if (S && S.GraphQL && typeof S.GraphQL.Request === "function") {
            return await S.GraphQL.Request(def, variables);
        }
        // Some Spicetify builds expose the loader only on the Platform API.
        if (P && typeof P.GraphQLLoader === "function") {
            return await P.GraphQLLoader(def, variables);
        }
        throw new Error("Spotify GraphQL is not available");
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

    function simplifyTitle(name) {
        return String(name || "")
            .replace(/\s*[\(\[][^\)\]]*[\)\]]\s*/g, " ")
            .replace(/\s+-\s+.*$/, " ")
            .replace(/\s+/g, " ")
            .trim();
    }

    function cleanPhrase(value) {
        return String(value || "")
            .replace(/^[\s"'«»“”„.,!?;:\-–—]+/u, "")
            .replace(/[\s"'«»“”„.,!?;:\-–—]+$/u, "")
            .replace(/\s+/g, " ")
            .trim();
    }

    function withoutQuotedText(text) {
        return String(text || "")
            .replace(/«[^«»]*»/g, " ")
            .replace(/“[^“”]*”/g, " ")
            .replace(/„[^„“”]*[“”"]/g, " ")
            .replace(/"[^"]*"/g, " ")
            .replace(/(?:^|[\s(\[{])'[^']*'(?=$|[\s)\]}.,!?;:])/g, " ");
    }

    function extractQuotedSpans(text) {
        const srcText = String(text || "");
        const patterns = [
            /«([^«»]{1,160})»/g,
            /“([^“”]{1,160})”/g,
            /„([^„“”]{1,160})[“”"]/g,
            /"([^"]{1,160})"/g,
            /(?:^|[\s(\[{])'([^']{1,160})'(?=$|[\s)\]}.,!?;:])/g,
            /(?:^|[\s(\[{])‘([^‘’]{1,160})’(?=$|[\s)\]}.,!?;:])/g,
        ];
        const found = [];
        patterns.forEach((re) => {
            let m;
            while ((m = re.exec(srcText))) {
                const inner = m[1] || "";
                const value = inner.trim();
                if (!value) continue;
                const innerPos = m.index + m[0].indexOf(inner);
                found.push({
                    text: value,
                    start: innerPos,
                    end: innerPos + inner.length,
                    rawStart: m.index,
                    rawEnd: m.index + m[0].length,
                });
            }
        });
        found.sort((a, b) => a.rawStart - b.rawStart);
        const out = [];
        for (const q of found) {
            if (out.some((x) => q.rawStart < x.rawEnd && q.rawEnd > x.rawStart)) continue;
            out.push(q);
            if (out.length >= 12) break;
        }
        return out;
    }

    const ALBUM_KEYWORD_RE =
        /(^|[^\p{L}])(?:альбом(?:а|у|ом|е|ы|ов|ам|ами|ах)?|пластинк(?:а|и|у|е|ой)?|album(?:'s|s)?)(?=$|[^\p{L}])/iu;

    function hasAlbumKeyword(raw) {
        return ALBUM_KEYWORD_RE.test(String(raw || ""));
    }

    const PLAY_PREFIX_RE = new RegExp(
        "^(?:(?:please|пожалуйста|мне|давай|давайте|хочу(?:\\s+послушать)?|i\\s+want(?:\\s+to\\s+hear)?|i'?d\\s+like(?:\\s+to\\s+hear)?|can\\s+you|could\\s+you)(?:\\s+|$))*" +
            "(?:(?:включи(?:ть)?|поставь(?:ить)?|запусти(?:ть)?|сыграй(?:ть)?|вруби(?:ть)?|play|put\\s+on|start|turn\\s+on|queue|listen\\s+to)(?:\\s+|$))?" +
            "(?:(?:the|a|an|me|us|мне|нам|пожалуйста)(?:\\s+|$))*$",
        "iu"
    );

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

    const ALBUM_EDITION_RE = /[\(\[]|\b(?:remix|remixes|deluxe|expanded|bonus|live|acoustic|instrumental|sped\s*up|slowed|nightcore|version|edition)\b/iu;
    const ALBUM_DESCRIPTIVE_RE =
        /^(?:like|similar\b|such\s+as|for\b|about\b|про\b|для\b|под\b|вроде\b|типа\b|наподобие\b|похож\p{L}*|в\s+стиле|в\s+духе)/iu;
    const ARTIST_ROLE_PREFIX = "(?:(?:by|от)\\s+)?(?:исполнител[ья]|артист[аов]{0,2}|групп[ыа]|artist)";
    const ARTIST_LEAD_RE = new RegExp("^(?:" + ARTIST_ROLE_PREFIX + "|(?:by|от))\\s+(.+)$", "iu");
    const ARTIST_SPLIT_RE = new RegExp("^(.+?)\\s+(?:" + ARTIST_ROLE_PREFIX + "|(?:by|от))\\s+(.+)$", "iu");

    function parseArtistClause(text) {
        const s = cleanPhrase(text);
        if (!s) return "";
        const m = s.match(ARTIST_LEAD_RE);
        return m ? cleanPhrase(m[1].replace(/\s+(?:and|и|plus|then|потом|затем)\s*$/iu, "")) : "";
    }

    function splitTitleArtistPhrase(text) {
        const s = cleanPhrase(text);
        if (!s) return [];
        const out = [{ title: s, artist: "" }];
        const m = s.match(ARTIST_SPLIT_RE);
        if (m) {
            const title = cleanPhrase(m[1]);
            const artist = cleanPhrase(m[2]);
            if (title && artist) out.unshift({ title, artist });
        }
        return out;
    }

    // Direct album playback only for explicit "play album <title> [by <artist>]"
    // requests that resolve to a whole album title with high confidence. Anything
    // uncertain falls through to DJ AI.
    async function resolveExplicitAlbumRequest(raw) {
        const srcText = String(raw || "").trim();
        if (!srcText) return null;
        const m = ALBUM_KEYWORD_RE.exec(srcText);
        if (!m) return null;
        const kwStart = m.index + (m[1] ? m[1].length : 0);
        const kwEnd = m.index + m[0].length;
        const before = srcText.slice(0, kwStart).trim();
        if (before && !PLAY_PREFIX_RE.test(before)) return null;
        const rest = srcText.slice(kwEnd).replace(/^[\s:,\-–—]+/u, "").trim();
        if (!rest || ALBUM_DESCRIPTIVE_RE.test(rest)) return null;

        const interpretations = [];
        const seenInterp = new Set();
        const addInterp = (title, artist) => {
            const t = cleanPhrase(title);
            if (!t || t.length < 2) return;
            const key = (artist ? cleanPhrase(artist).toLowerCase() : "") + "|" + t.toLowerCase();
            if (seenInterp.has(key)) return;
            seenInterp.add(key);
            interpretations.push({ title: t, artist: cleanPhrase(artist || "") });
        };

        const quotes = extractQuotedSpans(rest);
        if (quotes.length) {
            const q = quotes[0];
            addInterp(q.text, "");
            const tail = rest.slice(q.rawEnd).replace(/^[\s,;:\-–—]+/u, "").trim();
            const beforeQ = rest.slice(0, q.rawStart).trim();
            let artist = parseArtistClause(tail);
            if (!artist && beforeQ) {
                const pre = beforeQ.match(/(?:^|\s)((?:(?:by|от)\s+)?(?:исполнител[ья]|артист[аов]{0,2}|групп[ыа]|artist)\s+.+|(?:by|от)\s+.+)$/iu);
                if (pre) artist = parseArtistClause(pre[1]);
            }
            if (artist) addInterp(q.text, artist);
        } else {
            splitTitleArtistPhrase(rest).forEach((it) => addInterp(it.title, it.artist));
        }
        if (!interpretations.length) return null;

        const queries = [];
        const addQuery = (value) => {
            const q = cleanPhrase(value);
            if (q && !queries.some((x) => x.toLowerCase() === q.toLowerCase())) queries.push(q);
        };
        interpretations.forEach((it) => {
            if (it.artist) addQuery(it.artist + " " + it.title);
            addQuery(it.title);
        });
        const lists = await Promise.all(queries.map((q) => searchAlbumCandidates(q, 20)));
        const listByQuery = new Map(queries.map((q, i) => [q.toLowerCase(), lists[i] || []]));

        const bestByUri = new Map();
        interpretations.forEach((interp) => {
            const queryKeys = [];
            if (interp.artist) queryKeys.push(cleanPhrase(interp.artist + " " + interp.title).toLowerCase());
            queryKeys.push(cleanPhrase(interp.title).toLowerCase());
            queryKeys.forEach((qKey) => {
                const list = listByQuery.get(qKey) || [];
                const queryHasEdition = ALBUM_EDITION_RE.test(interp.title);
                list.forEach((album, idx) => {
                    const titleScore = albumTitleScore(interp.title, album.name);
                    const minTitle = interp.artist ? 0.82 : 0.88;
                    if (titleScore < minTitle) return;
                    let artistScore = 0;
                    if (interp.artist) {
                        (album.artists || []).forEach((a) => {
                            artistScore = Math.max(artistScore, nameScore(interp.artist, a.name));
                        });
                        if (artistScore < 0.78) return;
                    }
                    const editionPenalty = ALBUM_EDITION_RE.test(album.name) && !queryHasEdition ? 0.03 : 0;
                    const rank =
                        titleScore +
                        (interp.artist ? 0.12 * artistScore : 0) -
                        editionPenalty +
                        Math.max(0, 20 - idx) * 0.0005;
                    const prev = bestByUri.get(album.uri);
                    if (!prev || rank > prev.rank) bestByUri.set(album.uri, { album, rank });
                });
            });
        });
        if (!bestByUri.size) return null;
        let best = null;
        bestByUri.forEach((entry) => {
            if (!best || entry.rank > best.rank) best = entry;
        });
        return best ? best.album : null;
    }

    const TRACK_DESCRIPTIVE_RE =
        /(?:^|[^\p{L}])(?:саундтрек\p{L}*|soundtracks?|осты?|osts?|из\s+(?:фильм|сериал|игр|мульт|кин)\p{L}*|from\s+(?:the\s+)?(?:movie|film|game|series|show|anime)|похож\p{L}*|наподобие|типа|в\s+стиле|в\s+духе|similar\s+to|in\s+the\s+style\s+of|something|anything|что-нибудь|что-то|чего-нибудь)(?=$|[^\p{L}])/iu;
    const TRACK_DJ_START_RE =
        /(?:\d{1,2}\s*(?:трек\p{L}*|песн\p{L}*|композиц\p{L}*|tracks?|songs?|tunes?))|(?:starting\s+with|start(?:ing)?\s+with|начни\s+с|начиная\s+с|начн[её]м\s+с)/iu;
    const TRACK_CUE_NOUN_RE = /(?:^|[^\p{L}])(?:песн\p{L}*|трек\p{L}*|композиц\p{L}*|songs?|tracks?|tunes?)(?=$|[^\p{L}])/iu;
    const TRACK_PLAY_VERB_RE =
        /(?:^|[^\p{L}])(?:включи(?:ть)?|поставь(?:ить)?|запусти(?:ть)?|сыграй(?:ть)?|вруби(?:ть)?|дай|давай|хочу(?:\s+послушать)?|play|put\s+on|turn\s+on|start|queue|hear|listen\s+to|i\s+want(?:\s+to\s+hear)?)(?=$|[^\p{L}])/iu;

    async function resolveQuotedTrack(title, artist) {
        const t = cleanPhrase(title);
        if (!t || t.length < 2) return null;
        const queries = artist ? [t + " " + artist, t] : [t];
        const seen = new Map();
        for (let qi = 0; qi < queries.length; qi++) {
            const list = await searchTracksApi(queries[qi], 8);
            list.forEach((tr, idx) => {
                if (!tr || !tr.uri || seen.has(tr.uri)) return;
                const titleScore = Math.max(nameScore(t, tr.name), nameScore(t, simplifyTitle(tr.name)));
                if (titleScore < 0.9) return;
                let artistScore = 0;
                if (artist) {
                    (tr.artists || []).forEach((a) => {
                        artistScore = Math.max(artistScore, nameScore(artist, a.name));
                    });
                    if (artistScore < 0.78) return;
                }
                const rank =
                    titleScore + (artist ? 0.12 * artistScore : 0) - qi * 0.01 + Math.max(0, 8 - idx) * 0.0005;
                const prev = seen.get(tr.uri);
                if (!prev || rank > prev.rank) seen.set(tr.uri, { track: tr, rank });
            });
        }
        if (!seen.size) return null;
        let best = null;
        seen.forEach((entry) => {
            if (!best || entry.rank > best.rank) best = entry;
        });
        return best ? best.track : null;
    }

    // Direct track playback only for explicitly quoted titles ("Song" by Artist).
    // The old token-splitting matcher guessed entities from loose words and could
    // hijack ordinary requests; quoting keeps the intent unambiguous.
    async function resolveQuotedTracksRequest(raw) {
        const srcText = String(raw || "").trim();
        if (!srcText || hasAlbumKeyword(srcText)) return null;
        const outside = withoutQuotedText(srcText);
        if (TRACK_DESCRIPTIVE_RE.test(outside) || TRACK_DJ_START_RE.test(outside)) return null;
        if (!TRACK_CUE_NOUN_RE.test(outside) && !TRACK_PLAY_VERB_RE.test(outside)) return null;
        const quotes = extractQuotedSpans(srcText);
        if (!quotes.length || quotes.length > 8) return null;
        const tracks = [];
        for (let i = 0; i < quotes.length; i++) {
            const q = quotes[i];
            const next = quotes[i + 1];
            let tail = srcText.slice(q.rawEnd, next ? next.rawStart : srcText.length);
            tail = tail.replace(/^[\s,;:\-–—]+/u, "").trim();
            let artist = parseArtistClause(tail);
            if (!artist) {
                const dash = tail.match(/^[-–—]\s*(.+?)\s*$/u);
                if (dash) artist = cleanPhrase(dash[1].replace(/\s+(?:and|и|plus|then|потом|затем)\s*$/iu, ""));
            }
            const tr = await resolveQuotedTrack(q.text, artist);
            if (!tr) return null;
            if (!tracks.some((x) => x.uri === tr.uri)) tracks.push(tr);
        }
        return tracks.length ? tracks : null;
    }

    async function resolveDirectRequest(raw) {
        const album = await resolveExplicitAlbumRequest(raw).catch(() => null);
        if (album && album.uri) return { type: "album", album };
        const tracks = await resolveQuotedTracksRequest(raw).catch(() => null);
        if (tracks && tracks.length) return { type: "tracks", tracks };
        return null;
    }

    function albumArtistText(album) {
        return ((album && album.artistNames) || []).filter(Boolean).join(", ");
    }

    function exactAlbumSummary(album) {
        const artist = albumArtistText(album);
        return 'Play the album "' + String((album && album.name) || "") + '"' + (artist ? " by " + artist : "") + ".";
    }

    // DJ may answer similar prompts with the same starter track. Rotating between
    // a few semantically equivalent phrasings keeps repeated requests fresh; the
    // previous group is remembered so two consecutive requests never repeat it.
    const promptVarietyMemory = new Map();

    function pickPromptGroup(key, groups) {
        if (!groups || !groups.length) return "";
        if (groups.length === 1) return groups[0][Math.floor(Math.random() * groups[0].length)];
        const prev = promptVarietyMemory.get(key);
        const gi = typeof prev === "number" ? (prev + 1) % groups.length : Math.floor(Math.random() * groups.length);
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

    function varyRawPrompt(prompt) {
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
                [
                    "play old tracks by " + artist + ".",
                    "play early tracks by " + artist + ".",
                ],
                [
                    "play rare old tracks by " + artist + ".",
                    ...(singleArtist ? ["play old " + artist + " tracks, not the most popular ones."] : []),
                ],
            ];
            return pickPromptGroup("old|" + artist.toLowerCase(), groups) || p;
        }

        const ruOldTracks = p.match(
            /^(?:включи|поставь|вруби|запусти|давай|хочу)\s+(?:(?:какие(?:\s|-)?(?:нибудь|нить)|какие-то|мне|пожалуйста)\s+)?(?:редкие\s+старые|старые|ранние)\s+треки\s+(.+?)[.!?]*$/iu
        );
        if (ruOldTracks) {
            const artist = ruOldTracks[1].trim();
            if (!artist || /(?:^|\s)(?:но|не)(?:\s|$)/u.test(artist)) return p;
            const groups = [
                [
                    "включи старые треки " + artist,
                    "включи ранние треки " + artist,
                ],
                [
                    "включи редкие старые треки " + artist,
                    "включи старые треки " + artist + " но не самые популярные",
                ],
            ];
            return pickPromptGroup("ru-old|" + artist.toLowerCase(), groups) || p;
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

    async function buildPromptAndMeta(raw, tr, opts) {
        if (opts && opts.alreadyEnglish) {
            const p = String(raw || "").trim().slice(0, PROMPT_MAX_LENGTH);
            return { prompt: p, srcLang: "en", translated: null };
        }
        const detectedRaw = String((tr && tr.src) || guessSourceLang(raw) || "auto").toLowerCase();
        const srcLang = displaySourceLang(raw, detectedRaw);
        const trText = tr && tr.text ? String(tr.text).trim() : "";
        if (!trText) {
            // Translation is unavailable: send the original request to DJ as a fallback.
            const p = varyRawPrompt(String(raw || "").trim()).slice(0, PROMPT_MAX_LENGTH);
            return { prompt: p, srcLang, translated: null };
        }
        const prompt = detectedRaw === "en" ? raw : trText || raw;
        const finalPrompt = varyDjPrompt(String(prompt || "").trim()).slice(0, PROMPT_MAX_LENGTH);
        const same = normalizeText(finalPrompt) === normalizeText(raw);
        return { prompt: finalPrompt, srcLang, translated: srcLang !== "en" && !same ? finalPrompt : null };
    }

    function guessSourceLang(text) {
        if (/[а-яё]/i.test(text)) return "ru";
        if (/^[\x00-\x7F\s]+$/.test(text)) return "en";
        return "auto";
    }

    function displaySourceLang(text, detected) {
        const d = String(detected || "auto").toLowerCase();
        // Google sometimes mislabels short Russian phrases with Latin names
        // (for example "sah" for Sakha); show the language the user typed in.
        if (guessSourceLang(text) === "ru" && /^(bg|mk|sr|be|sah|ky|kk|ce|tt|ba|cv|tg|mn)$/.test(d)) return "ru";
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

    function normalizeDjVoice(value) {
        const id = String(value || "").trim();
        if (DJ_VOICE_OPTIONS.some((o) => o.personaId === id)) return id;
        const prefix = id.slice(0, 2).toLowerCase();
        const byLang = DJ_VOICE_OPTIONS.find((o) => o.personaId.slice(0, 2).toLowerCase() === prefix);
        return byLang ? byLang.personaId : DEFAULT_DJ_VOICE;
    }

    function getProductStateApi() {
        const P = getPlatform();
        return (P && P.ProductStateAPI) || null;
    }

    async function readDjVoiceFromSpotify() {
        const ps = getProductStateApi();
        if (!ps) return state.djVoice;
        try {
            const live = await ps.productStateApi.getValues({});
            if (live && live.pairs && live.pairs[PRODUCT_STATE_DJ_LANGUAGE]) {
                return normalizeDjVoice(live.pairs[PRODUCT_STATE_DJ_LANGUAGE]);
            }
        } catch (e) {
            // fall through to other ProductState sources
        }
        try {
            const values = await ps.getValues();
            if (values && values[PRODUCT_STATE_DJ_LANGUAGE]) return normalizeDjVoice(values[PRODUCT_STATE_DJ_LANGUAGE]);
        } catch (e) {
            // fall through to cached values
        }
        try {
            const cached = (typeof ps.getCachedValues === "function" && ps.getCachedValues()) || getPlatform().initialProductState;
            if (cached && cached[PRODUCT_STATE_DJ_LANGUAGE]) return normalizeDjVoice(cached[PRODUCT_STATE_DJ_LANGUAGE]);
        } catch (e) {
            // ignore
        }
        return state.djVoice;
    }

    async function writeDjProductState(languageId, commentary) {
        const ps = getProductStateApi();
        if (!ps || typeof ps.setValues !== "function") throw new Error("no product state");
        if (typeof ps.getCachedValues === "function" && !ps.getCachedValues()) {
            try {
                await ps.getValues();
            } catch (e) {
                // ignore and try writing anyway
            }
        }
        const values = { [PRODUCT_STATE_DJ_LANGUAGE]: String(languageId) };
        if (commentary) values[PRODUCT_STATE_DJ_COMMENTARY] = String(commentary);
        await ps.setValues(values);
    }

    async function syncDjVoiceFromSpotify() {
        const voice = await readDjVoiceFromSpotify().catch(() => state.djVoice);
        if (voice !== state.djVoice) {
            state.djVoice = voice;
            saveSettings();
        }
        updateVoiceUI();
    }

    async function setDjVoice(personaId) {
        const next = normalizeDjVoice(personaId);
        if (!DJ_VOICE_OPTIONS.some((o) => o.personaId === next) || next === state.djVoice) {
            updateVoiceUI();
            return;
        }
        const prev = state.djVoice;
        state.djVoice = next;
        updateVoiceUI();
        try {
            await writeDjProductState(next, "default");
            saveSettings();
        } catch (e) {
            state.djVoice = prev;
            updateVoiceUI();
            try {
                const S = getSpicetify();
                if (S && typeof S.showNotification === "function") S.showNotification(t("errVoice"), true);
            } catch (err) {
                // notification is optional
            }
        }
    }

    function setupDjVoiceSync() {
        const ps = getProductStateApi();
        try {
            if (ps && typeof ps.subValues === "function") {
                ps.subValues((values) => {
                    if (!values || !Object.prototype.hasOwnProperty.call(values, PRODUCT_STATE_DJ_LANGUAGE)) return;
                    const next = normalizeDjVoice(values[PRODUCT_STATE_DJ_LANGUAGE]);
                    if (next === state.djVoice) return;
                    state.djVoice = next;
                    saveSettings();
                    updateVoiceUI();
                });
            }
        } catch (e) {
            // live sync is optional
        }
        syncDjVoiceFromSpotify();
    }

    function djVoiceLang(personaId) {
        const option = DJ_VOICE_OPTIONS.find((o) => o.personaId === personaId);
        return (option && option.lang) || "en";
    }

    function updateVoiceUI() {
        if (!els) return;
        if (Array.isArray(els.voiceButtons)) {
            els.voiceButtons.forEach((btn) => {
                const active = btn.dataset.voice === state.djVoice;
                btn.dataset.active = active ? "true" : "false";
                btn.setAttribute("aria-pressed", active ? "true" : "false");
            });
        }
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

    function pickTrackImage(it) {
        if (!it) return "";
        const meta = it.metadata || {};
        const urls = [];
        const add = (value) => {
            if (typeof value === "string") urls.push(value);
            else if (value && typeof value.url === "string") urls.push(value.url);
        };
        if (Array.isArray(it.images)) it.images.forEach(add);
        if (it.album && Array.isArray(it.album.images)) it.album.images.forEach(add);
        if (it.album && it.album.metadata) add(it.album.metadata.image_url);
        add(meta.image_url);
        add(meta.image_url_small);
        add(meta.image_url_large);
        add(meta.album_image_url);
        add(meta.cover_art_url);
        for (const u of urls) {
            if (/^https?:\/\//i.test(u)) return u.slice(0, 500);
        }
        return "";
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
            return { name, artist, image: pickTrackImage(it), uri };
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

    // Live playback info used by the header equalizer and the per-track
    // visualizer inside "Now playing" cards. A visualizer is animated only for
    // the track that is actually playing right now; paused/buffering playback
    // and older tracks in the chat history stay static/hidden.
    function currentPlaybackInfo() {
        const s = getPlayerState() || {};
        const item = s.item || {};
        const meta = item.metadata || {};
        const uri = typeof item.uri === "string" ? item.uri : "";
        const name = String(item.name || meta.title || "").trim();
        let artist = "";
        if (Array.isArray(item.artists) && item.artists.length) {
            artist = item.artists
                .map((a) => (a && a.name) || "")
                .filter(Boolean)
                .join(", ");
        }
        if (!artist) artist = String(meta.artist_name || "").trim();
        const isTrack = (item.type === "track" || uri.indexOf("spotify:track:") === 0) && !!name && !/^Up next\b/i.test(name);
        const paused = s.isPaused === true || s.paused === true;
        const buffering = s.isBuffering === true;
        return {
            uri: isTrack ? uri : "",
            name: isTrack ? name : "",
            artist: isTrack ? artist : "",
            isTrack,
            paused,
            playing: isTrack && !paused && !buffering,
        };
    }

    function isTrackLive(track, info) {
        const pb = info || currentPlaybackInfo();
        if (!track || !pb || !pb.playing) return false;
        const tUri = typeof track.uri === "string" ? track.uri : "";
        if (tUri && pb.uri) return tUri === pb.uri;
        // History entries saved before URIs were stored: fall back to name/artist.
        if (!track.name || !pb.name) return false;
        if (normalizeText(track.name) !== normalizeText(pb.name)) return false;
        if (track.artist && pb.artist) return normalizeText(track.artist) === normalizeText(pb.artist);
        return true;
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

    // A prompt signal sent while the player is paused is unreliable: after a
    // cold launch (for example Spotify's --autostart --minimized) the player can
    // sit paused + buffering and silently drop the signal. Resume and wait for
    // active playback before sending so DJ always receives the prompt.
    async function ensurePlaybackActiveForPrompt() {
        const isActive = () => {
            const s = getPlayerState();
            return !!s && s.isPaused !== true && s.isBuffering !== true;
        };
        if (isActive()) return true;
        const S = getSpicetify();
        const tryResume = () => {
            try {
                if (S && S.Player && typeof S.Player.play === "function") {
                    S.Player.play();
                    return true;
                }
            } catch (e) {
                // fall through to PlayerAPI
            }
            try {
                const P = getPlatform();
                if (P && P.PlayerAPI && typeof P.PlayerAPI.resume === "function") {
                    P.PlayerAPI.resume();
                    return true;
                }
            } catch (e) {
                // ignore
            }
            return false;
        };
        const s0 = getPlayerState() || {};
        if (s0.isPaused === true) tryResume();
        const started = Date.now();
        let retried = false;
        while (Date.now() - started < 5000) {
            if (isActive()) return true;
            const s = getPlayerState() || {};
            if (!retried && s.isPaused === true && Date.now() - started >= 1500) {
                retried = true;
                tryResume();
            }
            await sleep(200);
        }
        return isActive();
    }

    async function sendPromptSignal(prompt) {
        const P = getPlatform();
        if (!P || !P.PlayerAPI || typeof P.PlayerAPI.sendSignal !== "function") throw makeUserError("errSignal");
        await ensurePlaybackActiveForPrompt();
        try {
            await P.PlayerAPI.sendSignal(PROMPT_SIGNAL_ID, buildPromptSignalPayload(prompt));
        } catch (e) {
            throw makeUserError("errSignal");
        }
    }

    function interactiveRequestIds(state) {
        const ids = new Set();
        if (!state) return ids;
        [state.item, ...(state.nextItems || [])].forEach((item) => {
            const id = item && item.metadata && item.metadata.idj_request_id;
            if (id) ids.add(id);
        });
        return ids;
    }

    // Snapshot taken right before sending a prompt so the response can be told
    // apart from the track/segment that is already playing.
    function promptBaseline() {
        const s = getPlayerState() || {};
        const meta = (s.item && s.item.metadata) || {};
        const ctxMeta = (s.context && s.context.metadata) || {};
        return {
            ids: interactiveRequestIds(s),
            itemUri: (s.item && typeof s.item.uri === "string" && s.item.uri) || "",
            segment: meta.segment || ctxMeta.segment || "",
        };
    }

    // The phone starts DJ with the prompt attached as a raw signal; this keeps
    // the request intact even when DJ wasn't on air yet.
    async function startDjWithPromptSignal(prompt) {
        const P = getPlatform();
        const nativePlay = P && P.PlayerAPI && P.PlayerAPI._playlistPlayServiceClient;
        if (!nativePlay || typeof nativePlay.play !== "function") return false;
        try {
            const reply = await nativePlay.play({
                context: { uri: DJ_PLAYLIST_URI, url: "context://" + DJ_PLAYLIST_URI, isLoading: true },
                rawSignal: {
                    identifier: PROMPT_SIGNAL_ID,
                    clientPayload: textEncoder.encode(buildPromptSignalPayload(prompt)),
                },
                playOrigin: { featureIdentifier: "endless", referrerIdentifier: "extension" },
            });
            const code = reply && reply.status && reply.status.statusCode;
            if (typeof code === "number" && code !== 200) return false;
            return true;
        } catch (e) {
            return false;
        }
    }

    async function waitForPromptResult(before, timeoutMs) {
        const started = Date.now();
        const beforeIds = before && before.ids instanceof Set ? before.ids : new Set();
        const beforeItemUri = (before && before.itemUri) || "";
        const beforeSegment = (before && before.segment) || "";
        let interimNarration = "";
        while (Date.now() - started < timeoutMs) {
            await sleep(250);
            const s = getPlayerState() || {};
            if (!s.item) continue;
            const item = s.item || {};
            const meta = item.metadata || {};
            const ctxMeta = (s.context && s.context.metadata) || {};
            const itemRequestId = meta.idj_request_id || "";
            const uri = typeof item.uri === "string" ? item.uri : "";
            const title = String(item.name || meta.title || "");
            const isTrack = (item.type === "track" || uri.indexOf("spotify:track:") === 0) && !!title && !/^Up next\b/i.test(title);
            if (isTrack) {
                const freshId = !!itemRequestId && !beforeIds.has(itemRequestId);
                // Some DJ answers start a regular XX-Segment-* (or another
                // segment id) without any idj_request_id. A new segment on a
                // real track still means the prompt was applied; waiting only
                // for idj_request_id caused false "DJ didn't respond" timeouts
                // even though the music had already changed.
                const seg = meta.segment || ctxMeta.segment || "";
                const freshSegment = !!seg && seg !== beforeSegment && (uri !== beforeItemUri || !beforeItemUri);
                if (freshId || freshSegment) {
                    const narration = narrationFromItem(item) || interimNarration || narrationFromContext(s.context);
                    return { applied: true, narration, track: extractTrackInfo(s) };
                }
            }
            const narr = narrationFromItem(item) || narrationFromContext(s.context);
            if (narr) interimNarration = narr;
        }
        return { applied: false, narration: "", track: null };
    }

    // -------------------------------------------------------------------------
    // Automatic next pick (clicking the DJ icon again while the chat is open)
    // -------------------------------------------------------------------------
    // Mirrors the desktop client's own jump logic for its DJ button:
    //   1) if the player advertises the "jump" signal, send it;
    //   2) otherwise skipTo() the next jump track/narration item (jump_track or
    //      narration.intro.ssml / narration.jump.ssml metadata);
    //   3) if neither exists, ask DJ AI for a different mix with an English
    //      prompt, using the same prompt signal / legacy endpoint as typed requests.
    // If DJ is not on air yet, the DJ playlist is started and its first pick is
    // reported back as the result.

    let autoNextPromptIdx = 0;

    function nextJumpTarget(s) {
        const next = (s && Array.isArray(s.nextItems) && s.nextItems) || [];
        return (
            next.find((it) => it && it.metadata && it.metadata.jump_track) ||
            next.find(
                (it) =>
                    it &&
                    it.metadata &&
                    (it.metadata["narration.intro.ssml"] || it.metadata["narration.jump.ssml"])
            ) ||
            null
        );
    }

    function autoPickBaseline() {
        const s = getPlayerState() || {};
        const meta = (s.item && s.item.metadata) || {};
        const ctxMeta = (s.context && s.context.metadata) || {};
        return {
            ids: interactiveRequestIds(s),
            itemUri: (s.item && typeof s.item.uri === "string" && s.item.uri) || "",
            segment: meta.segment || ctxMeta.segment || "",
        };
    }

    async function waitForNextPick(before, opts) {
        const o = opts || {};
        const timeoutMs = o.timeoutMs || NEXT_PICK_TIMEOUT_MS;
        const started = Date.now();
        const beforeIds = before && before.ids instanceof Set ? before.ids : new Set();
        const beforeItemUri = (before && before.itemUri) || "";
        const beforeSegment = (before && before.segment) || "";
        let interimNarration = "";
        while (Date.now() - started < timeoutMs) {
            await sleep(250);
            const s = getPlayerState() || {};
            const item = s.item || {};
            const meta = item.metadata || {};
            const ctxMeta = (s.context && s.context.metadata) || {};
            if (o.requireDj && !isDjContext(s.context)) continue;
            const uri = typeof item.uri === "string" ? item.uri : "";
            const title = String(item.name || meta.title || "");
            const isTrack =
                (item.type === "track" || uri.indexOf("spotify:track:") === 0) &&
                !!title &&
                !/^Up next\b/i.test(title);
            const narr = narrationFromItem(item) || narrationFromContext(s.context);
            if (narr) interimNarration = narr;
            if (!isTrack || !uri) continue;
            const reqId = meta.idj_request_id || "";
            const seg = meta.segment || ctxMeta.segment || "";
            const freshId = !!reqId && !beforeIds.has(reqId);
            const freshSegment = !!seg && seg !== beforeSegment && uri !== beforeItemUri;
            const changedItem = uri !== beforeItemUri;
            // A jump may switch to a jump_track inside the same segment, so a new
            // track URI counts too. Starting DJ requires the DJ context (checked
            // above) plus a fresh request id/segment or a different track: just
            // switching the context while the old regular track is still shown is
            // a transient loading state, not the first DJ pick yet.
            const applied = o.requireDj
                ? changedItem || freshId || freshSegment
                : freshId || freshSegment || (!!o.allowItemChange && changedItem);
            if (applied) {
                return {
                    applied: true,
                    narration: narrationFromItem(item) || interimNarration || narrationFromContext(s.context),
                    track: extractTrackInfo(s),
                };
            }
        }
        return { applied: false, narration: "", track: null };
    }

    async function requestNextPick() {
        const P = getPlatform();
        const s0 = getPlayerState() || {};
        if (!isDjContext(s0.context)) {
            // DJ isn't on air: start the session; its first automatic pick is the answer.
            if (!P || !P.PlayerAPI || typeof P.PlayerAPI.play !== "function") throw makeUserError("errStartDj");
            const before = autoPickBaseline();
            try {
                await P.PlayerAPI.play({ uri: DJ_PLAYLIST_URI }, {}, {});
            } catch (e) {
                throw makeUserError("errStartDj");
            }
            const applied = await waitForNextPick(before, { requireDj: true });
            if (!applied.applied) throw makeUserError("errStartDj");
            applied.started = true;
            return applied;
        }

        // Paused/buffering: resume first so the new pick actually plays.
        if (s0.isPaused === true || s0.isBuffering === true) {
            await ensurePlaybackActiveForPrompt();
        }

        const canSignal = !!(P && P.PlayerAPI && typeof P.PlayerAPI.sendSignal === "function");
        const canSkip = !!(P && P.PlayerAPI && typeof P.PlayerAPI.skipTo === "function");
        const stateNow = getPlayerState() || {};
        const jumpSignalReady = canSignal && playerSignals(stateNow).indexOf(JUMP_SIGNAL_ID) !== -1;
        // Same guard as the client's native jump callback: don't skipTo an
        // upcoming narration item while a narration segment is already playing.
        const currentIsNarration = !!(
            stateNow.item &&
            stateNow.item.metadata &&
            stateNow.item.metadata.is_narration === "true"
        );
        const jumpTarget = currentIsNarration ? null : nextJumpTarget(stateNow);

        // 1) Same path as the client's native DJ "jump" button.
        if (jumpSignalReady) {
            const before = autoPickBaseline();
            let sent = false;
            try {
                await P.PlayerAPI.sendSignal(JUMP_SIGNAL_ID);
                sent = true;
            } catch (e) {
                sent = false;
            }
            if (sent) {
                const applied = await waitForNextPick(before, { allowItemChange: true });
                if (applied.applied) return applied;
                throw makeUserError("errNextTimeout");
            }
        } else if (jumpTarget && canSkip) {
            const before = autoPickBaseline();
            let skipped = false;
            try {
                await P.PlayerAPI.skipTo(jumpTarget);
                skipped = true;
            } catch (e) {
                skipped = false;
            }
            if (skipped) {
                const applied = await waitForNextPick(before, { allowItemChange: true });
                if (applied.applied) return applied;
                throw makeUserError("errNextTimeout");
            }
        }

        // 2) No native jump available (or it was rejected): ask DJ AI for a different mix.
        const prompt = AUTO_NEXT_PROMPTS[autoNextPromptIdx++ % AUTO_NEXT_PROMPTS.length];
        const stateAfter = getPlayerState() || {};
        if (!isDjContext(stateAfter.context)) throw makeUserError("errNextNone");
        if (canSendPromptSignal()) {
            const before = promptBaseline();
            await sendPromptSignal(prompt);
            const applied = await waitForPromptResult(before, APPLY_TIMEOUT_MS);
            if (applied.applied) return applied;
            throw makeUserError("errNextTimeout");
        }
        const baseline = snapshotPlayback();
        const result = await sendDjRequest(prompt);
        if (!result.ok) {
            throw makeUserError(statusToErrorKey(result.status), { status: result.status, retryAfter: result.retryAfter });
        }
        const applied = await waitForDjApply(baseline, APPLY_TIMEOUT_MS);
        if (applied.applied) return applied;
        throw makeUserError("errNextTimeout");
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

    // -------------------------------------------------------------------------
    // State
    // -------------------------------------------------------------------------

    function loadSettings() {
        const raw = readLS(LS.settings, null);
        const lang = raw && raw.lang === "en" ? "en" : "ru";
        const djVoice =
            raw && typeof raw.djVoice === "string" && DJ_VOICE_OPTIONS.some((o) => o.personaId === raw.djVoice)
                ? raw.djVoice
                : DEFAULT_DJ_VOICE;
        const suggestCollapsed = !!(raw && raw.suggestCollapsed === true);
        const settings = { lang, djVoice, suggestCollapsed };
        // Drop legacy fields from older builds (for example a stored TTS API key).
        if (raw && typeof raw === "object") {
            const hasLegacy =
                Object.keys(raw).some((k) => k !== "lang" && k !== "djVoice" && k !== "suggestCollapsed") ||
                raw.djVoice !== djVoice ||
                raw.suggestCollapsed !== suggestCollapsed;
            if (hasLegacy) writeLS(LS.settings, settings);
        }
        return settings;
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
                if (typeof copy.lang !== "string" || !/^[a-z]{2}$/.test(copy.lang)) delete copy.lang;
                if (copy.auto) copy.auto = true;
                else delete copy.auto;
                if (copy.track && typeof copy.track === "object") {
                    const tr = copy.track;
                    const img = typeof tr.image === "string" && /^https?:\/\//i.test(tr.image) ? tr.image.slice(0, 500) : "";
                    const uri = typeof tr.uri === "string" && tr.uri.indexOf("spotify:track:") === 0 ? tr.uri.slice(0, 200) : "";
                    copy.track = { name: String(tr.name || ""), artist: tr.artist ? String(tr.artist) : "", image: img, uri };
                    if (!copy.track.name) delete copy.track;
                } else {
                    delete copy.track;
                }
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

    const initialSettings = loadSettings();
    const state = {
        lang: initialSettings.lang,
        djVoice: initialSettings.djVoice,
        suggestCollapsed: initialSettings.suggestCollapsed,
        open: false,
        busy: false,
        menuOpen: false,
        voice: "idle", // idle | requesting | recording | transcribing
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
        writeLS(LS.settings, {
            lang: state.lang,
            djVoice: state.djVoice,
            suggestCollapsed: !!state.suggestCollapsed,
        });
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
    --dj-text: #f4f7fb;
    --dj-muted: rgba(226, 236, 248, 0.62);
    --dj-faint: rgba(226, 236, 248, 0.4);
    --dj-green: #1ed760;
    --dj-mint: #19e68c;
    --dj-cyan: #1ed7bc;
    --dj-blue: #3b82f6;
    --dj-violet: #8b5cf6;
    --dj-danger: #ff6b7a;
    position: absolute;
    right: 24px;
    bottom: var(--djai-bottom, 104px);
    width: 428px;
    max-width: calc(100vw - 24px);
    height: min(640px, calc(100vh - var(--djai-bottom, 104px) - 24px));
    min-height: 400px;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    pointer-events: auto;
    border-radius: 26px;
    border: 1px solid rgba(255, 255, 255, 0.11);
    background:
        radial-gradient(120% 60% at 0% 0%, rgba(25, 230, 140, 0.13), transparent 55%),
        radial-gradient(90% 55% at 100% 0%, rgba(59, 130, 246, 0.18), transparent 60%),
        radial-gradient(80% 45% at 10% 100%, rgba(139, 92, 246, 0.12), transparent 65%),
        linear-gradient(180deg, #0e141f 0%, #0a0f17 48%, #090c12 100%);
    box-shadow:
        0 30px 90px rgba(0, 0, 0, 0.72),
        0 0 0 1px rgba(0, 0, 0, 0.4),
        0 0 60px rgba(25, 230, 140, 0.09),
        inset 0 1px 0 rgba(255, 255, 255, 0.07);
    color: var(--dj-text);
    font-family: "SpotifyMixUI", "CircularSp", "CircularSp-Arab", "CircularSp-Arm", "CircularSp-Geo", "CircularSp-Hebr", "CircularSp-Deva", "Segoe UI", Roboto, Arial, sans-serif;
    font-size: 14px;
    line-height: 1.4;
    text-align: left;
    direction: ltr;
    animation: djaiIn 0.22s cubic-bezier(0.2, 0.8, 0.2, 1) both;
    isolation: isolate;
}
.djai-panel::before {
    content: "";
    position: absolute;
    top: 0;
    left: 10%;
    right: 10%;
    height: 1px;
    z-index: 3;
    pointer-events: none;
    background: linear-gradient(90deg, transparent, rgba(25, 230, 140, 0.55), rgba(59, 130, 246, 0.45), transparent);
    opacity: 0.85;
}
.djai-panel > * { position: relative; z-index: 1; }
.djai-panel button, .djai-panel textarea { font-family: inherit; }
.djai-panel button { -webkit-tap-highlight-color: transparent; }
.djai-panel button:focus-visible {
    outline: 2px solid var(--dj-mint);
    outline-offset: 2px;
}
.djai-panel textarea,
.djai-panel .djai-input:focus,
.djai-panel .djai-input:focus-visible {
    outline: none;
    box-shadow: none;
}
.djai-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 14px 14px 12px 16px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.065);
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.035), transparent);
}
.djai-id { display: flex; align-items: center; gap: 11px; min-width: 0; flex: 1 1 auto; }
.djai-avatar {
    position: relative;
    width: 44px;
    height: 44px;
    flex: 0 0 44px;
    border-radius: 50%;
    padding: 2px;
    background: conic-gradient(from 140deg, #1ed760, #1ed7bc, #3b82f6, #8b5cf6, #1ed760);
    box-shadow: 0 6px 20px rgba(10, 89, 184, 0.45), 0 0 22px rgba(25, 230, 140, 0.18);
}
.djai-avatar::before {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: 50%;
    background: conic-gradient(from 140deg, #1ed760, #1ed7bc, #3b82f6, #8b5cf6, #1ed760);
    filter: blur(7px);
    opacity: 0.5;
    z-index: 0;
}
.djai-avatar-inner {
    position: relative;
    width: 100%;
    height: 100%;
    border-radius: 50%;
    overflow: hidden;
    display: grid;
    place-items: center;
    background: linear-gradient(135deg, #12bfa5 0%, #0a59b8 100%);
    border: 2px solid #0b1018;
    z-index: 1;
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
.djai-avatar svg { position: relative; z-index: 1; width: 28px; height: 28px; }
.djai-idtext { min-width: 0; flex: 1 1 auto; }
.djai-title-row { display: flex; align-items: center; gap: 7px; }
.djai-title {
    margin: 0;
    font-size: 16px;
    font-weight: 800;
    letter-spacing: -0.01em;
    line-height: 1.15;
    color: #ffffff;
}
.djai-tag {
    padding: 2px 6px;
    border-radius: 999px;
    background: rgba(25, 230, 140, 0.12);
    border: 1px solid rgba(25, 230, 140, 0.26);
    color: #8ff3d0;
    font-size: 9px;
    font-weight: 800;
    letter-spacing: 0.07em;
    line-height: 1.25;
}
.djai-status {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-top: 3px;
    font-size: 11.5px;
    color: var(--dj-muted);
    min-width: 0;
}
.djai-status-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.djai-eq { display: inline-flex; align-items: flex-end; gap: 2px; height: 11px; flex: 0 0 auto; }
.djai-eq i {
    display: block;
    width: 2.5px;
    height: 4px;
    border-radius: 2px;
    background: rgba(255, 255, 255, 0.32);
}
.djai-status[data-active="true"][data-playing="true"] .djai-eq i {
    background: linear-gradient(180deg, #1ed760, #1ed7bc);
    animation: djaiEq 0.95s ease-in-out infinite;
}
.djai-status[data-active="true"][data-playing="true"] .djai-eq i:nth-child(1) { animation-delay: -0.2s; }
.djai-status[data-active="true"][data-playing="true"] .djai-eq i:nth-child(2) { animation-delay: -0.55s; }
.djai-status[data-active="true"][data-playing="true"] .djai-eq i:nth-child(3) { animation-delay: -0.1s; }
.djai-status[data-active="true"][data-playing="true"] .djai-eq i:nth-child(4) { animation-delay: -0.4s; }
.djai-actions { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; }
.djai-iconbtn {
    width: 32px;
    height: 32px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: rgba(255, 255, 255, 0.62);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease, transform 0.1s ease;
}
.djai-iconbtn:hover { background: rgba(255, 255, 255, 0.09); color: #ffffff; }
.djai-iconbtn:active { transform: scale(0.94); }
.djai-pillbtn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 32px;
    padding: 0 11px 0 9px;
    border-radius: 999px;
    border: 1px solid rgba(25, 230, 140, 0.28);
    background: linear-gradient(135deg, rgba(25, 230, 140, 0.18), rgba(30, 215, 188, 0.09));
    color: #a8f5cf;
    font-size: 11.5px;
    font-weight: 700;
    letter-spacing: 0.01em;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.1s ease, opacity 0.15s ease;
}
.djai-pillbtn:hover:not([disabled]) {
    border-color: rgba(25, 230, 140, 0.5);
    background: linear-gradient(135deg, rgba(25, 230, 140, 0.28), rgba(30, 215, 188, 0.16));
    color: #ffffff;
}
.djai-pillbtn:active:not([disabled]) { transform: scale(0.97); }
.djai-pillbtn:disabled { opacity: 0.55; cursor: default; }
.djai-pillbtn-ico { display: inline-flex; align-items: center; justify-content: center; width: 15px; height: 15px; flex: 0 0 15px; }
.djai-pillbtn-ico svg { display: block; }
.djai-startbtn {
    background: linear-gradient(135deg, #1ed760, #1ed7bc);
    border-color: transparent;
    color: #032218;
    box-shadow: 0 5px 16px rgba(25, 230, 140, 0.25);
    padding: 0 12px 0 9px;
}
.djai-startbtn:hover:not([disabled]) { background: linear-gradient(135deg, #2cf09b, #2ee3c9); color: #032218; }
.djai-startbtn:disabled { box-shadow: none; }
.djai-startbtn[data-busy="true"] svg, .djai-nextbtn[data-busy="true"] svg { animation: djaiSpin 0.8s linear infinite; }
.djai-menu {
    position: absolute;
    top: 66px;
    right: 12px;
    width: min(316px, calc(100% - 24px));
    max-height: calc(100% - 78px);
    overflow-y: auto;
    z-index: 20;
    padding: 14px;
    border-radius: 18px;
    border: 1px solid rgba(255, 255, 255, 0.11);
    background: linear-gradient(180deg, #151c29 0%, #101621 100%);
    box-shadow: 0 22px 60px rgba(0, 0, 0, 0.68), inset 0 1px 0 rgba(255, 255, 255, 0.06);
    animation: djaiMenuIn 0.16s ease-out both;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.18) transparent;
}
.djai-menu-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
.djai-menu-title {
    margin: 0;
    font-size: 14px;
    font-weight: 800;
    letter-spacing: -0.01em;
    color: #ffffff;
}
.djai-menu-close { width: 26px; height: 26px; flex: 0 0 26px; color: rgba(255, 255, 255, 0.55); }
.djai-menu-label {
    margin: 0 0 6px;
    font-size: 10.5px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: rgba(226, 236, 248, 0.48);
}
.djai-seg {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
    padding: 3px;
    margin-bottom: 13px;
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.055);
    border: 1px solid rgba(255, 255, 255, 0.07);
}
.djai-seg button {
    padding: 8px 8px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    color: rgba(232, 241, 250, 0.68);
    font-size: 12.5px;
    font-weight: 700;
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease;
}
.djai-seg button:hover { color: #ffffff; background: rgba(255, 255, 255, 0.05); }
.djai-seg button[data-active="true"] {
    background: linear-gradient(135deg, #1ed760, #1ed7bc);
    color: #032218;
    box-shadow: 0 4px 12px rgba(25, 230, 140, 0.2);
}
.djai-seg-voices { grid-template-columns: repeat(3, 1fr); margin-bottom: 8px; }
.djai-seg-voices button { padding: 7px 4px; font-size: 11px; }
.djai-menu-hint { margin: 0 0 12px; font-size: 10.5px; line-height: 1.45; color: rgba(226, 236, 248, 0.46); }
.djai-menu-btn {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 9px 11px;
    margin-bottom: 12px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.035);
    color: #e8eff6;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    text-align: left;
    transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.djai-menu-btn:hover { background: rgba(255, 107, 122, 0.1); border-color: rgba(255, 107, 122, 0.28); color: #ffd9dd; }
.djai-menu-note { margin: 0; font-size: 10.5px; line-height: 1.5; color: rgba(226, 236, 248, 0.42); }
.djai-messages {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px 14px 8px 14px;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.16) transparent;
}
.djai-messages::-webkit-scrollbar { width: 6px; }
.djai-messages::-webkit-scrollbar-track { background: transparent; }
.djai-messages::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.15); border-radius: 999px; }
.djai-hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    margin: auto 0;
    padding: 10px 10px 6px 10px;
    animation: djaiMsgIn 0.3s ease-out both;
}
.djai-hero-orb {
    position: relative;
    width: 76px;
    height: 76px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    margin-bottom: 14px;
    background: radial-gradient(circle at 35% 30%, rgba(30, 215, 150, 0.4), rgba(10, 89, 184, 0.25) 55%, rgba(10, 14, 21, 0) 75%);
}
.djai-hero-orb::before {
    content: "";
    position: absolute;
    inset: 6px;
    border-radius: 50%;
    border: 1px solid rgba(25, 230, 140, 0.28);
    box-shadow: 0 0 30px rgba(25, 230, 140, 0.16), inset 0 0 22px rgba(25, 230, 140, 0.08);
}
.djai-hero-orb::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: 50%;
    border: 1px dashed rgba(255, 255, 255, 0.12);
    animation: djaiOrbit 18s linear infinite;
}
.djai-hero-orb-core {
    position: relative;
    width: 48px;
    height: 48px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: linear-gradient(135deg, #1ed760 0%, #1ed7bc 45%, #0a59b8 100%);
    box-shadow: 0 8px 26px rgba(10, 89, 184, 0.5), 0 0 0 4px rgba(25, 230, 140, 0.12);
    overflow: hidden;
}
.djai-hero-orb-core img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.djai-hero-orb-core.is-fallback img { display: none; }
.djai-hero-orb-core svg { width: 30px; height: 30px; }
.djai-hero-title { margin: 0 0 6px 0; font-size: 18px; font-weight: 800; letter-spacing: -0.02em; color: #ffffff; }
.djai-hero-sub { margin: 0 0 13px 0; max-width: 320px; font-size: 12.5px; line-height: 1.5; color: var(--dj-muted); }
.djai-hero-tips { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; }
.djai-hero-tip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 9px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.045);
    border: 1px solid rgba(255, 255, 255, 0.075);
    font-size: 10.5px;
    font-weight: 600;
    color: rgba(226, 236, 248, 0.66);
    white-space: nowrap;
}
.djai-hero-tip svg { width: 12px; height: 12px; flex: 0 0 12px; color: #1ed7bc; }
.djai-row { display: flex; align-items: flex-end; gap: 8px; width: 100%; animation: djaiMsgIn 0.22s ease-out both; }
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
    box-shadow: 0 2px 10px rgba(10, 89, 184, 0.4);
}
.djai-bubble {
    max-width: 84%;
    padding: 10px 13px;
    border-radius: 18px;
    font-size: 13.5px;
    line-height: 1.5;
    overflow-wrap: anywhere;
    word-break: break-word;
    white-space: pre-wrap;
}
.djai-bubble-dj {
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.078), rgba(255, 255, 255, 0.048));
    border: 1px solid rgba(255, 255, 255, 0.085);
    border-bottom-left-radius: 6px;
    color: #eef4fa;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.2);
}
.djai-bubble-user {
    background: linear-gradient(135deg, #2ce68f 0%, #1ed7bc 100%);
    border-bottom-right-radius: 6px;
    color: #032017;
    font-weight: 600;
    box-shadow: 0 8px 24px rgba(25, 230, 140, 0.2);
}
.djai-bubble-pending {
    background: linear-gradient(100deg, rgba(25, 230, 140, 0.09), rgba(59, 130, 246, 0.11), rgba(25, 230, 140, 0.09));
    background-size: 200% 100%;
    border-color: rgba(25, 230, 140, 0.2);
    animation: djaiShimmer 2.6s linear infinite, djaiMsgIn 0.22s ease-out both;
}
.djai-bubble-error {
    background: rgba(255, 107, 122, 0.09);
    border-color: rgba(255, 107, 122, 0.26);
    color: #ffd9dd;
}
.djai-error { display: flex; align-items: flex-start; gap: 7px; }
.djai-err-ico { flex: 0 0 auto; margin-top: 1px; color: #ff9ba5; display: inline-flex; }
.djai-trans {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid rgba(3, 32, 23, 0.16);
    font-weight: 500;
}
.djai-trans-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 10px;
    line-height: 1.2;
    color: rgba(3, 32, 23, 0.65);
}
.djai-trans-badge {
    padding: 2px 6px;
    border-radius: 999px;
    background: rgba(3, 32, 23, 0.13);
    font-size: 9px;
    font-weight: 800;
    letter-spacing: 0.04em;
    color: #032017;
}
.djai-trans-text {
    margin-top: 4px;
    font-size: 12.5px;
    line-height: 1.42;
    font-weight: 600;
    color: #042018;
    white-space: pre-wrap;
}
.djai-auto-tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-bottom: 7px;
    padding: 3px 8px 3px 6px;
    border-radius: 999px;
    background: rgba(25, 230, 140, 0.11);
    border: 1px solid rgba(25, 230, 140, 0.22);
    color: #8ff3d0;
    font-size: 9.5px;
    font-weight: 800;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    line-height: 1.25;
    white-space: normal;
}
.djai-auto-tag svg { width: 11px; height: 11px; flex: 0 0 11px; }
.djai-time {
    display: block;
    margin-top: 6px;
    font-size: 10px;
    font-weight: 600;
    line-height: 1;
    letter-spacing: 0.02em;
    color: rgba(226, 236, 248, 0.36);
    text-align: right;
    white-space: normal;
}
.djai-bubble-user .djai-time { color: rgba(3, 32, 23, 0.55); }
.djai-pending { display: flex; align-items: center; gap: 9px; color: #d6e2ee; }
.djai-dots { display: inline-flex; align-items: center; gap: 3px; flex: 0 0 auto; }
.djai-dots i {
    display: block;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #1ed760;
    animation: djaiDot 1.1s ease-in-out infinite;
}
.djai-dots i:nth-child(1) { animation-delay: 0s; }
.djai-dots i:nth-child(2) { animation-delay: 0.14s; }
.djai-dots i:nth-child(3) { animation-delay: 0.28s; }
.djai-dots i:nth-child(4) { animation-delay: 0.42s; }
.djai-track {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 10px;
    padding: 8px 10px 8px 8px;
    border-radius: 13px;
    background: linear-gradient(135deg, rgba(25, 230, 140, 0.1), rgba(59, 130, 246, 0.08));
    border: 1px solid rgba(25, 230, 140, 0.16);
    white-space: normal;
    text-align: left;
}
.djai-track-art {
    position: relative;
    width: 40px;
    height: 40px;
    flex: 0 0 40px;
    border-radius: 10px;
    overflow: hidden;
    display: grid;
    place-items: center;
    background: linear-gradient(135deg, rgba(30, 215, 150, 0.35), rgba(10, 89, 184, 0.45));
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
}
.djai-track-art img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    z-index: 2;
}
.djai-track-art.is-fallback img { display: none; }
.djai-track-art-fallback { position: relative; z-index: 1; display: inline-flex; color: #eafff5; }
.djai-track-art-fallback svg { width: 18px; height: 18px; }
.djai-track-meta { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 1px; }
.djai-track-label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 9px;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: rgba(143, 243, 208, 0.85);
    line-height: 1.2;
}
.djai-track-label svg { width: 10px; height: 10px; flex: 0 0 10px; }
.djai-track-name {
    font-size: 12.5px;
    font-weight: 700;
    color: #f4fffa;
    line-height: 1.3;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.djai-track-artist {
    font-size: 11px;
    color: rgba(226, 236, 248, 0.58);
    line-height: 1.3;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.djai-track-eq { display: none; align-items: flex-end; gap: 2px; height: 14px; flex: 0 0 auto; margin-left: 2px; }
.djai-track.is-live .djai-track-eq { display: inline-flex; }
.djai-track-eq i {
    display: block;
    width: 2.5px;
    height: 5px;
    border-radius: 2px;
    background: rgba(255, 255, 255, 0.24);
}
.djai-track.is-live .djai-track-eq i {
    background: linear-gradient(180deg, #1ed760, #1ed7bc);
    animation: djaiEq 0.9s ease-in-out infinite;
}
.djai-track.is-live .djai-track-eq i:nth-child(2) { animation-delay: -0.3s; }
.djai-track.is-live .djai-track-eq i:nth-child(3) { animation-delay: -0.55s; }
.djai-bubble-direct { max-width: 88%; }
.djai-direct-intro { margin-bottom: 7px; color: #f0f5fa; font-weight: 600; }
.djai-album-label {
    display: inline-block;
    margin-right: 6px;
    padding: 2px 6px;
    border-radius: 999px;
    background: rgba(25, 230, 140, 0.13);
    border: 1px solid rgba(25, 230, 140, 0.28);
    color: #8ff3d0;
    font-size: 9px;
    font-weight: 800;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    vertical-align: 1px;
}
.djai-tracklist { display: flex; flex-direction: column; gap: 5px; }
.djai-trackitem {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 6px 9px 6px 7px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.045);
    border: 1px solid rgba(255, 255, 255, 0.06);
    font-size: 11.5px;
    line-height: 1.35;
    white-space: normal;
}
.djai-tracknum {
    flex: 0 0 18px;
    text-align: right;
    color: rgba(25, 230, 140, 0.88);
    font-size: 10.5px;
    font-weight: 800;
    padding-top: 1px;
}
.djai-trackbody { min-width: 0; overflow-wrap: anywhere; }
.djai-tracktitle { color: #f4fffa; font-weight: 700; }
.djai-trackartist { color: rgba(232, 241, 250, 0.58); }
.djai-suggest { padding: 6px 12px 0 12px; flex: 0 0 auto; }
.djai-suggest-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 0 2px 5px 4px;
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.09em;
    text-transform: uppercase;
    color: rgba(226, 236, 248, 0.46);
}
.djai-suggest-title { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.djai-suggest-ico { display: inline-flex; color: #1ed7bc; }
.djai-suggest-ico svg { width: 12px; height: 12px; }
.djai-suggest-actions { display: inline-flex; align-items: center; gap: 2px; }
.djai-mini {
    width: 26px;
    height: 26px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: rgba(255, 255, 255, 0.5);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease, transform 0.15s ease;
}
.djai-mini:hover { background: rgba(255, 255, 255, 0.09); color: #ffffff; }
.djai-mini[disabled] { opacity: 0.4; cursor: default; }
.djai-suggest-toggle svg { transition: transform 0.18s ease; }
.djai-suggest[data-collapsed="true"] .djai-suggest-toggle svg { transform: rotate(-90deg); }
.djai-suggest[data-collapsed="true"] .djai-chips { display: none; }
.djai-chips {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 1px 2px 4px 2px;
    overflow: visible;
}
.djai-chips[data-busy="true"] { opacity: 0.5; pointer-events: none; }
.djai-chip {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    max-width: 100%;
    padding: 8px 10px 8px 11px;
    border-radius: 13px;
    border: 1px solid rgba(255, 255, 255, 0.095);
    background: rgba(255, 255, 255, 0.05);
    color: #e9f2f9;
    font-size: 12px;
    font-weight: 600;
    line-height: 1.35;
    text-align: left;
    white-space: normal;
    overflow-wrap: anywhere;
    cursor: pointer;
    transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.12s ease, color 0.15s ease;
}
.djai-chip-ico { display: inline-flex; flex: 0 0 auto; color: #1ed7bc; opacity: 0.9; }
.djai-chip-ico svg { width: 13px; height: 13px; }
.djai-chip-text {
    flex: 1 1 auto;
    min-width: 0;
    white-space: normal;
    overflow-wrap: anywhere;
    word-break: break-word;
}
.djai-chip-go {
    display: inline-flex;
    flex: 0 0 auto;
    color: rgba(143, 243, 208, 0.62);
    transition: transform 0.15s ease, color 0.15s ease;
}
.djai-chip-go svg { width: 13px; height: 13px; display: block; }
.djai-chip:hover { background: rgba(25, 230, 140, 0.11); border-color: rgba(25, 230, 140, 0.38); color: #ffffff; }
.djai-chip:hover .djai-chip-go { color: #ffffff; transform: translateX(2px); }
.djai-chip:active { transform: scale(0.992); }
.djai-chip-skel {
    width: 100%;
    height: 36px;
    border-radius: 13px;
    background: rgba(255, 255, 255, 0.07);
    border: 1px solid rgba(255, 255, 255, 0.06);
}
.djai-chip-skel:nth-child(2) { opacity: 0.75; }
.djai-chip-skel:nth-child(3) { opacity: 0.55; }
.djai-suggest-empty { font-size: 12px; color: rgba(226, 236, 248, 0.44); padding: 6px 4px; }
.djai-footer {
    flex: 0 0 auto;
    padding: 8px 13px 12px 13px;
    background: linear-gradient(180deg, rgba(6, 10, 17, 0.1), rgba(4, 7, 12, 0.74));
    border-top: 1px solid rgba(255, 255, 255, 0.055);
}
.djai-inputwrap {
    display: flex;
    align-items: flex-end;
    gap: 6px;
    padding: 6px 6px 6px 15px;
    border-radius: 24px;
    border: 1px solid rgba(255, 255, 255, 0.11);
    background: rgba(8, 12, 19, 0.86);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
    transition: border-color 0.15s ease, box-shadow 0.15s ease, background-color 0.15s ease;
}
.djai-inputwrap:focus-within {
    border-color: rgba(30, 215, 96, 0.62);
    background: rgba(9, 14, 22, 0.94);
    box-shadow: 0 0 0 3px rgba(30, 215, 96, 0.1), 0 8px 24px rgba(0, 0, 0, 0.22);
}
.djai-inputwrap[data-voice="recording"],
.djai-inputwrap[data-voice="recording"]:focus-within {
    border-color: rgba(255, 91, 110, 0.6);
    box-shadow: 0 0 0 3px rgba(255, 91, 110, 0.1);
}
.djai-input {
    flex: 1 1 auto;
    width: 100%;
    min-height: 24px;
    max-height: 108px;
    margin: 6px 0;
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
    caret-color: #1ed760;
}
.djai-input::placeholder { color: rgba(226, 236, 248, 0.36); }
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
    background: linear-gradient(135deg, #1ed760, #1ed7bc);
    color: #032218;
    cursor: pointer;
    box-shadow: 0 5px 16px rgba(25, 230, 140, 0.24);
    transition: filter 0.15s ease, transform 0.1s ease, opacity 0.15s ease;
}
.djai-send:hover:not([disabled]) { filter: brightness(1.08); }
.djai-send:active:not([disabled]) { transform: scale(0.95); }
.djai-send[disabled] { opacity: 0.3; cursor: default; box-shadow: none; }
.djai-send[data-busy="true"] svg { display: none; }
.djai-send[data-busy="true"]::after {
    content: "";
    width: 16px;
    height: 16px;
    border-radius: 50%;
    border: 2px solid rgba(4, 35, 26, 0.25);
    border-top-color: #032218;
    animation: djaiSpin 0.75s linear infinite;
}
.djai-mic {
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
    background: rgba(255, 255, 255, 0.065);
    color: rgba(232, 241, 250, 0.8);
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease, transform 0.1s ease;
}
.djai-mic:hover { background: rgba(255, 255, 255, 0.12); color: #ffffff; }
.djai-mic:active { transform: scale(0.95); }
.djai-mic-ico, .djai-mic-stop { display: inline-flex; align-items: center; justify-content: center; }
.djai-mic-stop { display: none; }
.djai-mic[data-busy="true"] {
    background: rgba(25, 230, 140, 0.12);
    color: #8ff3d0;
    cursor: progress;
}
.djai-mic[data-busy="true"] .djai-mic-ico,
.djai-mic[data-busy="true"] .djai-mic-stop { display: none; }
.djai-mic[data-busy="true"]::after {
    content: "";
    width: 16px;
    height: 16px;
    border-radius: 50%;
    border: 2px solid rgba(25, 230, 140, 0.22);
    border-top-color: #19e68c;
    animation: djaiSpin 0.75s linear infinite;
}
.djai-mic[data-recording="true"] {
    background: linear-gradient(135deg, #ff5b6e, #ff7a59);
    color: #2b070b;
    box-shadow: 0 0 0 4px rgba(255, 91, 110, 0.16), 0 4px 14px rgba(255, 91, 110, 0.25);
    animation: djaiMicPulse 1.25s ease-in-out infinite;
}
.djai-mic[data-recording="true"] .djai-mic-ico { display: none; }
.djai-mic[data-recording="true"] .djai-mic-stop { display: inline-flex; }
.djai-voice {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    margin: 8px 2px 0 2px;
    padding: 7px 10px;
    border-radius: 11px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.06);
    font-size: 11px;
    line-height: 1.4;
    color: rgba(232, 241, 250, 0.72);
}
.djai-voice-dot {
    width: 7px;
    height: 7px;
    flex: 0 0 7px;
    margin-top: 4px;
    border-radius: 50%;
    background: #19e68c;
    box-shadow: 0 0 0 3px rgba(25, 230, 140, 0.14);
}
.djai-voice[data-tone="info"] .djai-voice-dot { animation: djaiPulse 1.2s ease-in-out infinite; }
.djai-voice[data-tone="recording"] { color: #ffd7db; border-color: rgba(255, 91, 110, 0.2); background: rgba(255, 91, 110, 0.06); }
.djai-voice[data-tone="recording"] .djai-voice-dot {
    background: #ff5b6e;
    animation: djaiVoiceRec 1.1s ease-in-out infinite;
}
.djai-voice[data-tone="error"] { color: #ffb9b9; border-color: rgba(255, 107, 122, 0.22); background: rgba(255, 107, 122, 0.06); }
.djai-voice[data-tone="error"] .djai-voice-dot { background: #ff7b7b; box-shadow: none; }
.djai-voice[data-tone="ok"] { color: #8ff3d0; }
.djai-voice[data-tone="ok"] .djai-voice-dot { background: #19e68c; box-shadow: none; }
.djai-hintrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 4px 0 6px;
    font-size: 10.5px;
    line-height: 1.25;
    color: rgba(226, 236, 248, 0.36);
}
.djai-hint { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.djai-count { flex: 0 0 auto; font-variant-numeric: tabular-nums; font-weight: 700; color: rgba(226, 236, 248, 0.5); }
.djai-count[data-warn="true"] { color: #ffcf8a; }
.djai-pill {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 8px;
    border-radius: 999px;
    background: rgba(25, 230, 140, 0.08);
    border: 1px solid rgba(25, 230, 140, 0.16);
    color: #79e7c1;
    white-space: nowrap;
    font-weight: 600;
}
@keyframes djaiIn {
    from { opacity: 0; transform: translateY(14px) scale(0.975); }
    to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes djaiMenuIn {
    from { opacity: 0; transform: translateY(-6px) scale(0.98); }
    to { opacity: 1; transform: translateY(0) scale(1); }
}
@keyframes djaiMsgIn {
    from { opacity: 0; transform: translateY(7px); }
    to { opacity: 1; transform: translateY(0); }
}
@keyframes djaiPulse {
    0%, 100% { box-shadow: 0 0 0 3px rgba(25, 230, 140, 0.16); }
    50% { box-shadow: 0 0 0 5px rgba(25, 230, 140, 0.06); }
}
@keyframes djaiEq {
    0%, 100% { height: 3px; opacity: 0.7; }
    50% { height: 11px; opacity: 1; }
}
@keyframes djaiDot {
    0%, 60%, 100% { transform: translateY(0); opacity: 0.45; }
    30% { transform: translateY(-3px); opacity: 1; }
}
@keyframes djaiSpin { to { transform: rotate(360deg); } }
@keyframes djaiShimmer {
    from { background-position: 200% 0; }
    to { background-position: -200% 0; }
}
@keyframes djaiOrbit { to { transform: rotate(360deg); } }
@keyframes djaiMicPulse {
    0%, 100% { box-shadow: 0 0 0 4px rgba(255, 91, 110, 0.16), 0 4px 14px rgba(255, 91, 110, 0.25); }
    50% { box-shadow: 0 0 0 7px rgba(255, 91, 110, 0.05), 0 4px 14px rgba(255, 91, 110, 0.25); }
}
@keyframes djaiVoiceRec {
    0%, 100% { box-shadow: 0 0 0 3px rgba(255, 91, 110, 0.2); }
    50% { box-shadow: 0 0 0 5px rgba(255, 91, 110, 0.05); }
}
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
@media (max-width: 420px) {
    .djai-pillbtn { width: 32px; padding: 0; }
    .djai-pillbtn-label { display: none; }
}
@media (prefers-reduced-motion: reduce) {
    .djai-panel, .djai-eq i, .djai-dots i, .djai-track-eq i, .djai-send[data-busy="true"]::after,
    .djai-mic, .djai-mic[data-recording="true"], .djai-mic[data-busy="true"]::after,
    .djai-startbtn[data-busy="true"] svg, .djai-nextbtn[data-busy="true"] svg,
    .djai-voice-dot, .djai-voice[data-tone="info"] .djai-voice-dot,
    .djai-hero, .djai-hero-orb::after, .djai-row, .djai-menu, .djai-bubble-pending { animation: none !important; }
    .djai-chip, .djai-send, .djai-iconbtn, .djai-mic, .djai-pillbtn { transition: none !important; }
}
`;

    // -------------------------------------------------------------------------
    // DOM construction
    // -------------------------------------------------------------------------

    let els = null;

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
    <div class="djai-menu-head">
        <p class="djai-menu-title" data-i18n="menuTitle"></p>
        <button type="button" class="djai-mini djai-menu-close" data-act="menu" data-el="menuCloseBtn">${ICONS.closeSm}</button>
    </div>
    <p class="djai-menu-label" data-i18n="language"></p>
    <div class="djai-seg" role="group">
        <button type="button" data-act="lang" data-lang="ru">Русский</button>
        <button type="button" data-act="lang" data-lang="en">English</button>
    </div>
    <p class="djai-menu-label" data-i18n="djVoiceLanguage"></p>
    <div class="djai-seg djai-seg-voices" role="group">
        ${DJ_VOICE_OPTIONS.map(
            (o) =>
                '<button type="button" data-act="dj-voice" data-voice="' +
                esc(o.personaId) +
                '" title="' +
                esc(o.name) +
                '">' +
                esc(o.label) +
                "</button>"
        ).join("")}
    </div>
    <p class="djai-menu-hint" data-i18n="djVoiceNote"></p>
    <button type="button" class="djai-menu-btn" data-act="clear-history">
        <span aria-hidden="true">${ICONS.trash}</span><span data-i18n="clearHistory"></span>
    </button>
    <p class="djai-menu-note" data-i18n="privacyNote"></p>
</div>
<header class="djai-header">
    <div class="djai-id">
        <div class="djai-avatar" data-el="avatar">
            <div class="djai-avatar-inner">
                ${FALLBACK_LOGO}
                <img src="${DJ_ART_URL}" alt="" draggable="false">
            </div>
        </div>
        <div class="djai-idtext">
            <div class="djai-title-row">
                <h2 class="djai-title" data-i18n="title"></h2>
                <span class="djai-tag" title="Your prompt is translated to English; DJ's voice language is chosen in Settings">EN</span>
            </div>
            <div class="djai-status" data-el="statusWrap" data-active="false">
                <span class="djai-eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
                <span class="djai-status-text" data-el="statusText"></span>
            </div>
        </div>
    </div>
    <div class="djai-actions">
        <button type="button" class="djai-pillbtn djai-startbtn" data-act="start-dj" data-el="startBtn" hidden><span class="djai-pillbtn-ico" aria-hidden="true">${ICONS.play}</span><span class="djai-pillbtn-label" data-i18n="startDjShort"></span></button>
        <button type="button" class="djai-pillbtn djai-nextbtn" data-act="next-pick" data-el="nextBtn" hidden><span class="djai-pillbtn-ico" aria-hidden="true">${ICONS.next}</span><span class="djai-pillbtn-label" data-i18n="nextPickShort"></span></button>
        <button type="button" class="djai-iconbtn" data-act="menu" data-el="menuBtn">${ICONS.gear}</button>
        <button type="button" class="djai-iconbtn" data-act="close" data-el="closeBtn">${ICONS.close}</button>
    </div>
</header>
<div class="djai-messages" data-el="messages" role="log" aria-live="polite" aria-relevant="additions text"></div>
<div class="djai-suggest" data-el="suggest" data-collapsed="false">
    <div class="djai-suggest-head">
        <span class="djai-suggest-title"><span class="djai-suggest-ico" aria-hidden="true">${ICONS.spark}</span><span data-i18n="tryLabel"></span></span>
        <div class="djai-suggest-actions">
            <button type="button" class="djai-mini" data-act="refresh-suggest" data-el="refreshBtn">${ICONS.refresh}</button>
            <button type="button" class="djai-mini djai-suggest-toggle" data-act="toggle-suggest" data-el="suggestToggle" aria-expanded="true">${ICONS.chevron}</button>
        </div>
    </div>
    <div class="djai-chips" data-el="chips"></div>
</div>
<div class="djai-footer">
    <div class="djai-inputwrap" data-el="inputWrap" data-voice="idle">
        <textarea class="djai-input" data-el="input" rows="1" maxlength="${MAX_INPUT}" dir="auto" spellcheck="false" autocomplete="off"></textarea>
        <button type="button" class="djai-mic" data-act="voice" data-el="micBtn" data-recording="false" data-busy="false" aria-pressed="false"><span class="djai-mic-ico" aria-hidden="true">${ICONS.mic}</span><span class="djai-mic-stop" aria-hidden="true">${ICONS.stop}</span></button>
        <button type="button" class="djai-send" data-act="send" data-el="sendBtn">${ICONS.send}</button>
    </div>
    <div class="djai-voice" data-el="voiceStatus" data-tone="info" role="status" aria-live="polite" hidden><span class="djai-voice-dot" aria-hidden="true"></span><span class="djai-voice-text" data-el="voiceText"></span></div>
    <div class="djai-hintrow">
        <span class="djai-hint" data-i18n="hint"></span>
        <span class="djai-count" data-el="count" hidden></span>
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
            nextBtn: $('[data-el="nextBtn"]'),
            menuBtn: $('[data-el="menuBtn"]'),
            closeBtn: $('[data-el="closeBtn"]'),
            messages: $('[data-el="messages"]'),
            suggest: $('[data-el="suggest"]'),
            suggestToggle: $('[data-el="suggestToggle"]'),
            chips: $('[data-el="chips"]'),
            refreshBtn: $('[data-el="refreshBtn"]'),
            hint: $(".djai-hint"),
            count: $('[data-el="count"]'),
            menuCloseBtn: $('[data-el="menuCloseBtn"]'),
            inputWrap: $('[data-el="inputWrap"]'),
            input: $('[data-el="input"]'),
            micBtn: $('[data-el="micBtn"]'),
            sendBtn: $('[data-el="sendBtn"]'),
            voiceStatus: $('[data-el="voiceStatus"]'),
            voiceText: $('[data-el="voiceText"]'),
            langButtons: Array.from(panel.querySelectorAll('[data-act="lang"]')),
            voiceButtons: Array.from(panel.querySelectorAll('[data-act="dj-voice"]')),
        };

        els.avatarImg.addEventListener("error", () => els.avatar.classList.add("is-fallback"));
        bindUIEvents();
        applyLanguage();
        updateVoiceUI();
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

    function formatTime(ts) {
        if (!ts) return "";
        try {
            const d = new Date(ts);
            if (isNaN(d.getTime())) return "";
            return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
        } catch (e) {
            return "";
        }
    }

    function timeHtml(ts) {
        const label = formatTime(ts);
        return label ? '<span class="djai-time">' + label + "</span>" : "";
    }

    function nowPlayingHtml(track) {
        if (!track || !track.name) return "";
        const name = esc(String(track.name));
        const artist = track.artist ? esc(String(track.artist)) : "";
        const image = typeof track.image === "string" && /^https?:\/\//i.test(track.image) ? esc(track.image) : "";
        const uri = typeof track.uri === "string" ? track.uri : "";
        const live = isTrackLive(track);
        return (
            '<div class="djai-track' +
            (live ? " is-live" : "") +
            '" data-uri="' +
            esc(uri) +
            '" data-name="' +
            esc(String(track.name || "")) +
            '" data-artist="' +
            esc(String(track.artist || "")) +
            '" data-live="' +
            (live ? "true" : "false") +
            '">' +
            '<div class="djai-track-art">' +
            '<span class="djai-track-art-fallback" aria-hidden="true">' +
            ICONS.note +
            "</span>" +
            (image ? '<img class="djai-art-img" data-el="artImg" src="' + image + '" alt="" loading="lazy" draggable="false">' : "") +
            "</div>" +
            '<div class="djai-track-meta">' +
            '<span class="djai-track-label">' +
            ICONS.spark +
            "<span>" +
            esc(t("nowPlaying")) +
            "</span></span>" +
            '<span class="djai-track-name">' +
            name +
            "</span>" +
            (artist ? '<span class="djai-track-artist">' + artist + "</span>" : "") +
            "</div>" +
            '<span class="djai-track-eq" aria-hidden="true"><i></i><i></i><i></i></span>' +
            "</div>"
        );
    }

    function heroHtml() {
        const active = isDjActive();
        const title = t(active ? "heroTitleActive" : "heroTitleIdle");
        const sub = t(active ? "heroSubActive" : "heroSubIdle");
        return (
            '<div class="djai-hero">' +
            '<div class="djai-hero-orb" aria-hidden="true"><div class="djai-hero-orb-core" data-el="heroOrb">' +
            FALLBACK_LOGO +
            '<img src="' +
            esc(DJ_ART_URL) +
            '" alt="" draggable="false" data-el="heroArt">' +
            "</div></div>" +
            '<h3 class="djai-hero-title">' +
            esc(title) +
            "</h3>" +
            '<p class="djai-hero-sub">' +
            esc(sub) +
            "</p>" +
            '<div class="djai-hero-tips">' +
            '<span class="djai-hero-tip">' +
            ICONS.spark +
            "<span>" +
            esc(t("heroTip1")) +
            "</span></span>" +
            '<span class="djai-hero-tip">' +
            ICONS.next +
            "<span>" +
            esc(t(active ? "heroTip2" : "heroTip2Idle")) +
            "</span></span>" +
            '<span class="djai-hero-tip">' +
            ICONS.mic +
            "<span>" +
            esc(t("heroTip3")) +
            "</span></span>" +
            "</div></div>"
        );
    }

    function bindArtImages(box) {
        if (!box) return;
        const hide = (img) => {
            img.style.display = "none";
            const holder = img.closest(".djai-track-art, .djai-hero-orb-core, .djai-avatar");
            if (holder) holder.classList.add("is-fallback");
        };
        box.querySelectorAll("img[data-el='artImg'], img[data-el='heroArt']").forEach((img) => {
            img.addEventListener("error", () => hide(img));
            if (img.complete && img.naturalWidth === 0) hide(img);
        });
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
                timeHtml(m.ts) +
                "</div></div>"
            );
        }

        let body = "";
        let extraClass = "";
        if (m.status === "pending") {
            extraClass = " djai-bubble-pending";
            const stageMap = { translate: "stageTranslate", startdj: "stageStartDj", play: "stagePlay", apply: "stageApply", send: "stageSend", next: "stageNext" };
            const stageKey = stageMap[m.stage] || "stageSend";
            body =
                '<div class="djai-pending" role="status"><span class="djai-dots" aria-hidden="true"><i></i><i></i><i></i><i></i></span><span>' +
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
                "</span></div>" +
                timeHtml(m.ts);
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
                "</div>" +
                timeHtml(m.ts);
        } else {
            const text = m.text ? String(m.text) : "";
            if (text) {
                const narrationLang = m.lang || (/[А-Яа-яЁё]/.test(text) ? "ru" : djVoiceLang(state.djVoice));
                body += '<div lang="' + esc(narrationLang) + '" dir="auto">' + esc(text) + "</div>";
            } else {
                const key =
                    m.generic === "accepted"
                        ? "acceptedGeneric"
                        : m.generic === "next"
                          ? "nextDone"
                          : m.generic === "nextStarted"
                            ? "nextStarted"
                            : "appliedGeneric";
                body += "<div>" + esc(t(key)) + "</div>";
            }
            if (m.track && m.track.name) body += nowPlayingHtml(m.track);
            body += timeHtml(m.ts);
        }

        const autoTag =
            m.auto && m.status !== "error"
                ? '<div class="djai-auto-tag"><span aria-hidden="true">' + ICONS.spark + "</span>" + esc(t("autoPickTag")) + "</div>"
                : "";
        return (
            '<div class="djai-row djai-row-dj"><div class="djai-mini-avatar" aria-hidden="true">' +
            MINI_MARK +
            '</div><div class="djai-bubble djai-bubble-dj' +
            extraClass +
            '">' +
            autoTag +
            body +
            "</div></div>"
        );
    }

    function updateLiveIndicators() {
        if (!els) return;
        const info = currentPlaybackInfo();
        els.messages.querySelectorAll(".djai-track").forEach((node) => {
            const live = isTrackLive(
                {
                    uri: node.dataset.uri || "",
                    name: node.dataset.name || "",
                    artist: node.dataset.artist || "",
                },
                info
            );
            node.classList.toggle("is-live", live);
            node.dataset.live = live ? "true" : "false";
        });
    }

    function renderMessages(forceScroll) {
        if (!els) return;
        const box = els.messages;
        const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 100;
        let html = "";
        if (!state.messages.length) {
            html = heroHtml();
        } else {
            for (const m of currentMessagesForUi()) html += messageToHtml(m);
        }
        box.innerHTML = html;
        bindArtImages(box);
        updateLiveIndicators();
        if (forceScroll || nearBottom) {
            box.scrollTop = box.scrollHeight;
        }
    }

    function renderSuggestions() {
        if (!els) return;
        const cache = state.suggestions;
        const usable = cache && cache.lang === state.lang && Array.isArray(cache.items) && cache.items.length ? cache.items : null;

        if (els.suggest) els.suggest.dataset.collapsed = state.suggestCollapsed ? "true" : "false";
        if (els.suggestToggle) {
            const expanded = !state.suggestCollapsed;
            const toggleLabel = t(expanded ? "hideSuggestions" : "showSuggestions");
            els.suggestToggle.setAttribute("aria-expanded", expanded ? "true" : "false");
            els.suggestToggle.title = toggleLabel;
            els.suggestToggle.setAttribute("aria-label", toggleLabel);
        }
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
                    '" dir="auto"><span class="djai-chip-ico" aria-hidden="true">' +
                    ICONS.spark +
                    '</span><span class="djai-chip-text">' +
                    esc(it.display || it.en) +
                    '</span><span class="djai-chip-go" aria-hidden="true">' +
                    ICONS.arrow +
                    "</span></button>"
            )
            .join("");
    }

    function updateHeaderButtons() {
        if (!els) return;
        const active = isDjActive();
        els.startBtn.disabled = state.busy;
        els.startBtn.dataset.busy = state.busy ? "true" : "false";
        els.startBtn.title = t("startDj");
        els.startBtn.setAttribute("aria-label", t("startDj"));
        if (!els.nextBtn) return;
        els.nextBtn.hidden = !active;
        els.nextBtn.disabled = state.busy;
        els.nextBtn.dataset.busy = state.busy ? "true" : "false";
        els.nextBtn.title = t("nextPick");
        els.nextBtn.setAttribute("aria-label", t("nextPick"));
    }

    function renderHeader() {
        if (!els) return;
        const active = isDjActive();
        const info = currentPlaybackInfo();
        els.statusWrap.dataset.active = active ? "true" : "false";
        els.statusWrap.dataset.playing = active && info.playing ? "true" : "false";
        let status = active ? t("online") : t("idle");
        let fullStatus = status;
        if (active && info.name) {
            status += " · " + info.name;
            fullStatus = status + (info.artist ? " — " + info.artist : "");
        }
        els.statusText.textContent = status;
        els.statusText.title = fullStatus;
        els.startBtn.hidden = active;
        updateHeaderButtons();
        updateLiveIndicators();
        // Refresh hero copy (idle/on-air variant) without yanking scroll.
        if (!state.messages.length) renderMessages(false);
        enhanceNativeDjButton();
    }

    function updateHeaderState() {
        if (!els) return;
        // renderHeader refreshes the hero copy when the history is empty; chat
        // messages themselves do not depend on playback state, so don't rebuild
        // the whole log (and reload album art) on every songchange.
        renderHeader();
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
        if (els.menuCloseBtn) {
            els.menuCloseBtn.title = t("closeMenu");
            els.menuCloseBtn.setAttribute("aria-label", t("closeMenu"));
        }
        els.startBtn.title = t("startDj");
        els.startBtn.setAttribute("aria-label", t("startDj"));
        els.langButtons.forEach((b) => {
            b.dataset.active = b.dataset.lang === state.lang ? "true" : "false";
            b.setAttribute("aria-pressed", b.dataset.lang === state.lang ? "true" : "false");
        });
        const dict = STRINGS[state.lang] || STRINGS.ru;
        els.panel.querySelectorAll("[data-i18n]").forEach((n) => {
            const k = n.getAttribute("data-i18n");
            if (k && Object.prototype.hasOwnProperty.call(dict, k)) n.textContent = dict[k];
        });
        renderVoiceUI();
        enhanceNativeDjButton();
    }

    function updateComposer() {
        if (!els) return;
        const value = els.input.value;
        const hasText = !!value.trim();
        // Finish or cancel dictation before sending so the transcript isn't cut off.
        const disabled = state.busy || !hasText || state.voice !== "idle";
        els.sendBtn.disabled = disabled;
        els.sendBtn.dataset.busy = state.busy ? "true" : "false";
        const label = state.busy ? t("busy") : t("send");
        els.sendBtn.title = label;
        els.sendBtn.setAttribute("aria-label", label);
        els.input.setAttribute("aria-busy", state.busy ? "true" : "false");
        // Show a live character counter near the limit instead of the keyboard hint.
        const len = value.length;
        const showCount = len >= Math.floor(MAX_INPUT * 0.76);
        if (els.count) {
            els.count.hidden = !showCount;
            if (showCount) {
                els.count.textContent = len + "/" + MAX_INPUT;
                els.count.dataset.warn = len >= MAX_INPUT - 25 ? "true" : "false";
            }
        }
        if (els.hint) els.hint.hidden = showCount;
        updateHeaderButtons();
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
    // Voice input
    // -------------------------------------------------------------------------

    // Runtime resources for the mic -> WAV -> ASR pipeline. The recording only
    // lives in memory until the transcription request finishes.
    const voice = {
        stream: null,
        recorder: null,
        chunks: [],
        mimeType: "",
        startedAt: 0,
        durationMs: 0,
        timerId: null,
        seq: 0,
        abortCtrl: null,
        noticeKey: null,
        noticeTone: null,
        noticeTimer: null,
    };

    function voiceClock(ms) {
        const total = Math.max(0, Math.floor(ms / 1000));
        return Math.floor(total / 60) + ":" + String(total % 60).padStart(2, "0");
    }

    function voiceSupported() {
        const AC = window.AudioContext || window.webkitAudioContext;
        const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        return !!(
            navigator.mediaDevices &&
            typeof navigator.mediaDevices.getUserMedia === "function" &&
            typeof window.MediaRecorder === "function" &&
            AC &&
            Offline &&
            typeof FormData === "function"
        );
    }

    function pickRecorderMime() {
        const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
        for (const mime of candidates) {
            try {
                if (MediaRecorder.isTypeSupported(mime)) return mime;
            } catch (e) {
                // keep probing
            }
        }
        return "";
    }

    function mapVoiceMicError(err) {
        if (err && err.userKey && ERROR_KEYS.has(err.userKey)) return err;
        const name = err && err.name ? String(err.name) : "";
        if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
            return makeUserError("errMicDenied");
        }
        if (name === "NotFoundError" || name === "DevicesNotFoundError") return makeUserError("errMicNotFound");
        if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
            return makeUserError("errMicBusy");
        }
        if (name === "TypeError" || name === "NotSupportedError") return makeUserError("errVoiceUnsupported");
        return makeUserError("errVoiceGeneric");
    }

    async function acquireVoiceStream() {
        // Spotify's CEF client never answers Chromium media-permission requests
        // unless it runs with --use-fake-ui-for-media-stream, so getUserMedia()
        // would wait forever. Fail after a short timeout with instructions
        // instead of leaving the composer stuck in "requesting".
        const request = navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        let timer = null;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(makeUserError("errMicBlocked")), VOICE_MIC_TIMEOUT_MS);
        });
        try {
            return await Promise.race([request, timeout]);
        } catch (err) {
            // If the permission is granted after the timeout, release the mic.
            request.then(
                (stream) => {
                    if (stream) stream.getTracks().forEach((track) => track.stop());
                },
                () => {}
            );
            throw mapVoiceMicError(err);
        } finally {
            clearTimeout(timer);
        }
    }

    function stopVoiceStream() {
        const stream = voice.stream;
        voice.stream = null;
        if (!stream) return;
        try {
            stream.getTracks().forEach((track) => track.stop());
        } catch (e) {
            // already stopped
        }
    }

    function clearVoiceTimer() {
        if (voice.timerId) {
            clearInterval(voice.timerId);
            voice.timerId = null;
        }
    }

    function clearVoiceNotice() {
        if (voice.noticeTimer) {
            clearTimeout(voice.noticeTimer);
            voice.noticeTimer = null;
        }
        voice.noticeKey = null;
        voice.noticeTone = null;
    }

    function showVoiceNotice(key, tone, autoHideMs) {
        if (voice.noticeTimer) {
            clearTimeout(voice.noticeTimer);
            voice.noticeTimer = null;
        }
        voice.noticeKey = key;
        voice.noticeTone = tone || "error";
        if (autoHideMs) {
            voice.noticeTimer = setTimeout(() => {
                voice.noticeTimer = null;
                if (voice.noticeKey === key && state.voice === "idle") {
                    voice.noticeKey = null;
                    voice.noticeTone = null;
                    renderVoiceUI();
                }
            }, autoHideMs);
        }
        renderVoiceUI();
    }

    // Drops the recorder and releases the microphone without waiting for the
    // recorder's stop event (its handlers ignore stale recorders).
    function discardVoiceCapture() {
        clearVoiceTimer();
        const rec = voice.recorder;
        voice.recorder = null;
        voice.chunks = [];
        if (rec && rec.state !== "inactive") {
            try {
                rec.stop();
            } catch (e) {
                // ignore
            }
        }
        stopVoiceStream();
    }

    function cancelVoiceInput(silent) {
        const wasActive = state.voice !== "idle";
        voice.seq++;
        if (voice.abortCtrl) {
            const ctrl = voice.abortCtrl;
            voice.abortCtrl = null;
            try {
                ctrl.abort();
            } catch (e) {
                // ignore
            }
        }
        discardVoiceCapture();
        state.voice = "idle";
        if (!silent) clearVoiceNotice();
        if (els) renderVoiceUI();
        return wasActive;
    }

    function renderVoiceUI() {
        if (!els || !els.micBtn) return;
        const phase = state.voice;
        const recording = phase === "recording";
        const working = phase === "requesting" || phase === "transcribing";
        const micLabel = recording ? t("voiceStop") : working ? t("voiceCancel") : t("voiceInput");
        els.micBtn.dataset.recording = recording ? "true" : "false";
        els.micBtn.dataset.busy = working ? "true" : "false";
        els.micBtn.dataset.active = phase !== "idle" ? "true" : "false";
        els.micBtn.title = micLabel;
        els.micBtn.setAttribute("aria-label", micLabel);
        els.micBtn.setAttribute("aria-pressed", recording ? "true" : "false");
        if (els.inputWrap) els.inputWrap.dataset.voice = phase;

        let text = "";
        let tone = "info";
        let visible = false;
        if (phase === "requesting") {
            visible = true;
            text = t("voiceRequesting");
            tone = "info";
        } else if (phase === "recording") {
            visible = true;
            text = t("voiceListening") + " " + voiceClock(Date.now() - voice.startedAt) + " · " + t("voiceStopHint");
            tone = "recording";
        } else if (phase === "transcribing") {
            visible = true;
            text = t("voiceTranscribing");
            tone = "info";
        } else if (voice.noticeKey) {
            visible = true;
            text = t(voice.noticeKey);
            tone = voice.noticeTone || "error";
        }
        els.voiceStatus.hidden = !visible;
        els.voiceStatus.dataset.tone = tone;
        // Don't make screen readers announce the recording timer every second.
        els.voiceStatus.setAttribute("aria-live", recording ? "off" : "polite");
        if (visible) {
            if (els.voiceText.textContent !== text) els.voiceText.textContent = text;
        } else if (els.voiceText.textContent) {
            els.voiceText.textContent = "";
        }
        updateComposer();
    }

    async function toggleVoiceInput() {
        if (!els) return;
        if (state.voice === "recording") {
            finishVoiceRecording();
            return;
        }
        if (state.voice === "requesting" || state.voice === "transcribing") {
            cancelVoiceInput(false);
            return;
        }
        if (!voiceSupported()) {
            showVoiceNotice("errVoiceUnsupported", "error");
            return;
        }
        clearVoiceNotice();
        const seq = ++voice.seq;
        state.voice = "requesting";
        renderVoiceUI();

        let stream;
        try {
            stream = await acquireVoiceStream();
        } catch (err) {
            if (seq !== voice.seq) return;
            state.voice = "idle";
            showVoiceNotice((err && err.userKey) || "errVoiceGeneric", "error");
            renderVoiceUI();
            return;
        }
        if (seq !== voice.seq || !state.open) {
            try {
                stream.getTracks().forEach((track) => track.stop());
            } catch (e) {
                // ignore
            }
            return;
        }
        startVoiceRecording(stream, seq);
    }

    function startVoiceRecording(stream, seq) {
        let recorder;
        try {
            const mime = pickRecorderMime();
            recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
        } catch (err) {
            try {
                stream.getTracks().forEach((track) => track.stop());
            } catch (e) {
                // ignore
            }
            state.voice = "idle";
            showVoiceNotice("errVoiceGeneric", "error");
            renderVoiceUI();
            return;
        }

        voice.stream = stream;
        voice.recorder = recorder;
        voice.chunks = [];
        voice.mimeType = recorder.mimeType || "audio/webm";
        voice.startedAt = Date.now();
        voice.durationMs = 0;
        state.voice = "recording";

        recorder.addEventListener("dataavailable", (e) => {
            if (voice.recorder !== recorder) return;
            if (e.data && e.data.size > 0) voice.chunks.push(e.data);
        });
        recorder.addEventListener("stop", () => {
            if (voice.recorder !== recorder) return;
            const chunks = voice.chunks.slice();
            const mime = (voice.mimeType || "audio/webm").split(";")[0] || "audio/webm";
            const duration = voice.durationMs || Date.now() - voice.startedAt;
            clearVoiceTimer();
            voice.recorder = null;
            voice.chunks = [];
            stopVoiceStream();
            if (seq !== voice.seq || !state.open) {
                state.voice = "idle";
                renderVoiceUI();
                return;
            }
            processVoiceBlob(new Blob(chunks, { type: mime }), duration, seq);
        });
        recorder.addEventListener("error", () => {
            if (voice.recorder !== recorder) return;
            discardVoiceCapture();
            state.voice = "idle";
            showVoiceNotice("errVoiceGeneric", "error");
            renderVoiceUI();
        });

        // Unplugging the microphone (or revoking access) ends the track: keep
        // whatever was recorded instead of leaving the recorder hanging.
        stream.getAudioTracks().forEach((track) => {
            track.addEventListener("ended", () => {
                if (voice.recorder === recorder && state.voice === "recording") finishVoiceRecording();
            });
        });

        try {
            recorder.start(250);
        } catch (err) {
            discardVoiceCapture();
            state.voice = "idle";
            showVoiceNotice("errVoiceGeneric", "error");
            renderVoiceUI();
            return;
        }
        clearVoiceTimer();
        voice.timerId = setInterval(() => {
            if (state.voice !== "recording") return;
            if (Date.now() - voice.startedAt >= VOICE_MAX_MS) {
                finishVoiceRecording();
                return;
            }
            renderVoiceUI();
        }, 250);
        renderVoiceUI();
    }

    function finishVoiceRecording() {
        if (state.voice !== "recording" || !voice.recorder) return;
        const recorder = voice.recorder;
        const elapsed = Date.now() - voice.startedAt;
        clearVoiceTimer();
        if (elapsed < VOICE_MIN_MS) {
            discardVoiceCapture();
            state.voice = "idle";
            showVoiceNotice("errVoiceTooShort", "error");
            renderVoiceUI();
            return;
        }
        voice.durationMs = Math.min(elapsed, VOICE_MAX_MS);
        if (recorder.state === "inactive") {
            discardVoiceCapture();
            state.voice = "idle";
            showVoiceNotice("errVoiceGeneric", "error");
            renderVoiceUI();
            return;
        }
        state.voice = "transcribing";
        renderVoiceUI();
        try {
            recorder.stop();
        } catch (err) {
            discardVoiceCapture();
            state.voice = "idle";
            showVoiceNotice("errVoiceGeneric", "error");
            renderVoiceUI();
        }
    }

    async function processVoiceBlob(blob, durationMs, seq) {
        try {
            if (durationMs < VOICE_MIN_MS) throw makeUserError("errVoiceTooShort");
            // Opus DTX emits nothing (or just a header) for silence, so there is
            // no point in uploading an empty recording.
            if (!blob || blob.size < 512) throw makeUserError("errVoiceNoSpeech");
            const wav = await blobToWav16k(blob);
            if (seq !== voice.seq) return;
            if (!wav || wav.rms < VOICE_SILENCE_RMS || wav.peak < VOICE_SILENCE_PEAK) {
                throw makeUserError("errVoiceNoSpeech");
            }
            const text = await transcribeWithAsr(wav.blob, seq);
            if (seq !== voice.seq) return;
            state.voice = "idle";
            const clean = String(text || "").replace(/\s+/g, " ").trim();
            if (!clean) {
                showVoiceNotice("errVoiceNoSpeech", "error");
                renderVoiceUI();
                return;
            }
            if (insertVoiceText(clean)) {
                showVoiceNotice("voiceInserted", "ok", 3500);
            } else {
                showVoiceNotice("voiceLimit", "error");
            }
            renderVoiceUI();
        } catch (err) {
            if (seq !== voice.seq) return; // cancelled by the user
            state.voice = "idle";
            const key = err && err.userKey && ERROR_KEYS.has(err.userKey) ? err.userKey : "errVoiceService";
            showVoiceNotice(key, "error");
            renderVoiceUI();
        }
    }

    function encodeWavPcm16(samples, sampleRate) {
        const bytesPerSample = 2;
        const dataSize = samples.length * bytesPerSample;
        const buf = new ArrayBuffer(44 + dataSize);
        const view = new DataView(buf);
        const writeStr = (offset, str) => {
            for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
        };
        writeStr(0, "RIFF");
        view.setUint32(4, 36 + dataSize, true);
        writeStr(8, "WAVE");
        writeStr(12, "fmt ");
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true); // PCM
        view.setUint16(22, 1, true); // mono
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * bytesPerSample, true);
        view.setUint16(32, bytesPerSample, true);
        view.setUint16(34, 16, true);
        writeStr(36, "data");
        view.setUint32(40, dataSize, true);
        for (let i = 0, offset = 44; i < samples.length; i++, offset += 2) {
            const s = Math.max(-1, Math.min(1, samples[i]));
            view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        }
        return new Blob([buf], { type: "audio/wav" });
    }

    async function blobToWav16k(blob) {
        const AC = window.AudioContext || window.webkitAudioContext;
        const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        const raw = await blob.arrayBuffer();
        const decodeCtx = new AC();
        let decoded;
        try {
            decoded = await decodeCtx.decodeAudioData(raw);
        } catch (err) {
            throw makeUserError("errVoiceGeneric");
        } finally {
            try {
                decodeCtx.close();
            } catch (e) {
                // ignore
            }
        }
        const duration = Math.max(0.05, Math.min(decoded.duration || 0, VOICE_MAX_MS / 1000 + 5));
        const targetLength = Math.max(1, Math.ceil(duration * VOICE_SAMPLE_RATE));
        const offline = new Offline(1, targetLength, VOICE_SAMPLE_RATE);
        // Downmix to mono at the recorded sample rate; the offline context
        // resamples it to 16 kHz, which is what the ASR model expects.
        const mono = offline.createBuffer(1, decoded.length, decoded.sampleRate);
        const dst = mono.getChannelData(0);
        const channels = Math.max(1, decoded.numberOfChannels);
        for (let c = 0; c < channels; c++) {
            const src = decoded.getChannelData(c);
            for (let i = 0; i < src.length; i++) dst[i] += src[i] / channels;
        }
        const source = offline.createBufferSource();
        source.buffer = mono;
        source.connect(offline.destination);
        source.start(0);
        const rendered = await offline.startRendering();
        const samples = rendered.getChannelData(0);
        let peak = 0;
        let sumSq = 0;
        for (let i = 0; i < samples.length; i++) {
            const v = samples[i];
            const a = Math.abs(v);
            if (a > peak) peak = a;
            sumSq += v * v;
        }
        const rms = samples.length ? Math.sqrt(sumSq / samples.length) : 0;
        return { blob: encodeWavPcm16(samples, VOICE_SAMPLE_RATE), peak, rms };
    }

    function makeAbortError() {
        const err = new Error("Aborted");
        err.name = "AbortError";
        return err;
    }

    async function asrFetch(path, options, signal) {
        // Free Hugging Face Space: retry once if it is waking up or briefly
        // unavailable (502/503/504 or a network hiccup).
        for (let attempt = 0; attempt < 2; attempt++) {
            if (attempt) await sleep(1000);
            if (signal && signal.aborted) throw makeAbortError();
            let res;
            try {
                res = await fetch(VOICE_ASR_URL + path, { ...(options || {}), signal });
            } catch (err) {
                if (err && err.name === "AbortError") throw err;
                continue;
            }
            if (res.status === 502 || res.status === 503 || res.status === 504) continue;
            if (!res.ok) throw makeUserError("errVoiceService");
            return res;
        }
        throw makeUserError("errVoiceService");
    }

    // Function indices of the Space's Gradio queue, resolved from /config once
    // per page load so UI changes in the Space don't silently break the call.
    let asrFunctions = null;

    async function resolveAsrFunctions(signal) {
        if (asrFunctions) return asrFunctions;
        const res = await asrFetch("/config", { method: "GET" }, signal);
        const cfg = await res.json();
        const deps = cfg && Array.isArray(cfg.dependencies) ? cfg.dependencies : [];
        const find = (name) => deps.findIndex((d) => d && d.api_name === name);
        const select = find("update_model_dropdown");
        const processFn = find("process_uploaded_file");
        if (select < 0 || processFn < 0) throw makeUserError("errVoiceService");
        asrFunctions = { select, process: processFn };
        return asrFunctions;
    }

    function parseSseBlock(block) {
        const dataLines = [];
        for (const line of String(block || "").split("\n")) {
            if (line.indexOf("data:") === 0) dataLines.push(line.slice(5).replace(/^ /, ""));
        }
        if (!dataLines.length) return null;
        try {
            return JSON.parse(dataLines.join("\n"));
        } catch (e) {
            return null;
        }
    }

    // Runs one function in the Space's Gradio queue and returns its output data.
    // The queue SSE stream stays open after completion, so it is cancelled as
    // soon as this call's process_completed event arrives.
    async function asrQueueCall(session, fnIndex, data, signal) {
        const local = new AbortController();
        let timedOut = false;
        const onAbort = () => {
            try {
                local.abort();
            } catch (e) {
                // ignore
            }
        };
        if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
        }
        const timer = setTimeout(() => {
            timedOut = true;
            onAbort();
        }, VOICE_QUEUE_TIMEOUT_MS);
        try {
            const joinRes = await asrFetch(
                "/gradio_api/queue/join",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ data, event_data: null, fn_index: fnIndex, trigger_id: null, session_hash: session }),
                },
                local.signal
            );
            const joinJson = await joinRes.json();
            const eventId = joinJson && typeof joinJson.event_id === "string" ? joinJson.event_id : "";
            if (!eventId) throw makeUserError("errVoiceService");

            const streamRes = await asrFetch(
                "/gradio_api/queue/data?session_hash=" + encodeURIComponent(session),
                { method: "GET", headers: { Accept: "text/event-stream" } },
                local.signal
            );
            if (!streamRes.body || typeof streamRes.body.getReader !== "function") throw makeUserError("errVoiceService");
            const reader = streamRes.body.getReader();
            const decoder = new TextDecoder("utf-8");
            let buffer = "";
            try {
                while (true) {
                    const chunk = await reader.read();
                    if (chunk.done) break;
                    buffer = (buffer + decoder.decode(chunk.value, { stream: true })).replace(/\r\n/g, "\n");
                    let sep;
                    while ((sep = buffer.indexOf("\n\n")) !== -1) {
                        const block = buffer.slice(0, sep);
                        buffer = buffer.slice(sep + 2);
                        const payload = parseSseBlock(block);
                        if (!payload || payload.msg !== "process_completed") continue;
                        if (payload.event_id && payload.event_id !== eventId) continue;
                        const output = payload.output || {};
                        if (payload.success === false || output.success === false) {
                            const rejected = makeUserError("errVoiceService");
                            rejected.asrRejected = true;
                            throw rejected;
                        }
                        return Array.isArray(output.data) ? output.data : [];
                    }
                }
            } finally {
                try {
                    reader.cancel();
                } catch (e) {
                    // ignore
                }
            }
            throw makeUserError("errVoiceService");
        } catch (err) {
            if (err && err.name === "AbortError") {
                if (timedOut) throw makeUserError("errVoiceService");
                throw err; // outer abort (user cancel or overall timeout)
            }
            throw err;
        } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener("abort", onAbort);
        }
    }

    function asrDropdownChoices(data) {
        const first = Array.isArray(data) ? data[0] : null;
        const choices = first && Array.isArray(first.choices) ? first.choices : null;
        if (!choices) return null;
        const out = [];
        for (const item of choices) {
            if (Array.isArray(item) && typeof item[1] === "string") out.push(item[1]);
            else if (item && typeof item === "object" && typeof item.value === "string") out.push(item.value);
            else if (typeof item === "string") out.push(item);
        }
        return out.length ? out : null;
    }

    function pickAsrModel(choices) {
        const list = Array.isArray(choices) ? choices.filter((c) => typeof c === "string" && c) : [];
        if (!list.length) return "";
        return (
            list.find((c) => c === VOICE_ASR_MODEL) ||
            list.find((c) => /parakeet-tdt-0\.6b-v3/i.test(c)) ||
            list.find((c) => /parakeet/i.test(c)) ||
            list[0]
        );
    }

    async function transcribeWithAsr(wavBlob, seq) {
        const ctrl = new AbortController();
        voice.abortCtrl = ctrl;
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            try {
                ctrl.abort();
            } catch (e) {
                // ignore
            }
        }, VOICE_TRANSCRIBE_TIMEOUT_MS);
        try {
            const form = new FormData();
            form.append("files", wavBlob, "request.wav");
            const upRes = await asrFetch("/gradio_api/upload", { method: "POST", body: form }, ctrl.signal);
            const upJson = await upRes.json();
            const serverPath = Array.isArray(upJson) && typeof upJson[0] === "string" ? upJson[0] : null;
            if (!serverPath) throw makeUserError("errVoiceService");

            const fns = await resolveAsrFunctions(ctrl.signal);
            const session = "djai-" + Math.random().toString(36).slice(2, 12);

            // The Space validates the model against the dropdown choices of the
            // current queue session, so select the language first in this session.
            const languages =
                state.lang === "ru"
                    ? [VOICE_ASR_LANGUAGE, "Russian", "English"]
                    : [VOICE_ASR_LANGUAGE, "English", "Russian"];
            let language = "";
            let choices = null;
            for (const candidate of languages) {
                try {
                    const out = await asrQueueCall(session, fns.select, [candidate], ctrl.signal);
                    const picked = asrDropdownChoices(out);
                    if (picked && picked.length) {
                        language = candidate;
                        choices = picked;
                        break;
                    }
                } catch (err) {
                    if (err && err.asrRejected) continue;
                    throw err;
                }
            }
            if (!language || !choices) throw makeUserError("errVoiceService");
            const model = pickAsrModel(choices);
            if (!model) throw makeUserError("errVoiceService");

            const data = await asrQueueCall(
                session,
                fns.process,
                [language, model, "en", "greedy_search", 4, "Yes", { path: serverPath, meta: { _type: "gradio.FileData" } }],
                ctrl.signal
            );
            return Array.isArray(data) && typeof data[0] === "string" ? data[0] : "";
        } catch (err) {
            if (err && err.name === "AbortError") {
                if (seq === voice.seq) throw makeUserError("errVoiceService");
                throw err; // cancelled by the user — ignored upstream
            }
            if (timedOut) throw makeUserError("errVoiceService");
            if (err && err.userKey) throw err;
            throw makeUserError("errVoiceService");
        } finally {
            clearTimeout(timer);
            if (voice.abortCtrl === ctrl) voice.abortCtrl = null;
        }
    }

    function insertVoiceText(text) {
        if (!els) return false;
        const clean = String(text || "").replace(/\s+/g, " ").trim();
        if (!clean) return false;
        const current = els.input.value;
        const separator = current && !/\s$/.test(current) && !/^[.,!?;:)]/.test(clean) ? " " : "";
        const room = MAX_INPUT - current.length - separator.length;
        if (room <= 0) return false;
        let addition = clean.slice(0, room);
        if (addition.length < clean.length) {
            const cut = addition.lastIndexOf(" ");
            if (cut > 0) addition = addition.slice(0, cut);
        }
        addition = addition.trim();
        if (!addition) return false;
        els.input.value = current + separator + addition;
        autoResizeInput();
        updateComposer();
        try {
            els.input.focus({ preventScroll: true });
            const end = els.input.value.length;
            els.input.setSelectionRange(end, end);
        } catch (e) {
            // focus/selection is best-effort
        }
        return true;
    }

    // -------------------------------------------------------------------------
    // Menu, open/close
    // -------------------------------------------------------------------------

    function renderMenu() {
        if (!els) return;
        els.menu.hidden = !state.menuOpen;
        els.menuBtn.setAttribute("aria-expanded", state.menuOpen ? "true" : "false");
        updateVoiceUI();
    }

    function toggleMenu(force) {
        state.menuOpen = typeof force === "boolean" ? force : !state.menuOpen;
        renderMenu();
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

    let lastOpenAt = 0;

    function openChat() {
        if (!els) return;
        lastOpenAt = Date.now();
        state.menuOpen = false;
        renderMenu();
        updatePanelMetrics();
        state.open = true;
        els.panel.hidden = false;
        renderHeader();
        renderMessages(true);
        renderSuggestions();
        updateComposer();
        renderVoiceUI();
        ensureSuggestions();
        autoResizeInput();
        setTimeout(() => {
            if (state.open && els) els.input.focus({ preventScroll: true });
        }, 50);
    }

    function closeChat() {
        if (!els) return;
        state.open = false;
        state.menuOpen = false;
        cancelVoiceInput(true);
        clearVoiceNotice();
        renderMenu();
        renderVoiceUI();
        els.panel.hidden = true;
        enhanceNativeDjButton();
    }

    // The playbar DJ icon is a two-step control:
    //   * panel closed -> open the chat (typing a request is always available);
    //   * panel already open -> ask DJ for another automatic pick without typing.
    // A double-click that opens the chat shouldn't skip straight to a new mix, so
    // clicks within OPEN_CLICK_GRACE_MS of opening only focus the composer.
    function onNativeDjIconClick() {
        if (!els) return;
        if (!state.open) {
            openChat();
            return;
        }
        if (Date.now() - lastOpenAt < OPEN_CLICK_GRACE_MS || state.busy) {
            els.input.focus({ preventScroll: true });
            return;
        }
        nextPick().catch((err) => console.error("[DJ AI Chat] next pick failed:", err));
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

    function setPendingStage(pending, stage) {
        pending.stage = stage;
        saveMessages();
        renderMessages(true);
    }

    // Asks DJ for another automatic pick without a typed request. Reuses the
    // regular busy lock, message log, Russian text relay and suggestion refresh
    // so the chat behaves exactly as if the user had asked for "something else".
    async function nextPick() {
        if (!els || state.busy || !state.open) return;

        // An auto-pick supersedes any dictation in progress.
        if (state.voice !== "idle") cancelVoiceInput(true);
        clearVoiceNotice();
        renderVoiceUI();

        state.busy = true;
        state.menuOpen = false;
        renderMenu();
        updateComposer();
        renderSuggestions();

        const pending = {
            id: uid(),
            role: "dj",
            status: "pending",
            stage: isDjActive() ? "next" : "startdj",
            auto: true,
            text: "",
            ts: Date.now(),
        };
        pushMessage(pending);
        renderMessages(true);

        try {
            const applied = await requestNextPick();
            let narrationText = applied.narration || "";
            let narrationLang = djVoiceLang(state.djVoice);
            if (narrationText && state.lang === "ru") {
                // Text relay: with the Russian interface, show DJ narration in Russian.
                const ruTr = await translateText(narrationText, "ru").catch(() => null);
                const ruNarration = ruTr && ruTr.text ? String(ruTr.text).trim() : "";
                if (ruNarration) {
                    narrationText = ruNarration;
                    narrationLang = "ru";
                }
            }
            pending.status = "done";
            pending.stage = null;
            pending.ts = Date.now();
            pending.text = narrationText;
            pending.lang = narrationText ? narrationLang : null;
            pending.track = applied.track || null;
            pending.generic = narrationText ? "narration" : applied.started ? "nextStarted" : "next";
            saveMessages();
            renderMessages(true);
            renderHeader();
            // Personalized suggestions follow the new segment.
            fetchSuggestions(true);
        } catch (err) {
            const key = err && err.userKey && ERROR_KEYS.has(err.userKey) ? err.userKey : "errNextNone";
            pending.status = "error";
            pending.stage = null;
            pending.errorKey = key;
            pending.ts = Date.now();
            saveMessages();
            renderMessages(true);
        } finally {
            state.busy = false;
            updateComposer();
            renderSuggestions();
            renderHeader();
            if (state.open && els) els.input.focus({ preventScroll: true });
        }
    }

    async function handleSend(rawText, options) {
        const opts = options || {};
        let raw = String(rawText == null ? "" : rawText).trim();
        if (!raw || state.busy || !els) return;
        if (raw.length > MAX_INPUT) raw = raw.slice(0, MAX_INPUT);

        // A sent request supersedes any dictation in progress.
        if (state.voice !== "idle") cancelVoiceInput(true);
        clearVoiceNotice();
        renderVoiceUI();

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
            // 1) Run translation and strict explicit-request detection in parallel.
            //    Only explicitly quoted titles or "play album ..." requests are
            //    started directly; every other request is translated and handed to
            //    DJ AI so it can choose the music itself.
            const [tr, direct] = await Promise.all([
                translationPromise,
                opts.alreadyEnglish ? Promise.resolve(null) : resolveDirectRequest(raw).catch(() => null),
            ]);

            if (direct && direct.type === "album" && direct.album && direct.album.uri) {
                const directAlbum = direct.album;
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
                fetchSuggestions(true);
                return;
            }

            if (direct && direct.type === "tracks" && Array.isArray(direct.tracks) && direct.tracks.length) {
                const directTracks = direct.tracks;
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
                fetchSuggestions(true);
                return;
            }

            // 2) Build the English prompt (full translation, no token splitting)
            //    and send it to DJ AI. If translation is unavailable, the raw
            //    request is sent as a fallback.
            const built = await buildPromptAndMeta(raw, tr, opts);
            const prompt = String(built.prompt || raw || "").trim().slice(0, PROMPT_MAX_LENGTH);
            if (!prompt) throw makeUserError("errGeneric");
            if (built.translated) {
                userMsg.srcLang = built.srcLang;
                userMsg.translated = built.translated;
                saveMessages();
                renderMessages(true);
            }

            let applied;
            if (canSendPromptSignal()) {
                const promptBefore = promptBaseline();
                setPendingStage(pending, "send");
                await sendPromptSignal(prompt);
                applied = await waitForPromptResult(promptBefore, APPLY_TIMEOUT_MS);
            } else if (!isDjActive()) {
                // DJ isn't active yet: try starting it with the prompt already attached.
                const promptBefore = promptBaseline();
                setPendingStage(pending, "startdj");
                const started = await startDjWithPromptSignal(prompt);
                if (started) {
                    setPendingStage(pending, "send");
                    applied = await waitForPromptResult(promptBefore, APPLY_TIMEOUT_MS);
                } else {
                    const useSignal = await ensureDjPromptSignal();
                    if (useSignal) {
                        // Re-snapshot right before sending: starting DJ may have
                        // already produced a fresh (unrelated) segment/request id.
                        const beforeNow = promptBaseline();
                        setPendingStage(pending, "send");
                        await sendPromptSignal(prompt);
                        applied = await waitForPromptResult(beforeNow, APPLY_TIMEOUT_MS);
                    } else {
                        // Legacy fallback for players that don't expose the prompt signal.
                        const baselineNow = snapshotPlayback();
                        setPendingStage(pending, "send");
                        const result = await sendDjRequest(prompt);
                        if (!result.ok) {
                            throw makeUserError(statusToErrorKey(result.status), { status: result.status, retryAfter: result.retryAfter });
                        }
                        setPendingStage(pending, "apply");
                        applied = await waitForDjApply(baselineNow, APPLY_TIMEOUT_MS);
                    }
                }
            } else {
                // DJ is active but this client doesn't expose the prompt signal.
                const baseline = snapshotPlayback();
                setPendingStage(pending, "send");
                const result = await sendDjRequest(prompt);
                if (!result.ok) {
                    throw makeUserError(statusToErrorKey(result.status), { status: result.status, retryAfter: result.retryAfter });
                }
                setPendingStage(pending, "apply");
                applied = await waitForDjApply(baseline, APPLY_TIMEOUT_MS);
            }

            if (!applied.applied) throw makeUserError("errTimeout");
            let narrationText = applied.narration || "";
            let narrationLang = djVoiceLang(state.djVoice);
            if (narrationText && state.lang === "ru") {
                // Text relay: with the Russian interface, show DJ narration in Russian.
                const ruTr = await translateText(narrationText, "ru").catch(() => null);
                const ruNarration = ruTr && ruTr.text ? String(ruTr.text).trim() : "";
                if (ruNarration) {
                    narrationText = ruNarration;
                    narrationLang = "ru";
                }
            }
            pending.status = "done";
            pending.stage = null;
            pending.ts = Date.now();
            pending.text = narrationText;
            pending.lang = narrationText ? narrationLang : null;
            pending.track = applied.track || null;
            pending.generic = narrationText ? "narration" : "applied";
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
        updateVoiceUI();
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

            const voiceBtn = target.closest('[data-act="dj-voice"]');
            if (voiceBtn) {
                setDjVoice(voiceBtn.dataset.voice);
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
            else if (act === "start-dj") nextPick().catch((err) => console.error("[DJ AI Chat] start DJ failed:", err));
            else if (act === "next-pick") nextPick().catch((err) => console.error("[DJ AI Chat] next pick failed:", err));
            else if (act === "refresh-suggest") fetchSuggestions(true);
            else if (act === "toggle-suggest") {
                state.suggestCollapsed = !state.suggestCollapsed;
                saveSettings();
                renderSuggestions();
            }
            else if (act === "voice") toggleVoiceInput();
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
                if (state.voice === "recording") {
                    // Enter finishes dictation; the user sends the transcript afterwards.
                    e.preventDefault();
                    finishVoiceRecording();
                    return;
                }
                if (state.voice !== "idle") {
                    // Mic permission / transcription is still in progress.
                    e.preventDefault();
                    return;
                }
                if (state.busy) return; // let the user keep typing while DJ is busy
                e.preventDefault();
                handleSend(els.input.value);
            } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (state.voice !== "idle") {
                    cancelVoiceInput(false);
                } else if (state.menuOpen) {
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
                if (state.voice !== "idle") {
                    cancelVoiceInput(false);
                } else if (state.menuOpen) {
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

    // Label of the playbar DJ icon: it opens the chat when the panel is closed,
    // and offers an automatic next pick while the chat is already open.
    function nativeDjButtonLabel() {
        if (!state.open) return { aria: t("nativeDjAria"), tip: t("nativeDjTooltip") };
        if (isDjActive()) return { aria: t("nativeDjNextAria"), tip: t("nativeDjNext") };
        return { aria: t("nativeDjStartAria"), tip: t("nativeDjStart") };
    }

    function enhanceNativeDjButton() {
        const btn = findNativeDjButton();
        if (!btn) return;
        // Spotify can rebuild the playbar; make sure the observer follows the bar
        // that currently hosts the DJ button.
        const bar = btn.closest(".main-nowPlayingBar-extraControls");
        if (bar) observeNativeDjBar(bar);
        const label = nativeDjButtonLabel();
        btn.setAttribute("data-djai-native", "true");
        btn.setAttribute("data-djai-action", state.open ? (isDjActive() ? "next" : "start") : "open");
        btn.setAttribute("aria-label", label.aria);
        btn.title = label.tip;
        const applyTip = () => {
            const tipLabel = nativeDjButtonLabel().tip;
            const tip = btn._tippy;
            if (!tip) return;
            try {
                if (typeof tip.setContent === "function") tip.setContent(tipLabel);
            } catch (e) {
                // tooltip content is cosmetic; ignore
            }
            // The native tooltip is rendered by React from a fixed element; update its
            // visible text as well so it explains the current action of the button.
            try {
                const popper = tip.popper;
                const node = popper && typeof popper.querySelector === "function" ? popper.querySelector("#hover-or-focus-tooltip") : null;
                if (node && node.textContent !== tipLabel) node.textContent = tipLabel;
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

    function observeNativeDjBar(bar) {
        if (!bar || bar === nativeDjObservedBar) return;
        if (nativeDjObserver) nativeDjObserver.disconnect();
        nativeDjObservedBar = bar;
        nativeDjObserver = new MutationObserver(() => enhanceNativeDjButton());
        nativeDjObserver.observe(bar, { childList: true, subtree: true });
    }

    function setupNativeDjButtonObserver() {
        const attach = () => {
            const bar = document.querySelector(".main-nowPlayingBar-extraControls");
            if (!bar) return false;
            observeNativeDjBar(bar);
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

    function isEventInsidePanel(e) {
        if (!els || !els.panel) return false;
        const path = typeof e.composedPath === "function" ? e.composedPath() : [];
        if (path.indexOf(els.panel) !== -1) return true;
        const target = e.target;
        if (target === els.host) return true;
        return !!(target instanceof Node && els.panel.contains(target));
    }

    function onDocumentClickCapture(e) {
        if (e.button !== undefined && e.button !== 0) return;

        // Native blue DJ icon in the playbar:
        //   closed chat -> open it; open chat -> next automatic pick.
        if (isNativeDjButton(e.target)) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            onNativeDjIconClick();
            return;
        }

        const hit = findDjNavTarget(e.target);
        if (hit) {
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

        // Clicking anywhere else in the app window closes the chat panel.
        if (state.open && !isEventInsidePanel(e)) closeChat();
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

        createChatUI();
        setupDjVoiceSync();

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
    }

    init().catch((err) => {
        console.error("[DJ AI Chat] init failed:", err);
    });
})();
