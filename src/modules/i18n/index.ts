export type Locale = "en" | "ru";
export type LocalePref = "auto" | Locale;

const en = {
  pluginTitle: "Profi Engineer",
  pluginTagline: "Personal engineering translator & live voice partner",
  tabChat: "Chat",
  tabPrompts: "Prompts",
  tabRoles: "Roles",
  tabGlossary: "Glossary",
  tablistAria: "Profi Engineer sections",
  callStart: "📞 Call",
  callEnd: "✕ End",
  historyTitle: "Profi Engineer dialog history",
  historyAria: "Dialog history",
  historySubthreads: "This chat's subthreads",
  historyProjectDialogs: "Project dialogs",
  historyNew: "+ New",
  historyEmpty: "No saved dialogs yet.",
  settingsTitle: "Profi Engineer Settings",
  settingsAria: "Profi Engineer settings",
  settingsLoading: "Loading settings…",
  settingsCloseAria: "Close settings",
  newDialogTitle: "New dialog (previous stays in history 🕒)",
  newDialogAria: "New dialog",
  liveConnected: "Connected",
  liveConnecting: "Connecting…",
  liveMuted: "🔇 Muted",
  liveMic: "🎙 Mic",
  liveStopScreen: "🖥 Stop screen",
  liveShareScreen: "🖥 Screen",
  liveYou: "You:",
  liveEngineer: "Engineer:",
  liveSending: "Sending…",
  liveSendLeft: "⚡ Send left",
  liveRestoreDraft: "↩ Restore my draft",
  liveLoadVariant: "↩ Load this draft",
  liveDraftInLeft: "Voice draft is in the left composer",

  // Starter screen
  draftSpotlightLabel: "Draft detected in the left composer",
  draftChars: "{count} chars",
  starterHeading: "Where shall we start?",
  starterSubtitle:
    "Click a button below, write in the box, or tap «📞 Call» — I'll read the left chat, pick the right specialist role, and craft a sharp prompt.",
  starterExplainLeft: "💡 Just explain the latest left reply",
  starterPickTerms: "✨ Pick craft terms for my next reply",
  starterVisualStyle: "🎨 Pick a visual style (3–4 options)",
  starterCritiqueDraft: "🧪 Critique my draft ruthlessly",
  starterCritiqueTask: "🧪 Critique this task ruthlessly",
  starterComposerPlaceholder: "Describe your idea in plain words, dictate by voice, or paste a screenshot…",

  // Quick bar & persona button
  personaBtnTitle: "Role passport, quality criteria, mastery level & profile",
  personaPinnedPrefix: "Pinned: ",
  personaAutoPrefix: "Auto: ",
  personaAutoLabel: "Role: Auto",

  // Persona Passport Popover
  passportTitle: "🎭 Role & Session Passport",
  passportRebuildTitle: "Rebuild operational rubric with {model}",
  passportBuilding: "✨ Building…",
  passportRebuild: "↻ Rebuild",
  masteryLevelLine: "📊 Level in «{domain}»:",
  masteryNovice: "Novice",
  masteryLearning: "Learning",
  masteryConfident: "Confident",
  masteryCount: "{mastered}/{total} mastered",
  masteryKnown: "Known: {terms}",
  passportBuildingShort: "building",
  passportCancel: "Cancel",
  passportEdit: "✎ Edit",
  passportEditCriteriaLabel: "Quality criteria (one per line)",
  passportEditFlagsLabel: "Red flags & risks (one per line)",
  passportEditTermsLabel: "Anchor craft terms (comma-separated)",
  passportSaveRubric: "Save role passport",
  rubricQualityCriteria: "✓ Quality criteria",
  rubricRedFlags: "⚠ Red flags",
  rubricCraftTerms: "🔑 Anchor terms",
  rubricContextSnapshot: "🧭 Left chat snapshot",
  rubricEmptyHint:
    "Rubric not compiled yet — click «↻ Rebuild» above so {model} prepares quality criteria and red flags.",
  rubricFastModelFallback: "the fast model",
  rubricLoadingHint: "✨ {model} is scanning the left chat and building an operational rubric…",
  rubricFastModelCap: "Fast model",
  rubricAutoHint: "Auto-matching is on — the scout will compile role, quality criteria, and red flags for this chat.",
  savedRolesHeading: "🗂 From roles catalog ({count})",
  savedRolesAll: "All roles →",
  profileLabel: "My profile:",
  profileUnset: "not set (configure once for all chats)",
  profileEditBtn: "⚙ Edit",
  pinRolePlaceholder: "Pin any profession (foreman, lawyer, gaffer…)",
  pinDomainPlaceholder: "Dictionary shelf (optional, e.g.: Renovation)",
  pinRoleBtn: "Pin role",
  resetAutoBtn: "Reset to Auto",

  // Roles Catalog Tab
  rolesSearchPlaceholder: "Search role, domain, or term…",
  rolesAddPlaceholder: "+ New profession (e.g.: Orchestrator Architect)",
  rolesAddDomainPlaceholder: "Domain (optional, e.g.: Engineering)",
  rolesAddBusy: "Creating…",
  rolesAddSubmit: "Compile & select",
  rolesAddedToast: "✨ Compiling passport for «{role}» and pinning to this chat…",
  rolesFilterAll: "All ({count})",
  rolesDefaultDomain: "General",
  rolesEmptyHeading: "Your roles catalog fills itself automatically",
  rolesEmptyBody:
    "Every time Profi Engineer compiles a new specialist passport (or you add one above), its quality criteria, red flags, and craft terms are saved here — ready to activate in any new chat in one click.",
  rolesNotFoundHeading: "Role not found",
  rolesNotFoundBody: "Type the profession name above to compile and save it to your catalog.",
  rolesSelectBusy: "Activating…",
  rolesActiveBadge: "✓ Active in this chat",
  rolesSelectBtn: "▶ Select for this chat",
  rolesCollapse: "▴ Collapse",
  rolesCriteria: "▾ Criteria",
  rolesDeleteTitle: "Delete role from catalog",
  rolesDeleteAria: "Delete role {role}",
  rolesConsolidateBtn: "🧬 Merge duplicates",
  rolesConsolidateBusy: "Merging…",
  rolesConsolidateMerged: "Merged {count} duplicate role(s) into stronger profiles.",
  rolesConsolidateClean: "All roles are already distinct — no duplicates found.",
  rolesAliasesLabel: "Merged phrasings: {aliases}",
  rolesEvolvedTitle: "Evolved {count}× with criteria merged from similar roles",

  // Glossary Tab
  glossarySearchPlaceholder: "Search term, meaning, or domain…",
  glossaryCopiedToast: "Copied: {phrase}",
  glossaryTermToast: "Term: {phrase}",
  glossaryInsertedToast: "✓ Added to left composer: {phrase}",
  glossaryInsertPrefix: "Use: {phrase}.",
  glossaryEmptyHeading: "Glossary is empty for now",
  glossaryEmptyBody:
    "It fills up automatically: as you talk with Profi Engineer, new craft terms are filed here by domain with plain meanings and actions.",
  glossaryNotFoundHeading: "Nothing found",
  glossaryNotFoundBody: "Try another query or switch to «All».",
  glossaryUseBtn: "→ Insert left",
  glossaryMasteredKnownTitle: "You know this term — the assistant won't over-explain it",
  glossaryMasteredLearnTitle: "Mark this term as already mastered",
  glossaryKnown: "✓ Known",
  glossaryLearning: "○ Learning",
  glossaryDeleteTitle: "Remove from glossary",
  glossaryDeleteAria: "Remove {term}",

  // Prompts Library Tab
  promptsSearchPlaceholder: "Search saved prompts…",
  promptsAddBtn: "+ Prompt",
  promptsAddFirstBtn: "+ Add first prompt",
  promptsTitlePlaceholder: "Title (e.g.: Code review without fluff)",
  promptsCategoryPlaceholder: "Category (optional)",
  promptsBodyPlaceholder: "Reusable prompt text…",
  promptsNotePlaceholder: "Short hint when to use it (optional)",
  promptsPinLabel: "Pin to top",
  promptsSaveSubmit: "Save prompt",
  promptsUpdateSubmit: "Update prompt",
  promptsSavedToast: "✓ Saved to Prompts: «{title}»",
  promptsUpdatedToast: "✓ Updated: «{title}»",
  promptsInsertedLeftToast: "✓ Inserted into left chat: «{title}»",
  promptsCopiedNoLeftToast: "No left chat open — copied «{title}»",
  promptsCopiedToast: "📋 Copied: «{title}»",
  promptsEmptyHeading: "No favorite prompts yet",
  promptsEmptyBody:
    "Keep your go-to prompts right at hand: add them yourself above, save from any Profi card (⭐), or ask the agent to save a prompt for you.",
  promptsBtnLeft: "← To left chat",
  promptsBtnProfi: "To Profi Engineer",
  promptsSending: "Sending…",
  promptsSendProfiCurrentTitle: "Send to current Profi Engineer chat (with history)",
  promptsSendProfiNewTitle: "Start Profi Engineer chat with this prompt",
  promptsMoreOptionsAria: "More send options for «{title}»",
  promptsMoreOptionsTitle: "More options (clean chat)",
  promptsMenuCleanChat: "To clean chat",
  promptsMenuCleanChatHint: "Starts a brand-new Profi Engineer dialog without old history",
  promptsMenuCopy: "Copy prompt text",
  promptsPinTitle: "Pin to top",
  promptsUnpinTitle: "Unpin",
  promptsAgentBadgeTitle: "Added by agent",
  promptsEditAria: "Edit prompt {title}",
  promptsDeleteTitle: "Delete prompt",
  promptsDeleteAria: "Delete prompt {title}",
  cardBtnSavePrompt: "Save to favorite prompts",
  cardSavedPromptToast: "⭐ Saved to «Prompts» tab",

  // Cards
  cardLoading: "Loading Profi Engineer card…",
  cardNotFound: "Card `{id}` not found.",
  cardNoMainComposer: "Main chat input not found — please copy the text manually.",
  cardSentLeft: "✓ Sent to main chat on the left",
  cardDraftBlocked: "Inserted into left composer (send blocked: {error})",
  cardInsertedLeft: "✓ Inserted into left composer",
  cardRestoredDraft: "↩ Restored previous left draft",
  cardTtsFailed: "Could not synthesize speech via Gemini TTS.",
  cardTermsOverload: "too many",
  cardTermsOptimal: "optimal",
  cardRecommended: "Recommended",
  cardStarterTag: "Starter",
  cardOpenFullTitle: "Open «{title}» full size",
  cardZoomAria: "Enlarge preview: {title}",
  cardZoomBtn: "🔍 Zoom",
  cardFullScreenBtn: "🔍 Full screen",
  cardBefore: "Before",
  cardAfter: "After",
  cardTtsLoading: "Synthesizing (Gemini 3.8 TTS)…",
  cardTtsPause: "❚❚ Pause",
  cardTtsPlay: "▶ Listen to explanation",
  cardPickOneTermHint: "Select at least one term above to assemble the prompt.",
  cardPromptText: "📄 Prompt text ({count} {unit})",
  cardLineOne: "line",
  cardLineFew: "lines",
  cardLineMany: "lines",
  cardCollapse: "▴ collapse",
  cardExpand: "▾ show",
  cardBtnInsertLeft: "→ Put in left input",
  cardBtnSendLeft: "⚡ Send left",
  cardGlossaryHeading: "📖 Terms from this reply",
  cardGlossaryEnriching: "✨ Enriching with {model}…",
  cardGlossaryAdded: "✨ +{count} new saved",
  cardGlossaryRepeatPill: "🔁 Review · {count}",
  cardGlossaryRepeatHead: "🔁 Already in glossary — quick review ({count})",
  cardGlossaryAllSaved: "📖 All {count} terms saved automatically to «📚 Glossary»",
  cardTabsAria: "Card sections",
  cardTabPrompt: "📄 Prompt ({count})",
  cardTabNewTerms: "✨ New words ({count})",
  cardTabLoadingTerms: "✨ Words…",
  cardTabRepeatTerms: "↺ Repeat ({count})",
  cardTermsEmptyLoading: "✨ Collecting new terms with {model}…",
  cardUndoDraft: "↩ Restore draft",
  cardLightboxPrev: "Previous option (←)",
  cardLightboxNext: "Next option (→)",
  cardLightboxClose: "Close ✕",
  cardLightboxSelected: "✓ Selected",
  cardLightboxPick: "✓ Choose this option",
  cardUseSolutionPrefix: "Use in the solution: {terms}.",
  cardKeyTermsSuffix: "Key terms: {terms}.",

  // Settings
  settingsSaved: "Saved",
  settingsLangHeading: "Language / Язык",
  settingsLangHint: "Interface language for tabs, cards, glossary, and settings. The assistant itself always replies in the language you write in.",
  settingsLangAuto: "Auto",
  settingsLangEn: "English",
  settingsLangRu: "Русский",
  settingsSec1Title: "1. Text assistant (right sidebar chat)",
  settingsSec1Hint:
    "Synced with BB's active model by default. Pick a custom starter model for Profi Engineer below if you want a separate one.",
  settingsLoadingModels: "Loading BB model catalog…",
  settingsSyncBtn: "Sync with BB",
  settingsSyncedPill: "Synced with BB",
  settingsSec2Title: "2. Fast background model (role brief + glossary)",
  settingsSec2Hint:
    "A separate fast model (e.g. Gemini 4 Hydrogen or DeepSeek Flash on low reasoning) runs in two loops: pre-warms the specialist role passport when you open the sidebar and extracts deduplicated glossary terms after each card.",
  settingsDisableFast: "Disable (use main model)",
  settingsDisabledFastPill: "Off · pick a model above to enable",
  settingsSec3Title: "3. My profile (shared across all chats & domains)",
  settingsSec3Hint:
    "Briefly describe who you are, how you want explanations structured, and what matters most — injected into every session alongside your Glossary mastery map.",
  settingsProfilePlaceholder:
    "E.g.: Founder, non-programmer. Lead with core point and risks, then 2–3 clear options. Verified facts only, no fluff.",
  settingsSaveProfile: "Save profile",
  settingsInsertTemplate: "Insert template",
  settingsProfileTemplate:
    "Founder, non-programmer. Explain in plain language: lead with the main point and risks, then give 2–3 clear options. Rely only on verified facts, no fluff or unexplained jargon.",
  settingsSec4Title: "4. Live voice call & audio (Google Gemini Live + 3.8 TTS)",
  settingsSec4Hint: "For calls, the server mints a short-lived ephemeral token — your API key never leaves the server.",
  settingsKeyCatalogLabel: "Key from Env Catalog",
  settingsKeyManualOption: "Enter key manually",
  settingsKeyManualLabel: "Gemini API key (manual)",
  settingsKeySavedPlaceholder: "•••••••• (saved, enter a new key to replace)",
  settingsKeyInputPlaceholder: "AIza… or AQ…",
  settingsSaveBtn: "Save",
  settingsClearBtn: "Clear",
  settingsKeyActive: "✓ Key active · source: {source}",
  settingsKeyMissing: "✕ No key configured — live voice calls and card audio cannot start",
  settingsLiveModelLabel: "Live voice model",
  settingsVoiceLabel: "Google voice",
  settingsSec5Title: "5. Behavior & context",
  settingsAutoOpenNewThread: "Automatically open Profi Engineer on the New Thread screen",
  settingsSendModeLabel: "Sending during a voice call",
  settingsSendModeDraft: "Put into the left composer first (I'll review manually)",
  settingsSendModeSend: "Send straight to the main agent when I say go",
  settingsCtxLimitLabel: "Main chat read depth",
  settingsCtx5: "Last 5 messages",
  settingsCtx12: "Last 12 messages (default)",
  settingsCtx25: "Last 25 messages",
  settingsCtx50: "Last 50 messages",
  settingsCtx100: "All messages on page (up to 100)",
  liveModel38Rec: "Gemini 3.8 Live (recommended)",
  liveModel4: "Gemini 4 Live",
  liveModel38Think: "Gemini 3.8 Live · Thinking",
  liveModel25: "Gemini 2.5 Flash Native Audio",
  voiceCharon: "Charon — calm male (recommended)",
  voiceFenrir: "Fenrir — deep confident male",
  voicePuck: "Puck — lively energetic male",
  voiceKore: "Kore — clear female",
  voiceAoede: "Aoede — soft female",
  sendMenuToEngineerLabel: "To Engineer",
  sendMenuToEngineerDesc: "Send draft to Profi Engineer on the right",
  plusMenuOpenEngineerLabel: "Profi Engineer",
  plusMenuOpenEngineerDesc: "Open Profi Engineer & past chats in the right sidebar",
  composerOpenProfiTitle: "Open Profi Engineer",
  composerOpenProfiActiveTitle: "Open active Profi Engineer chat",
  overlayCloseLabel: "Hide",
  overlayCloseAria: "Close Profi Engineer panel",

  // Copilot ("Nearby") modes, Watch hints & Settings observer picker
  "copilot.mode.off": "Off",
  "copilot.mode.watch": "Watch",
  "copilot.mode.lead": "Lead",
  "copilot.mode.label": "Nearby mode",
  "copilot.mode.hint.off": "Quiet — only responds when you ask",
  "copilot.mode.hint.watch": "Silently observes the main thread and warns about real risks or mistakes",
  "copilot.mode.hint.lead": "Coordinates stages, checks, and next steps with your confirmation",
  "copilot.hint.kind.risk": "Risk",
  "copilot.hint.kind.correction": "Correction",
  "copilot.hint.kind.tip": "Tip",
  "copilot.watch.insert": "Insert",
  "copilot.watch.discuss": "Discuss on right",
  "copilot.watch.dismiss": "Dismiss",
  "copilot.watch.checkBeforeSend": "Check before sending",
  "copilot.watch.checking": "Checking…",
  "copilot.watch.emptyDraft": "Type a draft first",
  "copilot.watch.noIssues": "Looks good — no issues found",
  "copilot.watch.noFastModel": "Choose a fast observer model in Settings",
  "copilot.watch.error": "Could not check draft: {error}",
  "settings.copilotModelTitle": "2b. Observer model («Nearby» Watch mode)",
  "settings.copilotModelDesc":
    "Optional fast model for Watch-mode checks on thread replies and drafts before sending. Inherits the fast background model above when unset.",
  "settings.copilotModelInherit": "Inherit fast background model",

  // Copilot Lead cycle stages, routes, proposal card & return summary
  "copilot.lead.stage.explore": "Explore",
  "copilot.lead.stage.plan": "Plan",
  "copilot.lead.stage.improve": "Improve",
  "copilot.lead.stage.implement": "Implement",
  "copilot.lead.stage.verify": "Verify",
  "copilot.lead.stage.commit": "Commit",
  "copilot.lead.route.self": "Right chat",
  "copilot.lead.route.left-thread": "Left chat",
  "copilot.lead.route.new-thread": "New thread",
  "copilot.lead.route.handoff": "Plan handoff",
  "copilot.lead.proposalTitle": "Proposed next step",
  "copilot.lead.reasonLabel": "Why this step",
  "copilot.lead.promptLabel": "Task prompt",
  "copilot.lead.planLabel": "Plan file",
  "copilot.lead.confirm": "Confirm & launch",
  "copilot.lead.confirming": "Launching…",
  "copilot.lead.cancel": "Cancel",
  "copilot.lead.status.pending": "Waiting for confirmation",
  "copilot.lead.status.launching": "Launching…",
  "copilot.lead.status.running": "Running…",
  "copilot.lead.status.completed": "Completed",
  "copilot.lead.status.failed": "Failed",
  "copilot.lead.status.rejected": "Cancelled",
  "copilot.lead.handoffUnavailable": "Plan handoff is unavailable (aif-chat plugin not connected)",
  "copilot.lead.progressLabel": "Lead cycle progress",
  "copilot.lead.summary.done": "What was done",
  "copilot.lead.summary.unverified": "What is unverified",
  "copilot.lead.summary.decision": "Decision needed",
} as const;

export type I18nKey = keyof typeof en;

const ru: Record<I18nKey, string> = {
  pluginTitle: "Профи Инженер",
  pluginTagline: "Личный инженер-переводчик и голосовой звонок",
  tabChat: "Чат",
  tabPrompts: "Промпты",
  tabRoles: "Роли",
  tabGlossary: "Словарь",
  tablistAria: "Разделы Профи Инженера",
  callStart: "📞 Позвонить",
  callEnd: "✕ Завершить",
  historyTitle: "История диалогов Профи Инженера",
  historyAria: "История диалогов",
  historySubthreads: "Сабтреды этого чата",
  historyProjectDialogs: "Диалоги проекта",
  historyNew: "+ Новый",
  historyEmpty: "Пока нет сохранённых диалогов.",
  settingsTitle: "Настройки Профи Инженера",
  settingsAria: "Настройки Профи Инженера",
  settingsLoading: "Загрузка настроек…",
  settingsCloseAria: "Закрыть настройки",
  newDialogTitle: "Новый диалог (предыдущий сохранится в истории 🕒)",
  newDialogAria: "Новый диалог",
  liveConnected: "На связи",
  liveConnecting: "Подключение…",
  liveMuted: "🔇 Без звука",
  liveMic: "🎙 Микр.",
  liveStopScreen: "🖥 Стоп экран",
  liveShareScreen: "🖥 Экран",
  liveYou: "Вы:",
  liveEngineer: "Инженер:",
  liveSending: "Отправляю…",
  liveSendLeft: "⚡ Отправить слева",
  liveRestoreDraft: "↩ Вернуть мой черновик",
  liveLoadVariant: "↩ Подставить этот вариант",
  liveDraftInLeft: "Голосовой черновик в поле слева",

  draftSpotlightLabel: "Вижу ваш черновик в поле слева",
  draftChars: "{count} симв.",
  starterHeading: "С чего начнём?",
  starterSubtitle:
    "Нажмите кнопку ниже, напишите в поле внизу или нажмите «📞 Позвонить» — я прочитаю чат слева, подберу нужную роль и соберу точный промпт.",
  starterExplainLeft: "💡 Просто объяснить последний ответ слева",
  starterPickTerms: "✨ Подобрать термины для следующего ответа",
  starterVisualStyle: "🎨 Выбрать визуальный стиль (3–4 варианта)",
  starterCritiqueDraft: "🧪 Проверить мой черновик как жёсткий критик",
  starterCritiqueTask: "🧪 Проверить задачу как жёсткий критик",
  starterComposerPlaceholder: "Опишите идею своими словами, надиктуйте голосом или вставьте скриншот…",

  personaBtnTitle: "Паспорт амплуа, критерии качества, уровень знаний и профиль",
  personaPinnedPrefix: "Закреплено: ",
  personaAutoPrefix: "Авто: ",
  personaAutoLabel: "Амплуа: Авто",

  passportTitle: "🎭 Паспорт амплуа и сессии",
  passportRebuildTitle: "Пересобрать рабочую рубрику через {model}",
  passportBuilding: "✨ Собираю…",
  passportRebuild: "↻ Пересобрать",
  masteryLevelLine: "📊 Уровень в «{domain}»:",
  masteryNovice: "Новичок",
  masteryLearning: "Осваиваю",
  masteryConfident: "Уверенно",
  masteryCount: "{mastered}/{total} освоено",
  masteryKnown: "Знаю: {terms}",
  passportBuildingShort: "сборка",
  passportCancel: "Отмена",
  passportEdit: "✎ Править",
  passportEditCriteriaLabel: "Критерии качества (по одному в строке)",
  passportEditFlagsLabel: "Красные флаги и риски (по одному в строке)",
  passportEditTermsLabel: "Опорные термины (через запятую)",
  passportSaveRubric: "Сохранить паспорт роли",
  rubricQualityCriteria: "✓ Критерии качества",
  rubricRedFlags: "⚠ Красные флаги",
  rubricCraftTerms: "🔑 Опорные термины",
  rubricContextSnapshot: "🧭 Срез левого чата",
  rubricEmptyHint:
    "Рубрика ещё не собрана — нажмите «↻ Пересобрать» выше, чтобы {model} подготовила критерии и красные флаги.",
  rubricFastModelFallback: "быстрая модель",
  rubricLoadingHint: "✨ {model} изучает переписку слева и собирает рабочую рубрику…",
  rubricFastModelCap: "Быстрая модель",
  rubricAutoHint:
    "Автоподбор включён — разведчик соберёт роль, критерии качества и красные флаги по теме чата.",
  savedRolesHeading: "🗂 Из каталога ролей ({count})",
  savedRolesAll: "Все роли →",
  profileLabel: "Мой профиль:",
  profileUnset: "не задан (настройте один раз для всех чатов)",
  profileEditBtn: "⚙ Изменить",
  pinRolePlaceholder: "Закрепить любую профессию (прораб, юрист, гаффер…)",
  pinDomainPlaceholder: "Полка словаря (необязательно, например: Ремонт)",
  pinRoleBtn: "Закрепить роль",
  resetAutoBtn: "Вернуть Авто",

  rolesSearchPlaceholder: "Поиск роли, области или термина…",
  rolesAddPlaceholder: "+ Новая профессия (например: Архитектор оркестраторов)",
  rolesAddDomainPlaceholder: "Область (необязательно, например: Разработка)",
  rolesAddBusy: "Создаю…",
  rolesAddSubmit: "Собрать и выбрать",
  rolesAddedToast: "✨ Собираю паспорт для «{role}» и закрепляю в этом чате…",
  rolesFilterAll: "Все ({count})",
  rolesDefaultDomain: "Общее",
  rolesEmptyHeading: "Каталог ролей наполняется сам",
  rolesEmptyBody:
    "Каждый раз, когда «Профи Инженер» собирает паспорт новой профессии (или вы добавляете её выше), её критерии качества, красные флаги и термины сохраняются здесь — и вы можете выбрать любую роль для нового чата в один клик.",
  rolesNotFoundHeading: "Роль не найдена",
  rolesNotFoundBody: "Введите название выше, чтобы собрать и сохранить её в каталог.",
  rolesSelectBusy: "Подключаю…",
  rolesActiveBadge: "✓ Активна в этом чате",
  rolesSelectBtn: "▶ Выбрать для этого чата",
  rolesCollapse: "▴ Свернуть",
  rolesCriteria: "▾ Критерии",
  rolesDeleteTitle: "Удалить роль из каталога",
  rolesDeleteAria: "Удалить роль {role}",
  rolesConsolidateBtn: "🧬 Склеить дубли",
  rolesConsolidateBusy: "Склеиваю…",
  rolesConsolidateMerged: "Объединено дублей: {count} — роли усилены новыми критериями.",
  rolesConsolidateClean: "Дублей не найдено — все роли уникальны.",
  rolesAliasesLabel: "Объединено из: {aliases}",
  rolesEvolvedTitle: "Роль усилилась ×{count} за счёт скрещивания критериев",

  glossarySearchPlaceholder: "Поиск термина, смысла или области…",
  glossaryCopiedToast: "Скопировано: {phrase}",
  glossaryTermToast: "Термин: {phrase}",
  glossaryInsertedToast: "✓ Добавлено слева: {phrase}",
  glossaryInsertPrefix: "Используй: {phrase}.",
  glossaryEmptyHeading: "Словарь пока пуст",
  glossaryEmptyBody:
    "Он наполняется автоматически: по мере общения с Профи Инженером новые профессиональные термины сами раскладываются здесь по областям с понятным смыслом и действием.",
  glossaryNotFoundHeading: "Ничего не найдено",
  glossaryNotFoundBody: "Попробуйте другой запрос или выберите вкладку «Все».",
  glossaryUseBtn: "→ В промпт слева",
  glossaryMasteredKnownTitle: "Вы знаете этот термин — помощник не будет его разжёвывать",
  glossaryMasteredLearnTitle: "Отметить, что вы уже уверенно знаете этот термин",
  glossaryKnown: "✓ Знаю",
  glossaryLearning: "○ Изучаю",
  glossaryDeleteTitle: "Удалить из словаря",
  glossaryDeleteAria: "Удалить {term}",

  promptsSearchPlaceholder: "Поиск по названию, тексту или категории…",
  promptsAddBtn: "+ Промпт",
  promptsAddFirstBtn: "+ Добавить первый промпт",
  promptsTitlePlaceholder: "Название (например: Жёсткий аудит кода)",
  promptsCategoryPlaceholder: "Категория (необязательно)",
  promptsBodyPlaceholder: "Текст избранного промпта…",
  promptsNotePlaceholder: "Короткая заметка, когда применять (необязательно)",
  promptsPinLabel: "Закрепить сверху",
  promptsSaveSubmit: "Сохранить промпт",
  promptsUpdateSubmit: "Сохранить изменения",
  promptsSavedToast: "✓ Сохранено во вкладку «Промпты»: «{title}»",
  promptsUpdatedToast: "✓ Обновлено: «{title}»",
  promptsInsertedLeftToast: "✓ Подставлено в левый чат: «{title}»",
  promptsCopiedNoLeftToast: "Левый чат не открыт — скопировано «{title}»",
  promptsCopiedToast: "📋 Скопировано: «{title}»",
  promptsEmptyHeading: "Избранных промптов пока нет",
  promptsEmptyBody:
    "Держите любимые промпты под рукой: добавляйте вручную кнопкой выше, сохраняйте из карточек (⭐) или просто попросите агента добавить промпт в избранное.",
  promptsBtnLeft: "← В левый чат",
  promptsBtnProfi: "К Профи-инженеру",
  promptsSending: "Отправляю…",
  promptsSendProfiCurrentTitle: "Отправить в текущий чат Профи-инженера (с историей или в новый, если чата ещё нет)",
  promptsSendProfiNewTitle: "Начать чат Профи-инженера с этим промптом",
  promptsMoreOptionsAria: "Дополнительные варианты для «{title}»",
  promptsMoreOptionsTitle: "Другие варианты отправки (в чистый чат)",
  promptsMenuCleanChat: "В чистый чат",
  promptsMenuCleanChatHint: "Обязательно откроет новый пустой чат Профи-инженера без старой истории",
  promptsMenuCopy: "Скопировать текст",
  promptsPinTitle: "Закрепить сверху",
  promptsUnpinTitle: "Открепить",
  promptsAgentBadgeTitle: "Добавлено агентом",
  promptsEditAria: "Редактировать промпт {title}",
  promptsDeleteTitle: "Удалить промпт",
  promptsDeleteAria: "Удалить промпт {title}",
  cardBtnSavePrompt: "Сохранить в избранные промпты",
  cardSavedPromptToast: "⭐ Сохранено во вкладку «Промпты»",

  cardLoading: "Загрузка карточки Профи Инженера…",
  cardNotFound: "Карточка `{id}` не найдена.",
  cardNoMainComposer: "Не найдено поле ввода основного чата — скопируйте текст вручную.",
  cardSentLeft: "✓ Отправлено в основной чат слева",
  cardDraftBlocked: "Подставлено в поле ввода (отправка заблокирована: {error})",
  cardInsertedLeft: "✓ Подставлено в поле ввода слева",
  cardRestoredDraft: "↩ Вернули прежний черновик слева",
  cardTtsFailed: "Не удалось озвучить через Gemini TTS.",
  cardTermsOverload: "пережарка",
  cardTermsOptimal: "оптимум",
  cardRecommended: "Рекомендую",
  cardStarterTag: "На старт",
  cardOpenFullTitle: "Открыть «{title}» в полном размере",
  cardZoomAria: "Увеличить превью: {title}",
  cardZoomBtn: "🔍 Увеличить",
  cardFullScreenBtn: "🔍 На весь экран",
  cardBefore: "Было",
  cardAfter: "Стало",
  cardTtsLoading: "Озвучиваю (Gemini 3.8 TTS)…",
  cardTtsPause: "❚❚ Пауза",
  cardTtsPlay: "▶ Послушать объяснение",
  cardPickOneTermHint: "Отметьте хотя бы один термин выше, чтобы собрать промпт.",
  cardPromptText: "📄 Текст промпта ({count} {unit})",
  cardLineOne: "строка",
  cardLineFew: "строки",
  cardLineMany: "строк",
  cardCollapse: "▴ свернуть",
  cardExpand: "▾ показать",
  cardBtnInsertLeft: "→ В поле ввода слева",
  cardBtnSendLeft: "⚡ Отправить слева",
  cardGlossaryHeading: "📖 Словарь этого ответа",
  cardGlossaryEnriching: "✨ Добирает {model}…",
  cardGlossaryAdded: "✨ +{count} новых в базу",
  cardGlossaryRepeatPill: "🔁 Повторение · {count}",
  cardGlossaryRepeatHead: "🔁 Уже в словаре — для повторения ({count})",
  cardGlossaryAllSaved: "📖 Все термины ({count}) автоматически сохранены во вкладку «📚 Словарь»",
  cardTabsAria: "Разделы карточки",
  cardTabPrompt: "📄 Промпт ({count})",
  cardTabNewTerms: "✨ Новые слова ({count})",
  cardTabLoadingTerms: "✨ Слова…",
  cardTabRepeatTerms: "↺ Повторные ({count})",
  cardTermsEmptyLoading: "✨ Добирает новые слова ({model})…",
  cardUndoDraft: "↩ Вернуть черновик",
  cardLightboxPrev: "Предыдущий вариант (←)",
  cardLightboxNext: "Следующий вариант (→)",
  cardLightboxClose: "Закрыть ✕",
  cardLightboxSelected: "✓ Уже выбран",
  cardLightboxPick: "✓ Выбрать этот вариант",
  cardUseSolutionPrefix: "Используй в решении: {terms}.",
  cardKeyTermsSuffix: "Ключевые термины: {terms}.",

  settingsSaved: "Сохранено",
  settingsLangHeading: "Язык интерфейса / Language",
  settingsLangHint:
    "Язык вкладок, карточек, словаря и настроек. Сам помощник в чате всегда отвечает на том языке, на котором вы пишете.",
  settingsLangAuto: "Авто",
  settingsLangEn: "English",
  settingsLangRu: "Русский",
  settingsSec1Title: "1. Текстовый помощник (правый чат)",
  settingsSec1Hint:
    "По умолчанию синхронизируется с моделью BB. Кликните по пикеру ниже, чтобы задать свою стартовую модель для Профи Инженера.",
  settingsLoadingModels: "Загрузка каталога моделей BB…",
  settingsSyncBtn: "Синхронизировать с BB",
  settingsSyncedPill: "Синхронизировано с BB",
  settingsSec2Title: "2. Быстрая фоновая модель (бриф роли + словарь)",
  settingsSec2Hint:
    "Отдельная быстрая модель (например, Gemini 4 Hydrogen или DeepSeek Flash на низком уровне) работает в двух контурах: заранее собирает паспорт роли (критерии качества, красные флаги, срез чата) при открытии панели и после ответа добирает словарь без дублей.",
  settingsDisableFast: "Отключить (писать основной моделью)",
  settingsDisabledFastPill: "Выключено · выберите модель выше, чтобы включить",
  settingsSec3Title: "3. Мой профиль (для всех чатов и областей)",
  settingsSec3Hint:
    "Кратко опишите, кто вы, как с вами говорить и что критично — этот блок подклеивается в каждую сессию вместе с картой вашего уровня из «📚 Словаря».",
  settingsProfilePlaceholder:
    "Например: Предприниматель, не программист. Сначала суть и риски, потом варианты. Только проверенные факты без воды и угадываний.",
  settingsSaveProfile: "Сохранить профиль",
  settingsInsertTemplate: "Подставить шаблон",
  settingsProfileTemplate:
    "Предприниматель, не программист. Объясняй простыми словами: сначала суть и риски, затем 2–3 понятных варианта. Опирайся только на проверенные факты, без воды и лишнего жаргона.",
  settingsSec4Title: "4. Живой звонок и озвучка (Google Gemini Live + 3.8 TTS)",
  settingsSec4Hint:
    "Для звонка сервер выдаёт одноразовый токен — сам API-ключ никогда не передаётся в браузер.",
  settingsKeyCatalogLabel: "Ключ из Env Catalog",
  settingsKeyManualOption: "Ввести ключ вручную",
  settingsKeyManualLabel: "Gemini API ключ вручную",
  settingsKeySavedPlaceholder: "•••••••• (сохранён, введите для замены)",
  settingsKeyInputPlaceholder: "AIza… или AQ…",
  settingsSaveBtn: "Сохранить",
  settingsClearBtn: "Очистить",
  settingsKeyActive: "✓ Ключ активен · источник: {source}",
  settingsKeyMissing: "✕ Ключ не задан — звонок и озвучка карточек не смогут запуститься",
  settingsLiveModelLabel: "Модель живого звонка",
  settingsVoiceLabel: "Голос Google",
  settingsSec5Title: "5. Поведение и контекст",
  settingsAutoOpenNewThread: "Автоматически открывать Профи Инженера на экране «Новый тред»",
  settingsSendModeLabel: "Отправка во время звонка",
  settingsSendModeDraft: "Сначала класть в поле ввода слева (проверю руками)",
  settingsSendModeSend: "Сразу отправлять агенту после моего «поехали»",
  settingsCtxLimitLabel: "Глубина чтения основного чата",
  settingsCtx5: "5 последних сообщений",
  settingsCtx12: "12 последних сообщений (по умолчанию)",
  settingsCtx25: "25 последних сообщений",
  settingsCtx50: "50 последних сообщений",
  settingsCtx100: "Все сообщения со страницы (до 100)",
  liveModel38Rec: "Gemini 3.8 Live (рекомендуется)",
  liveModel4: "Gemini 4 Live",
  liveModel38Think: "Gemini 3.8 Live · Thinking",
  liveModel25: "Gemini 2.5 Flash Native Audio",
  voiceCharon: "Charon — спокойный мужской (рекомендуется)",
  voiceFenrir: "Fenrir — глубокий уверенный мужской",
  voicePuck: "Puck — живой энергичный мужской",
  voiceKore: "Kore — чёткий женский",
  voiceAoede: "Aoede — мягкий женский",
  sendMenuToEngineerLabel: "Инженеру",
  sendMenuToEngineerDesc: "Отправить черновик Профи Инженеру справа",
  plusMenuOpenEngineerLabel: "Профи Инженер",
  plusMenuOpenEngineerDesc: "Открыть Профи Инженера и прошлые чаты в правом сайдбаре",
  composerOpenProfiTitle: "Открыть Профи Инженера",
  composerOpenProfiActiveTitle: "Открыть чат Профи Инженера (есть активный диалог)",
  overlayCloseLabel: "Свернуть",
  overlayCloseAria: "Закрыть панель Профи Инженера",

  "copilot.mode.off": "Выкл",
  "copilot.mode.watch": "Слежу",
  "copilot.mode.lead": "Веду",
  "copilot.mode.label": "Режим «Рядом»",
  "copilot.mode.hint.off": "Тихо — отвечает только по вашему запросу",
  "copilot.mode.hint.watch": "Тихо следит за основным чатом и предупреждает о реальных рисках и ошибках",
  "copilot.mode.hint.lead": "Ведёт по этапам, проверкам и следующим шагам с вашим подтверждением",
  "copilot.hint.kind.risk": "Риск",
  "copilot.hint.kind.correction": "Поправка",
  "copilot.hint.kind.tip": "Совет",
  "copilot.watch.insert": "Вставить",
  "copilot.watch.discuss": "Обсудить справа",
  "copilot.watch.dismiss": "Скрыть",
  "copilot.watch.checkBeforeSend": "Проверить перед отправкой",
  "copilot.watch.checking": "Проверяю…",
  "copilot.watch.emptyDraft": "Сначала напишите черновик",
  "copilot.watch.noIssues": "Всё хорошо — замечаний нет",
  "copilot.watch.noFastModel": "Выберите быструю модель наблюдателя в Настройках",
  "copilot.watch.error": "Не удалось проверить черновик: {error}",
  "settings.copilotModelTitle": "2б. Модель наблюдателя (режим «Рядом» — Слежу)",
  "settings.copilotModelDesc":
    "Необязательная быстрая модель для проверок в режиме «Слежу» после ответов и перед отправкой черновика. Если не задана, используется быстрая фоновая модель выше.",
  "settings.copilotModelInherit": "Как у фоновой модели выше",

  "copilot.lead.stage.explore": "Изучение",
  "copilot.lead.stage.plan": "План",
  "copilot.lead.stage.improve": "Улучшение",
  "copilot.lead.stage.implement": "Реализация",
  "copilot.lead.stage.verify": "Проверка",
  "copilot.lead.stage.commit": "Фиксация",
  "copilot.lead.route.self": "Правый чат",
  "copilot.lead.route.left-thread": "Левый чат",
  "copilot.lead.route.new-thread": "Новый тред",
  "copilot.lead.route.handoff": "Передача плана",
  "copilot.lead.proposalTitle": "Предложенный следующий шаг",
  "copilot.lead.reasonLabel": "Зачем этот шаг",
  "copilot.lead.promptLabel": "Задание",
  "copilot.lead.planLabel": "Файл плана",
  "copilot.lead.confirm": "Подтвердить и запустить",
  "copilot.lead.confirming": "Запускаю…",
  "copilot.lead.cancel": "Отмена",
  "copilot.lead.status.pending": "Ждёт подтверждения",
  "copilot.lead.status.launching": "Запускаю…",
  "copilot.lead.status.running": "Выполняется…",
  "copilot.lead.status.completed": "Завершено",
  "copilot.lead.status.failed": "Ошибка",
  "copilot.lead.status.rejected": "Отменено",
  "copilot.lead.handoffUnavailable": "Передача плана недоступна (плагин aif-chat не подключён)",
  "copilot.lead.progressLabel": "Этапы цикла «Веду»",
  "copilot.lead.summary.done": "Что сделано",
  "copilot.lead.summary.unverified": "Что не проверено",
  "copilot.lead.summary.decision": "Какое решение нужно",
};

const UI_LOCALE_CACHE_KEY = "profi-engineer:ui-locale:v1";

export function readCachedLocalePref(): LocalePref | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(UI_LOCALE_CACHE_KEY);
    if (raw === "ru" || raw === "en" || raw === "auto") return raw;
  } catch {
    // Ignore storage read errors in restricted contexts
  }
  return null;
}

export function writeCachedLocalePref(pref?: LocalePref | string | null): void {
  if (typeof window === "undefined") return;
  if (pref !== "ru" && pref !== "en" && pref !== "auto") return;
  try {
    window.localStorage.setItem(UI_LOCALE_CACHE_KEY, pref);
  } catch {
    // Ignore storage write errors
  }
}

function detectRussianBbDom(): boolean {
  if (typeof document === "undefined") return false;
  try {
    // BB's index.html keeps <html lang="en"> even when BB's own UI language is Russian.
    // Check known BB chrome aria-labels/buttons to detect an active Russian BB interface.
    if (
      document.querySelector(
        '[aria-label*="Действия с тредом"], [aria-label*="Показать панель"], [aria-label*="Скрыть правую панель"], [aria-label*="Настройки"]',
      )
    ) {
      return true;
    }
    const navButtons = document.querySelectorAll("nav button, aside button, header button");
    for (let i = 0; i < Math.min(navButtons.length, 24); i++) {
      const txt = navButtons[i]?.textContent?.trim() ?? "";
      if (/^(Новый тред|Новый проект|Непрочитанные|Закреплённые|Настройки)$/i.test(txt)) {
        return true;
      }
    }
  } catch {
    // Ignore DOM inspection errors
  }
  return false;
}

export interface DetectLocaleEnv {
  docLang?: string;
  navLang?: string;
  navLanguages?: readonly string[];
  hasRussianBbUi?: boolean;
}

export function detectLocale(env?: DetectLocaleEnv): Locale {
  const docLang = (
    env?.docLang ?? (typeof document !== "undefined" ? document.documentElement?.lang ?? "" : "")
  ).toLowerCase();
  // Explicit Russian document lang always wins, but default <html lang="en"> in BB must NOT shadow navigator/BB UI.
  if (docLang.startsWith("ru")) return "ru";

  const navLang = (
    env?.navLang ?? (typeof navigator !== "undefined" ? navigator.language ?? "" : "")
  ).toLowerCase();
  if (navLang.startsWith("ru")) return "ru";

  const navLanguages =
    env?.navLanguages ?? (typeof navigator !== "undefined" ? navigator.languages ?? [] : []);
  if ((navLanguages[0] ?? "").toLowerCase().startsWith("ru")) return "ru";

  const hasRussianBbUi = env?.hasRussianBbUi ?? detectRussianBbDom();
  if (hasRussianBbUi) return "ru";

  return "en";
}

export function resolveLocale(pref?: LocalePref | string | null, env?: DetectLocaleEnv): Locale {
  if (pref === "ru" || pref === "en") return pref;
  return detectLocale(env);
}

export function t(
  key: I18nKey,
  vars: Record<string, string | number> = {},
  locale: Locale = detectLocale(),
): string {
  const template = (locale === "ru" ? ru : en)[key] ?? en[key];
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in vars ? String(vars[name]) : match,
  );
}

export function formatLineUnit(count: number, locale: Locale): string {
  if (locale === "en") return count === 1 ? en.cardLineOne : en.cardLineMany;
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return ru.cardLineOne;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return ru.cardLineFew;
  return ru.cardLineMany;
}
