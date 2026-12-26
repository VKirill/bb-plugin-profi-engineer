import { useEffect, useRef, useState, type ReactNode } from "react";
import { useBbContext } from "@get-bb/plugin-sdk/app";
import {
  composerBridge,
  type OverlayDrawerState,
} from "../models/bridge-state";

export interface ProfiOverlayDrawerProps {
  title: string;
  closeLabel: string;
  closeAriaLabel: string;
  icon: ReactNode;
  renderContent: (state: OverlayDrawerState) => ReactNode;
}

export function ProfiOverlayDrawer({
  title,
  closeLabel,
  closeAriaLabel,
  icon,
  renderContent,
}: ProfiOverlayDrawerProps) {
  const page = useBbContext();
  const [state, setState] = useState<OverlayDrawerState>(() =>
    composerBridge.getOverlayState(),
  );
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    setState(composerBridge.getOverlayState());
    return composerBridge.subscribeOverlay(() => {
      setState(composerBridge.getOverlayState());
    });
  }, []);

  // Auto-close the fallback drawer when BB navigates into a real thread that hosts the native right panel.
  useEffect(() => {
    if (!state.open) return;
    if (page.threadId && page.threadId !== state.mainThreadId) {
      composerBridge.closeOverlay();
    }
  }, [page.threadId, state.mainThreadId, state.open]);

  // Manage non-modal top-layer popover visibility imperatively without blocking the left composer (dialog Rule 2).
  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;

    if (state.open) {
      try {
        if (typeof el.showPopover === "function") {
          if (!el.matches(":popover-open")) el.showPopover();
        } else if (!el.open && typeof el.show === "function") {
          el.show();
        }
      } catch {
        if (!el.open && typeof el.show === "function") {
          try {
            el.show();
          } catch {
            // ignore
          }
        }
      }
      return;
    }

    try {
      if (typeof el.hidePopover === "function" && el.matches(":popover-open")) {
        el.hidePopover();
      } else if (el.open && typeof el.close === "function") {
        el.close();
      }
    } catch {
      // ignore
    }
  }, [state.open]);

  // Dismiss on Escape from anywhere on the page unless a nested menu/dialog already handled it.
  useEffect(() => {
    if (!state.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        composerBridge.closeOverlay();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state.open]);

  return (
    <dialog
      ref={dialogRef}
      {...({ popover: "manual" } as Record<string, string>)}
      aria-label={title}
      className="pe-overlay-drawer"
    >
      {state.open ? (
        <div className="pe-overlay-drawer-inner">
          <div className="pe-overlay-drawer-bar">
            <span className="pe-overlay-drawer-title">
              {icon}
              <span>{title}</span>
            </span>
            <button
              type="button"
              className="pe-icon-btn pe-overlay-close-btn"
              aria-label={closeAriaLabel}
              title={closeAriaLabel}
              onClick={() => composerBridge.closeOverlay()}
            >
              <span>✕</span>
              <span>{closeLabel}</span>
            </button>
          </div>
          <div className="pe-overlay-drawer-body">{renderContent(state)}</div>
        </div>
      ) : null}
    </dialog>
  );
}
