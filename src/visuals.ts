// Built-in instant SVG visual explainers + Wikimedia Commons lookup for rare terms.

export const BUILTIN_SVGS: Record<string, { caption: string; svg: string }> = {
  "f-pattern": {
    caption: "F-паттерн: взгляд сканирует сверху слева → цифра → кнопка",
    svg: `<svg viewBox="0 0 360 120" width="100%" height="104" xmlns="http://www.w3.org/2000/svg">
      <rect width="360" height="120" rx="8" fill="#12161f"/>
      <rect x="16" y="14" width="250" height="18" rx="4" fill="#253042"/>
      <rect x="16" y="42" width="180" height="12" rx="4" fill="#1c2434"/>
      <rect x="16" y="66" width="118" height="18" rx="5" fill="#10b981"/>
      <rect x="16" y="94" width="150" height="12" rx="4" fill="#1c2434"/>
      <path d="M24 23 L300 23 M24 23 L24 102 M24 58 L215 58" stroke="#34d399" stroke-width="4" stroke-dasharray="7 5" fill="none" stroke-linecap="round"/>
      <circle cx="24" cy="23" r="5.5" fill="#34d399"/>
      <circle cx="300" cy="23" r="5.5" fill="#34d399"/>
      <circle cx="215" cy="58" r="5.5" fill="#34d399"/>
      <text x="310" y="27" fill="#34d399" font-size="11" font-weight="700" font-family="sans-serif">1</text>
      <text x="225" y="62" fill="#34d399" font-size="11" font-weight="700" font-family="sans-serif">2</text>
      <text x="35" y="106" fill="#34d399" font-size="11" font-weight="700" font-family="sans-serif">3</text>
    </svg>`,
  },
  "bento-grid": {
    caption: "Bento-сетка: асимметричные модули, главный блок выделен размером",
    svg: `<svg viewBox="0 0 360 112" width="100%" height="96" xmlns="http://www.w3.org/2000/svg">
      <rect width="360" height="112" rx="8" fill="#12161f"/>
      <rect x="12" y="12" width="198" height="88" rx="8" fill="#10b981" fill-opacity="0.16" stroke="#34d399" stroke-width="1.5"/>
      <text x="24" y="34" fill="#34d399" font-size="11" font-weight="700" font-family="sans-serif">ГЛАВНЫЙ БЛОК ×2</text>
      <path d="M24 84 L70 72 L116 76 L160 54 L194 38" stroke="#34d399" stroke-width="2.5" fill="none"/>
      <rect x="220" y="12" width="128" height="40" rx="8" fill="#1d2331" stroke="rgba(255,255,255,0.12)"/>
      <text x="232" y="36" fill="#f87171" font-size="11" font-weight="700" font-family="sans-serif">Акцент / Алерт</text>
      <rect x="220" y="60" width="128" height="40" rx="8" fill="#1d2331" stroke="rgba(255,255,255,0.12)"/>
      <text x="232" y="84" fill="#e2e8f0" font-size="11" font-weight="700" font-family="sans-serif">Факт / Цифра</text>
    </svg>`,
  },
  "rim-light": {
    caption: "Контровой свет (схема сверху): отделяет силуэт от тёмного фона",
    svg: `<svg viewBox="0 0 360 116" width="100%" height="98" xmlns="http://www.w3.org/2000/svg">
      <rect width="360" height="116" rx="8" fill="#12161f"/>
      <circle cx="180" cy="58" r="18" fill="#2a3346" stroke="#34d399" stroke-width="2.5"/>
      <text x="180" y="62" text-anchor="middle" fill="#fff" font-size="10" font-weight="700" font-family="sans-serif">ВЫ</text>
      <circle cx="96" cy="88" r="11" fill="#fbbf24"/>
      <text x="52" y="108" fill="#fbbf24" font-size="10" font-weight="700" font-family="sans-serif">Рисующий 45°</text>
      <circle cx="256" cy="24" r="10" fill="#34d399"/>
      <path d="M246 31 L196 48" stroke="#34d399" stroke-width="2.5" stroke-dasharray="4 3"/>
      <text x="210" y="16" fill="#34d399" font-size="10" font-weight="700" font-family="sans-serif">Контровой сзади</text>
      <rect x="160" y="96" width="40" height="14" rx="3" fill="#60a5fa"/>
      <text x="180" y="106" text-anchor="middle" fill="#061424" font-size="9" font-weight="800" font-family="sans-serif">CAM</text>
    </svg>`,
  },
  "j-cut": {
    caption: "J-склейка: звук следующей сцены начинается раньше смены кадра",
    svg: `<svg viewBox="0 0 360 98" width="100%" height="84" xmlns="http://www.w3.org/2000/svg">
      <rect width="360" height="98" rx="8" fill="#12161f"/>
      <text x="12" y="30" fill="#94a3b8" font-size="10" font-weight="700" font-family="sans-serif">ВИДЕО</text>
      <rect x="64" y="14" width="136" height="24" rx="5" fill="#2563eb"/>
      <rect x="204" y="14" width="140" height="24" rx="5" fill="#7c3aed"/>
      <text x="12" y="70" fill="#94a3b8" font-size="10" font-weight="700" font-family="sans-serif">АУДИО</text>
      <rect x="64" y="54" width="98" height="24" rx="5" fill="#1e40af"/>
      <rect x="166" y="54" width="178" height="24" rx="5" fill="#10b981"/>
      <text x="174" y="70" fill="#042117" font-size="10" font-weight="800" font-family="sans-serif">Звук раньше кадра →</text>
    </svg>`,
  },
  queue: {
    caption: "Очередь фоновых задач: экран отвечает сразу, тяжёлая работа идёт в фоне",
    svg: `<svg viewBox="0 0 360 100" width="100%" height="86" xmlns="http://www.w3.org/2000/svg">
      <rect width="360" height="100" rx="8" fill="#12161f"/>
      <rect x="14" y="30" width="84" height="40" rx="8" fill="#1e293b" stroke="#60a5fa"/>
      <text x="56" y="54" text-anchor="middle" fill="#93c5fd" font-size="11" font-weight="700" font-family="sans-serif">Экран (0.1с)</text>
      <path d="M98 50 L132 50" stroke="#34d399" stroke-width="2.5"/>
      <rect x="132" y="24" width="102" height="52" rx="8" fill="#10b981" fill-opacity="0.16" stroke="#34d399"/>
      <text x="183" y="47" text-anchor="middle" fill="#34d399" font-size="11" font-weight="700" font-family="sans-serif">Очередь</text>
      <text x="183" y="63" text-anchor="middle" fill="#a7f3d0" font-size="10" font-family="sans-serif">[job1, job2]</text>
      <path d="M234 50 L264 50" stroke="#34d399" stroke-width="2.5"/>
      <rect x="264" y="30" width="82" height="40" rx="8" fill="#1e293b" stroke="#a78bfa"/>
      <text x="305" y="54" text-anchor="middle" fill="#ddd6fe" font-size="11" font-weight="700" font-family="sans-serif">Воркеры</text>
    </svg>`,
  },
  caching: {
    caption: "Кэширование: повторный запрос отдаётся из быстрой памяти без нагрузки на базу",
    svg: `<svg viewBox="0 0 360 100" width="100%" height="86" xmlns="http://www.w3.org/2000/svg">
      <rect width="360" height="100" rx="8" fill="#12161f"/>
      <rect x="14" y="30" width="76" height="40" rx="8" fill="#1e293b" stroke="#60a5fa"/>
      <text x="52" y="54" text-anchor="middle" fill="#93c5fd" font-size="11" font-weight="700" font-family="sans-serif">Запрос</text>
      <path d="M90 50 L124 50" stroke="#34d399" stroke-width="2.5"/>
      <rect x="124" y="22" width="104" height="56" rx="8" fill="#10b981" fill-opacity="0.18" stroke="#34d399"/>
      <text x="176" y="46" text-anchor="middle" fill="#34d399" font-size="11" font-weight="800" font-family="sans-serif">Кэш (2 мс)</text>
      <text x="176" y="63" text-anchor="middle" fill="#a7f3d0" font-size="10" font-family="sans-serif">95% ответов</text>
      <path d="M228 50 L264 50" stroke="#94a3b8" stroke-width="2" stroke-dasharray="4 3"/>
      <rect x="264" y="30" width="82" height="40" rx="8" fill="#1e293b" stroke="#475569"/>
      <text x="305" y="54" text-anchor="middle" fill="#94a3b8" font-size="11" font-weight="700" font-family="sans-serif">База (5%)</text>
    </svg>`,
  },
};

export function matchBuiltinSvgKey(text: string): string | undefined {
  const s = text.toLowerCase();
  if (s.includes("f-паттерн") || s.includes("f-pattern")) return "f-pattern";
  if (s.includes("bento") || s.includes("бэнто") || s.includes("бенто")) return "bento-grid";
  if (s.includes("контровой") || s.includes("rim light") || s.includes("backlight")) return "rim-light";
  if (s.includes("j-склейк") || s.includes("j-cut") || s.includes("l-cut")) return "j-cut";
  if (s.includes("очеред") || s.includes("queue")) return "queue";
  if (s.includes("кэш") || s.includes("cache") || s.includes("caching")) return "caching";
  return undefined;
}

const UI_DESIGN_QUERY_RE =
  /\b(ui|ux|landing|website|webpage|web\s+design|homepage|hero\s+section|typography|editorial|button|cta|accent\s+color|color\s+palette|palette|dark\s+mode|light\s+mode|glassmorphism|neumorphism|bento|dashboard|sidebar|navbar|modal|card\s+layout|wireframe|mockup|saas|scroll\s+storytelling|node\s+graph)\b/i;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "your",
  "color", "colour", "blue", "white", "black", "red", "green", "warm", "cool", "dark", "light", "lighting",
  "accent", "tone", "palette", "design", "style", "layout", "page", "screen", "web", "app",
  "button", "card", "clean", "modern", "minimal", "minimalist", "simple", "visual", "graphic",
  "background", "theme", "pattern", "effect", "video", "photo", "photography", "image", "example",
  "interface", "website", "landing", "slide", "presentation", "diagram", "scheme", "concept",
]);

const REJECT_TITLE_RE = /^(list of |lists of |index of |timeline of |history of |glossary of |category:|список |история |категория:)/i;

function tokenizeSpecific(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-zа-яё0-9\s-]/gi, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
}

/**
 * Rejects UI/web design queries (Wikipedia lacks UI screenshots and returns random newspapers,
 * GIS charts, or national flags) and requires specific keyword overlap with the article/file title.
 */
export function isRelevantWikiTitle(query: string, title: string): boolean {
  if (UI_DESIGN_QUERY_RE.test(query)) return false;
  const cleanTitle = title.trim();
  if (!cleanTitle || REJECT_TITLE_RE.test(cleanTitle)) return false;

  const qTokens = tokenizeSpecific(query);
  if (qTokens.length === 0) return false;

  const normTitle = cleanTitle.toLowerCase();
  let matched = 0;
  for (const tok of qTokens) {
    if (normTitle.includes(tok)) matched += 1;
  }
  const required = qTokens.length <= 2 ? qTokens.length : Math.ceil(qTokens.length * 0.5);
  return matched >= required;
}

const imageCache = new Map<string, { imageUrl: string | null; caption: string | null }>();

/** Fast, license-safe Wikipedia pageimages + Wikimedia Commons lookup with strict relevance filtering. */
export async function searchWikimediaImage(query: string): Promise<{ imageUrl: string | null; caption: string | null }> {
  const q = query.trim();
  if (!q || UI_DESIGN_QUERY_RE.test(q)) return { imageUrl: null, caption: null };
  const cached = imageCache.get(q.toLowerCase());
  if (cached) return cached;

  const headers = { "User-Agent": "bb-plugin-profi-engineer/0.1 (https://github.com/VKirill/bb-plugin-profi-engineer)" };

  // 1) Try Wikipedia pageimages first (best encyclopedic diagrams & photos for real-world concepts)
  for (const lang of ["en", "ru"]) {
    try {
      const wpUrl =
        `https://${lang}.wikipedia.org/w/api.php?action=query&format=json&origin=*&generator=search&gsrlimit=5` +
        `&gsrsearch=${encodeURIComponent(q)}&prop=pageimages&piprop=thumbnail&pithumbsize=640`;
      const resp = await fetch(wpUrl, { headers, signal: AbortSignal.timeout(4500) });
      if (resp.ok) {
        const data = (await resp.json()) as {
          query?: {
            pages?: Record<string, { index?: number; title?: string; thumbnail?: { source?: string } }>;
          };
        };
        const pages = Object.values(data.query?.pages ?? {}).sort((a, b) => (a.index ?? 99) - (b.index ?? 99));
        for (const p of pages) {
          if (p.thumbnail?.source && p.title && isRelevantWikiTitle(q, p.title)) {
            const result = { imageUrl: p.thumbnail.source, caption: p.title };
            imageCache.set(q.toLowerCase(), result);
            return result;
          }
        }
      }
    } catch {
      // continue to fallback
    }
  }

  // 2) Fallback: Wikimedia Commons file search (still gated by strict title relevance)
  try {
    const url =
      "https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*&generator=search&gsrnamespace=6&gsrlimit=5" +
      `&gsrsearch=${encodeURIComponent(q)}&prop=imageinfo&iiprop=url|mime&iiurlwidth=640`;
    const resp = await fetch(url, { headers, signal: AbortSignal.timeout(4500) });
    if (resp.ok) {
      const data = (await resp.json()) as {
        query?: {
          pages?: Record<string, { title?: string; imageinfo?: Array<{ thumburl?: string; url?: string; mime?: string }> }>;
        };
      };
      const pages = Object.values(data.query?.pages ?? {});
      for (const p of pages) {
        const info = p.imageinfo?.[0];
        const mime = info?.mime ?? "";
        const imgUrl = info?.thumburl ?? info?.url;
        const caption = (p.title ?? "").replace(/^File:/i, "").replace(/\.[^.]+$/, "");
        if (
          imgUrl &&
          caption &&
          isRelevantWikiTitle(q, caption) &&
          (mime.startsWith("image/jpeg") || mime.startsWith("image/png") || mime.startsWith("image/webp"))
        ) {
          const result = { imageUrl: imgUrl, caption };
          imageCache.set(q.toLowerCase(), result);
          return result;
        }
      }
    }
  } catch {
    // Non-fatal
  }

  const empty = { imageUrl: null, caption: null };
  imageCache.set(q.toLowerCase(), empty);
  return empty;
}
