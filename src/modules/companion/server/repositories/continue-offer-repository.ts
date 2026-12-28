import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { CONTINUE_OFFER_CHANGED_EVENT } from "../../../../events.ts";
import {
  CONTINUE_OFFER_PREFIX,
  CONTINUE_OFFER_TTL_MS,
  type ContinueOffer,
} from "../../models/types.ts";

export interface SetContinueOfferInput {
  scopeKey: string;
  companionThreadId: string;
  companionTitle: string;
  sourceScopeKey?: string | null;
  cardId?: string | null;
  ttlMs?: number;
}

export interface ContinueOfferRepository {
  get(scopeKey: string): Promise<ContinueOffer | null>;
  set(input: SetContinueOfferInput): Promise<ContinueOffer>;
  dismiss(scopeKey: string): Promise<boolean>;
}

const DEFAULT_COMPANION_TITLE = "🔥 Профи Инженер";

function normalizeContinueOffer(raw: unknown, fallbackScopeKey: string): ContinueOffer | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const companionThreadId =
    typeof r.companionThreadId === "string" && r.companionThreadId.trim()
      ? r.companionThreadId.trim()
      : "";
  if (!companionThreadId) return null;

  const expiresAt =
    typeof r.expiresAt === "number" && Number.isFinite(r.expiresAt) ? r.expiresAt : 0;
  if (expiresAt <= 0) return null;

  const scopeKey =
    typeof r.scopeKey === "string" && r.scopeKey.trim() ? r.scopeKey.trim() : fallbackScopeKey;
  const companionTitle =
    typeof r.companionTitle === "string" && r.companionTitle.trim()
      ? r.companionTitle.trim()
      : DEFAULT_COMPANION_TITLE;
  const sourceScopeKey =
    typeof r.sourceScopeKey === "string" && r.sourceScopeKey.trim()
      ? r.sourceScopeKey.trim()
      : null;
  const cardId =
    typeof r.cardId === "string" && r.cardId.trim() ? r.cardId.trim() : null;
  const createdAt =
    typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : Date.now();

  return {
    scopeKey,
    companionThreadId,
    companionTitle,
    sourceScopeKey,
    cardId,
    createdAt,
    expiresAt,
  };
}

export function createContinueOfferRepository(bb: BbPluginApi): ContinueOfferRepository {
  const invalidateAndPublish = (scopeKey: string, companionThreadId: string | null): void => {
    bb.rpc?.experimental_invalidate?.(["continue-offer", `continue-offer:${scopeKey}`]);
    bb.realtime?.publish?.(CONTINUE_OFFER_CHANGED_EVENT, { scopeKey, companionThreadId });
  };

  const get = async (scopeKey: string): Promise<ContinueOffer | null> => {
    if (!scopeKey) return null;
    const key = `${CONTINUE_OFFER_PREFIX}${scopeKey}`;
    const raw = await bb.storage.kv.get<ContinueOffer>(key);
    const offer = normalizeContinueOffer(raw, scopeKey);
    if (!offer) return null;

    if (Date.now() >= offer.expiresAt) {
      await bb.storage.kv.delete(key).catch(() => {});
      bb.log.debug(
        `[companion.continue-offer] expired scope=${scopeKey} companion=${offer.companionThreadId}`,
      );
      return null;
    }

    return offer;
  };

  const set = async (input: SetContinueOfferInput): Promise<ContinueOffer> => {
    const now = Date.now();
    const ttlMs =
      typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? input.ttlMs
        : CONTINUE_OFFER_TTL_MS;

    const offer: ContinueOffer = {
      scopeKey: input.scopeKey,
      companionThreadId: input.companionThreadId,
      companionTitle: input.companionTitle.trim() || DEFAULT_COMPANION_TITLE,
      sourceScopeKey: input.sourceScopeKey ?? null,
      cardId: input.cardId ?? null,
      createdAt: now,
      expiresAt: now + ttlMs,
    };

    await bb.storage.kv.set(`${CONTINUE_OFFER_PREFIX}${input.scopeKey}`, offer);
    invalidateAndPublish(input.scopeKey, input.companionThreadId);
    bb.log.debug(
      `[companion.continue-offer] set scope=${input.scopeKey} companion=${input.companionThreadId}`,
    );
    return offer;
  };

  const dismiss = async (scopeKey: string): Promise<boolean> => {
    if (!scopeKey) return false;
    await bb.storage.kv.delete(`${CONTINUE_OFFER_PREFIX}${scopeKey}`);
    invalidateAndPublish(scopeKey, null);
    bb.log.debug(`[companion.continue-offer] dismiss scope=${scopeKey}`);
    return true;
  };

  return {
    get,
    set,
    dismiss,
  };
}
