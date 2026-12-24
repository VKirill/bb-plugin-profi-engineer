export interface SmartActionDescriptor {
  hasThread: boolean;
  hasDraft: boolean;
  quickLabel: string;
  quickBusyLabel: string;
  quickTooltip: string;
  starterCtaLabel: string;
  prompt: string;
}

export function formatDraftPreview(raw: string, maxChars = 150): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Produces a clean human-readable companion thread title for BB's history dropdown (🕒),
 * stripping internal tool instructions like "Вызови profi_read_main_thread..." and surfacing
 * the user's actual draft or intent instead.
 */
export function formatCompanionTitle(rawText?: string | null): string {
  const raw = (rawText ?? "").trim();
  if (!raw) return "🔥 Профи Инженер";

  // Extract quoted user draft («...») when launched from a draft-rewrite or draft-critique button
  const draftMatch = raw.match(/«([^»]+)»/);
  const draftSnippet = draftMatch ? formatDraftPreview(draftMatch[1], 32) : "";

  const lower = raw.toLowerCase();
  if (lower.includes("глазами жёсткого критика")) {
    return draftSnippet ? `🔥 Профи · Критика: ${draftSnippet}` : "🔥 Профи · Критика задачи слева";
  }
  if (lower.includes("мой черновик из поля ввода слева") || lower.includes("вот мой черновик слева")) {
    return draftSnippet ? `🔥 Профи · Правка: ${draftSnippet}` : "🔥 Профи · Правка черновика";
  }
  if (lower.includes("profi_read_main_thread")) {
    if (lower.includes("следующий ответ с нужными профессиональными терминами")) {
      return "🔥 Профи · Подбор терминов";
    }
    return "🔥 Профи · Разбор ответа слева";
  }

  const clean = raw.replace(/\s+/g, " ").trim();
  const snippet = clean.length > 42 ? `${clean.slice(0, 41).trimEnd()}…` : clean;
  return `🔥 Профи · ${snippet}`;
}

/**
 * Single context-aware action for both the empty-state spotlight CTA and the bottom quick bar.
 * Automatically combines main-thread history reading + unsent left-composer draft rewriting
 * whenever the user has dictated or typed text in the left input box.
 */
export function buildSmartPullAction(input: {
  mainThreadId: string | null;
  mainDraftText: string;
}): SmartActionDescriptor {
  const hasThread = Boolean(input.mainThreadId);
  const draft = input.mainDraftText.trim();
  const hasDraft = draft.length > 0;

  if (hasThread && hasDraft) {
    return {
      hasThread,
      hasDraft,
      quickLabel: "✨ Чат + черновик слева",
      quickBusyLabel: "✨ Читаю чат и черновик…",
      quickTooltip:
        "Прочитать последние сообщения слева и переписать ваш черновик из левого поля в точный промпт",
      starterCtaLabel: "✨ Прочитать чат слева и переписать черновик",
      prompt: [
        "Сначала вызови profi_read_main_thread и прочитай последние сообщения основного треда слева. Затем возьми мой черновик из поля ввода слева:",
        `«${draft}»`,
        "С учётом переписки слева перепиши этот черновик в чёткий профессиональный промпт с нужными терминами, покажи готовый вариант карточкой для вставки слева и в 1–2 предложениях объясни, что именно ты уточнил.",
      ].join("\n"),
    };
  }

  if (!hasThread && hasDraft) {
    return {
      hasThread,
      hasDraft,
      quickLabel: "✨ Переписать черновик слева",
      quickBusyLabel: "✨ Переписываю черновик…",
      quickTooltip: "Подобрать термины и переписать ваш черновик из левого поля в точный промпт",
      starterCtaLabel: "✨ Переписать черновик в точный промпт",
      prompt: [
        "Вот мой черновик из поля ввода слева:",
        `«${draft}»`,
        "Подбери нужную роль и 3–4 точных профессиональных термина с пояснениями, и перепиши мой черновик в чёткий готовый промпт карточкой для вставки слева.",
      ].join("\n"),
    };
  }

  if (hasThread) {
    return {
      hasThread,
      hasDraft,
      quickLabel: "↻ Подтянуть ответ слева",
      quickBusyLabel: "↻ Читаю ответ слева…",
      quickTooltip: "Подтянуть последние сообщения из основного чата слева и объяснить простыми словами",
      starterCtaLabel: "💡 Прочитать последний ответ слева и подсказать шаг",
      prompt:
        "Вызови profi_read_main_thread, прочитай последние сообщения основного треда слева и объясни простыми словами, что агент сделал, на чём остановился и что лучше ответить дальше.",
    };
  }

  return {
    hasThread,
    hasDraft,
    quickLabel: "✨ Собрать промпт",
    quickBusyLabel: "✨ Готовлю промпт…",
    quickTooltip: "Помочь сформулировать сильный стартовый промпт с терминами",
    starterCtaLabel: "✨ Собрать стартовый промпт (термины + структура)",
    prompt:
      "Помоги сформулировать сильный стартовый промпт: спроси, какая у меня задача, или подбери 3–4 ключевых термина под неё.",
  };
}

export function buildDraftCritiquePrompt(input: {
  mainThreadId: string | null;
  mainDraftText: string;
}): string {
  const hasThread = Boolean(input.mainThreadId);
  const draft = input.mainDraftText.trim();

  if (hasThread && draft) {
    return [
      "Сначала вызови profi_read_main_thread и прочитай последние сообщения основного треда слева. Затем проверь мой черновик из поля слева глазами жёсткого критика:",
      `«${draft}»`,
      "Поставь честную оценку из 10, назови до 3 слабых мест или рисков и собери усиленный промпт карточкой для вставки слева.",
    ].join("\n");
  }

  if (draft) {
    return [
      "Проверь мой черновик задачи глазами жёсткого критика:",
      `«${draft}»`,
      "Поставь честную оценку из 10, назови до 3 слабых мест и собери усиленный промпт карточкой для вставки слева.",
    ].join("\n");
  }

  if (hasThread) {
    return "Вызови profi_read_main_thread, посмотри текущую задачу и последний ответ слева глазами жёсткого критика: поставь честную оценку из 10, назови до 3 слабых мест и собери промпт с правками карточкой.";
  }

  return "Посмотри на мою идею глазами жёсткого критика: задай 1 главный вопрос по рискам или оцени черновик по 10-балльной шкале.";
}
