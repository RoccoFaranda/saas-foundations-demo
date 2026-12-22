"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  CONSENT_OPEN_PREFERENCES_EVENT,
  CONSENT_SYNC_CHANNEL_NAME,
  CONSENT_SYNC_STORAGE_KEY,
  DEFAULT_CONSENT_CATEGORIES,
} from "@/src/lib/consent/config";
import {
  enqueueConsentAuditReplay,
  flushConsentAuditReplayQueue,
} from "@/src/lib/consent/audit-queue";
import {
  createConsentAuditEventId,
  createConsentAuditOccurredAt,
} from "@/src/lib/consent/audit-metadata";
import { consentStateSchema } from "@/src/lib/consent/schema";
import { HAS_NON_ESSENTIAL_CONSENT_SERVICES } from "@/src/lib/consent/services";
import {
  applyGpcToOptionalCategories,
  createConsentState,
  normalizeConsentState,
} from "@/src/lib/consent/state";
import {
  createConsentSyncMessage,
  createConsentSyncSenderId,
  parseConsentSyncMessage,
} from "@/src/lib/consent/sync";
import type {
  ConsentCategories,
  ConsentCategory,
  ConsentSource,
  ConsentState,
} from "@/src/lib/consent/types";
import { ConsentBanner } from "./consent-banner";
import { ConsentPreferencesModal } from "./consent-preferences-modal";

type OptionalConsentCategories = Omit<ConsentCategories, "necessary">;

interface ConsentContextValue {
  consentState: ConsentState | null;
  gpcDetected: boolean;
  hasConsentForCategory: (category: ConsentCategory) => boolean;
  openPreferences: () => void;
}

const ConsentContext = createContext<ConsentContextValue | null>(null);

function subscribeToStaticSnapshot() {
  return () => {};
}

function getBrowserGpcSnapshot(): boolean {
  return Boolean(
    (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl
  );
}

function getServerGpcSnapshot(): boolean {
  return false;
}

async function requestConsent(source: ConsentSource, categories: OptionalConsentCategories) {
  const auditEventId = createConsentAuditEventId();
  const auditOccurredAt = createConsentAuditOccurredAt();
  const response = await fetch("/api/consent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      source,
      categories,
      eventId: auditEventId,
      occurredAt: auditOccurredAt,
    }),
  });
  return { response, auditEventId };
}

interface ConsentProviderProps {
  initialConsentState: ConsentState | null;
  children: ReactNode;
}

export function ConsentProvider({ initialConsentState, children }: ConsentProviderProps) {
  const [storedConsentState, setConsentState] = useState<ConsentState | null>(() =>
    normalizeConsentState(initialConsentState)
  );
  const [isSaving, setIsSaving] = useState(false);
  const [isRateLimited, setIsRateLimited] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isPreferencesOpen, setIsPreferencesOpen] = useState(false);
  const gpcDetected = useSyncExternalStore(
    subscribeToStaticSnapshot,
    getBrowserGpcSnapshot,
    getServerGpcSnapshot
  );
  const [gpcSyncFinished, setGpcSyncFinished] = useState(false);
  const gpcSyncAttemptedRef = useRef(false);
  const senderIdRef = useRef(createConsentSyncSenderId());
  const syncChannelRef = useRef<BroadcastChannel | null>(null);
  const syncFetchInFlightRef = useRef(false);
  const syncFetchQueuedRef = useRef(false);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const consentId = storedConsentState?.consentId;
  // Apply the browser restriction locally without waiting for persistence or cross-tab refreshes.
  const consentState = useMemo<ConsentState | null>(() => {
    if (!gpcDetected || !storedConsentState) {
      return storedConsentState;
    }
    return {
      ...storedConsentState,
      source: "gpc",
      gpcHonored: true,
      categories: DEFAULT_CONSENT_CATEGORIES,
    };
  }, [gpcDetected, storedConsentState]);
  const hasPersistedGpc = Boolean(
    storedConsentState?.gpcHonored &&
    !storedConsentState.categories.functional &&
    !storedConsentState.categories.analytics &&
    !storedConsentState.categories.marketing
  );
  const isGpcSaving = gpcDetected && !hasPersistedGpc && !gpcSyncFinished;

  useEffect(() => {
    return () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
      }
    };
  }, []);

  const applyRetryAt = useCallback((nextRetryAt: number | null | undefined) => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }

    if (nextRetryAt && nextRetryAt > Date.now()) {
      setIsRateLimited(true);
      const delay = Math.max(nextRetryAt - Date.now(), 0);
      retryTimerRef.current = setTimeout(() => {
        setIsRateLimited(false);
        retryTimerRef.current = null;
        setSaveError(null);
      }, delay);
      return;
    }

    setIsRateLimited(false);
  }, []);

  const parseConsentPayloadState = useCallback((value: unknown) => {
    if (value === null || value === undefined) {
      return null;
    }
    const parsed = consentStateSchema.safeParse(value);
    if (!parsed.success) {
      throw new Error("Unexpected consent payload shape.");
    }
    return normalizeConsentState(parsed.data);
  }, []);

  const refreshConsentFromServer = useCallback(async () => {
    if (syncFetchInFlightRef.current) {
      syncFetchQueuedRef.current = true;
      return;
    }

    syncFetchInFlightRef.current = true;
    try {
      do {
        syncFetchQueuedRef.current = false;

        const response = await fetch("/api/consent", {
          method: "GET",
          cache: "no-store",
        });
        if (!response.ok) {
          throw new Error(`Failed to refresh consent state with status ${response.status}.`);
        }

        const payload = (await response.json()) as { state?: unknown };
        const nextState = parseConsentPayloadState(payload.state ?? null);
        setConsentState(nextState);
      } while (syncFetchQueuedRef.current);
    } catch (error) {
      console.warn("[consent] Failed to refresh consent state from sync event:", error);
    } finally {
      syncFetchInFlightRef.current = false;
    }
  }, [parseConsentPayloadState]);

  const broadcastConsentUpdated = useCallback(() => {
    if (typeof window === "undefined") {
      return;
    }

    const message = createConsentSyncMessage(senderIdRef.current);
    const channel = syncChannelRef.current;

    if (channel) {
      channel.postMessage(message);
      return;
    }

    try {
      window.localStorage.setItem(CONSENT_SYNC_STORAGE_KEY, JSON.stringify(message));
    } catch (error) {
      console.warn("[consent] Failed to broadcast consent sync fallback event:", error);
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const flushQueue = () => {
      void flushConsentAuditReplayQueue();
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        flushQueue();
      }
    };

    flushQueue();
    window.addEventListener("online", flushQueue);
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      window.removeEventListener("online", flushQueue);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  const persistConsent = useCallback(
    (source: ConsentSource, categories: OptionalConsentCategories): Promise<boolean> =>
      requestConsent(source, categories)
        .then(async ({ response, auditEventId }) => {
          if (!response.ok) {
            if (response.status === 429) {
              let errorMessage = "Too many requests. Please wait and try again.";
              let retryAt: number | undefined;

              try {
                const payload = (await response.json()) as {
                  error?: unknown;
                  retryAt?: unknown;
                };
                if (typeof payload.error === "string") {
                  errorMessage = payload.error;
                }
                if (typeof payload.retryAt === "number") {
                  retryAt = payload.retryAt;
                }
              } catch {
                // Ignore malformed payloads on rate-limited responses.
              }

              setSaveError(errorMessage);
              applyRetryAt(retryAt);
              return false;
            }

            throw new Error("Failed to persist cookie preferences.");
          }

          applyRetryAt(null);
          const payload = (await response.json()) as {
            state?: unknown;
            auditAccepted?: boolean;
            auditEventId?: unknown;
            replayToken?: unknown;
          };
          const nextState = parseConsentPayloadState(payload.state ?? null);
          const resolvedState =
            nextState ??
            createConsentState({
              source,
              categories,
              gpcHonored: source === "gpc",
              consentId,
            });
          setConsentState(resolvedState);
          broadcastConsentUpdated();

          if (payload.auditAccepted === false) {
            const replayToken =
              typeof payload.replayToken === "string" ? payload.replayToken : undefined;
            if (replayToken) {
              const replayEventId =
                typeof payload.auditEventId === "string" ? payload.auditEventId : auditEventId;
              enqueueConsentAuditReplay({
                kind: "consent",
                eventId: replayEventId,
                replayToken,
              });
              void flushConsentAuditReplayQueue();
            } else {
              console.warn(
                "[consent] Consent audit was not accepted and no replay token was returned."
              );
            }
          }

          return true;
        })
        .catch((error: unknown) => {
          applyRetryAt(null);
          console.error("[consent] Failed to save consent preferences:", error);
          // Keep local UI state in sync even when persistence fails.
          const fallbackState = createConsentState({
            source,
            categories,
            gpcHonored: source === "gpc",
            consentId,
          });
          setConsentState(fallbackState);
          return true;
        }),
    [applyRetryAt, broadcastConsentUpdated, consentId, parseConsentPayloadState]
  );

  const saveConsent = async (source: ConsentSource, categories: OptionalConsentCategories) => {
    setIsSaving(true);
    setSaveError(null);
    try {
      return await persistConsent(source, categories);
    } finally {
      setIsSaving(false);
    }
  };

  useEffect(() => {
    const openPreferences = () => setIsPreferencesOpen(true);
    window.addEventListener(CONSENT_OPEN_PREFERENCES_EVENT, openPreferences);
    return () => {
      window.removeEventListener(CONSENT_OPEN_PREFERENCES_EVENT, openPreferences);
    };
  }, []);

  const handleExternalSyncSignal = useCallback(
    (messageInput: unknown) => {
      const message = parseConsentSyncMessage(messageInput);
      if (!message) {
        return;
      }
      if (message.senderId === senderIdRef.current) {
        return;
      }
      void refreshConsentFromServer();
    },
    [refreshConsentFromServer]
  );

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const handleStorageEvent = (event: StorageEvent) => {
      if (event.key !== CONSENT_SYNC_STORAGE_KEY || !event.newValue) {
        return;
      }
      try {
        const parsed = JSON.parse(event.newValue) as unknown;
        handleExternalSyncSignal(parsed);
      } catch {
        // Ignore malformed storage payloads.
      }
    };

    const handleBroadcastMessage = (event: MessageEvent<unknown>) => {
      handleExternalSyncSignal(event.data);
    };

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(CONSENT_SYNC_CHANNEL_NAME);
      syncChannelRef.current = channel;
      channel.addEventListener("message", handleBroadcastMessage);
    } else {
      syncChannelRef.current = null;
    }

    window.addEventListener("storage", handleStorageEvent);

    return () => {
      window.removeEventListener("storage", handleStorageEvent);
      if (channel) {
        channel.removeEventListener("message", handleBroadcastMessage);
        channel.close();
      }
      syncChannelRef.current = null;
    };
  }, [handleExternalSyncSignal]);

  useEffect(() => {
    if (!gpcDetected || hasPersistedGpc || gpcSyncAttemptedRef.current) {
      return;
    }

    gpcSyncAttemptedRef.current = true;
    void persistConsent("gpc", applyGpcToOptionalCategories()).finally(() => {
      setGpcSyncFinished(true);
    });
  }, [gpcDetected, hasPersistedGpc, persistConsent]);

  const hasConsentForCategory = useCallback(
    (category: ConsentCategory) => {
      if (category === "necessary") {
        return true;
      }
      if (!consentState) {
        return false;
      }
      return consentState.categories[category];
    },
    [consentState]
  );

  const contextValue = useMemo<ConsentContextValue>(
    () => ({
      consentState,
      gpcDetected,
      hasConsentForCategory,
      openPreferences: () => setIsPreferencesOpen(true),
    }),
    [consentState, gpcDetected, hasConsentForCategory]
  );

  const currentCategories = consentState?.categories ?? DEFAULT_CONSENT_CATEGORIES;
  const shouldShowBanner =
    HAS_NON_ESSENTIAL_CONSENT_SERVICES && !consentState && !gpcDetected && !isPreferencesOpen;
  const isInteractionLocked = isSaving || isGpcSaving || isRateLimited;

  return (
    <ConsentContext.Provider value={contextValue}>
      {children}

      <ConsentPreferencesModal
        isOpen={isPreferencesOpen}
        isSaving={isSaving || isGpcSaving}
        isActionsDisabled={isInteractionLocked}
        gpcLocked={gpcDetected}
        errorMessage={saveError}
        initialCategories={currentCategories}
        onClose={() => setIsPreferencesOpen(false)}
        onSave={async (categories) => {
          const saved = await saveConsent("preferences_save", categories);
          if (saved) {
            setIsPreferencesOpen(false);
          }
        }}
      />

      {shouldShowBanner ? (
        <ConsentBanner
          isSaving={isInteractionLocked}
          errorMessage={saveError}
          onAcceptAll={() => {
            void saveConsent("banner_accept_all", {
              functional: true,
              analytics: true,
              marketing: true,
            });
          }}
          onRejectAll={() => {
            void saveConsent("banner_reject_all", {
              functional: false,
              analytics: false,
              marketing: false,
            });
          }}
          onCustomize={() => setIsPreferencesOpen(true)}
        />
      ) : null}
    </ConsentContext.Provider>
  );
}

export function useConsent() {
  const context = useContext(ConsentContext);
  if (!context) {
    throw new Error("useConsent must be used within ConsentProvider.");
  }
  return context;
}
