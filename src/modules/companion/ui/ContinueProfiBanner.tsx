import type { ContinueOffer } from "../../../client-contract";
import type { I18nKey } from "../../i18n/index";

export interface ContinueProfiBannerProps {
  offer: ContinueOffer;
  busy?: boolean;
  onAccept: () => void;
  onDismiss: () => void;
  tr: (key: I18nKey, vars?: Record<string, string | number>) => string;
}

export function ContinueProfiBanner({
  offer,
  busy = false,
  onAccept,
  onDismiss,
  tr,
}: ContinueProfiBannerProps) {
  return (
    <div className="pe-continue-offer-banner" role="region" aria-label={tr("continueOfferBtn")}>
      <span className="pe-continue-offer-copy">
        {tr("continueOfferLabel", { title: offer.companionTitle })}
      </span>
      <div className="pe-continue-offer-actions">
        <button
          type="button"
          className="pe-btn-primary"
          disabled={busy}
          onClick={onAccept}
        >
          {tr("continueOfferBtn")}
        </button>
        <button
          type="button"
          className="pe-continue-offer-dismiss"
          disabled={busy}
          aria-label={tr("continueOfferDismissAria")}
          onClick={onDismiss}
        >
          ✕
        </button>
      </div>
    </div>
  );
}
