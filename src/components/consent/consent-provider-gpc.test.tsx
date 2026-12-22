import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONSENT_OPEN_PREFERENCES_EVENT, CONSENT_SYNC_STORAGE_KEY } from "@/src/lib/consent/config";
import { createConsentState } from "@/src/lib/consent/state";
import { createConsentSyncMessage } from "@/src/lib/consent/sync";
import { ConsentProvider, useConsent } from "./consent-provider";

function ConsentProbe() {
  const { consentState, gpcDetected, hasConsentForCategory } = useConsent();
  return (
    <>
      <output data-testid="gpc">{String(gpcDetected)}</output>
      <output data-testid="necessary">{String(hasConsentForCategory("necessary"))}</output>
      <output data-testid="optional">
        {String(hasConsentForCategory("functional"))},{String(hasConsentForCategory("analytics"))},
        {String(hasConsentForCategory("marketing"))}
      </output>
      <output data-testid="stored-analytics">
        {String(consentState?.categories.analytics ?? false)}
      </output>
    </>
  );
}

function acceptedState() {
  return createConsentState({
    source: "banner_accept_all",
    categories: { functional: true, analytics: true, marketing: true },
  });
}

function gpcState() {
  return createConsentState({
    source: "gpc",
    gpcHonored: true,
    categories: { functional: false, analytics: false, marketing: false },
  });
}

function response(state: ReturnType<typeof createConsentState>) {
  return new Response(JSON.stringify({ state }), { status: 200 });
}

function expectOptionalConsentBlocked() {
  expect(screen.getByTestId("gpc")).toHaveTextContent("true");
  expect(screen.getByTestId("necessary")).toHaveTextContent("true");
  expect(screen.getByTestId("optional")).toHaveTextContent("false,false,false");
  expect(screen.getByTestId("stored-analytics")).toHaveTextContent("false");
}

describe("ConsentProvider browser GPC", () => {
  const originalGpc = Object.getOwnPropertyDescriptor(navigator, "globalPrivacyControl");

  beforeEach(() => {
    Object.defineProperty(navigator, "globalPrivacyControl", { configurable: true, value: true });
    vi.stubGlobal("BroadcastChannel", undefined);
    window.localStorage.clear();
  });

  afterEach(() => {
    if (originalGpc) {
      Object.defineProperty(navigator, "globalPrivacyControl", originalGpc);
    } else {
      Reflect.deleteProperty(navigator, "globalPrivacyControl");
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it.each(["new visitor", "previously accepted"])(
    "blocks optional consent before persistence finishes for a %s in StrictMode",
    async (visitor) => {
      let resolve!: (response: Response) => void;
      const fetchMock = vi.fn<typeof fetch>(
        () =>
          new Promise<Response>((resolveResponse) => {
            resolve = resolveResponse;
          })
      );
      vi.stubGlobal("fetch", fetchMock);

      render(
        <StrictMode>
          <ConsentProvider initialConsentState={visitor === "new visitor" ? null : acceptedState()}>
            <ConsentProbe />
          </ConsentProvider>
        </StrictMode>
      );

      expectOptionalConsentBlocked();
      expect(screen.queryByText("Cookie choices")).not.toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const request = fetchMock.mock.calls[0];
      expect(request[0]).toBe("/api/consent");
      expect(JSON.parse(String(request[1]?.body))).toMatchObject({
        source: "gpc",
        categories: { functional: false, analytics: false, marketing: false },
      });

      act(() => window.dispatchEvent(new CustomEvent(CONSENT_OPEN_PREFERENCES_EVENT)));
      for (const category of ["Functional", "Analytics", "Marketing"]) {
        expect(screen.getByLabelText(`${category} cookies`)).not.toBeChecked();
        expect(screen.getByLabelText(`${category} cookies`)).toBeDisabled();
      }
      expect(screen.getByRole("button", { name: "Save preferences" })).toBeDisabled();

      await act(async () => resolve(response(gpcState())));

      expectOptionalConsentBlocked();
      expect(screen.getByRole("button", { name: "Save preferences" })).toBeEnabled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  );

  it("does not persist again when the saved state already honors GPC", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ConsentProvider initialConsentState={gpcState()}>
        <ConsentProbe />
      </ConsentProvider>
    );

    expectOptionalConsentBlocked();
    act(() => window.dispatchEvent(new CustomEvent(CONSENT_OPEN_PREFERENCES_EVENT)));
    expect(screen.getByRole("button", { name: "Save preferences" })).toBeEnabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps optional consent blocked when the GPC request fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn().mockRejectedValue(new Error("Network unavailable"));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ConsentProvider initialConsentState={acceptedState()}>
        <ConsentProbe />
      </ConsentProvider>
    );

    expectOptionalConsentBlocked();
    act(() => window.dispatchEvent(new CustomEvent(CONSENT_OPEN_PREFERENCES_EVENT)));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Save preferences" })).toBeEnabled();
    });
    expectOptionalConsentBlocked();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps optional consent blocked when the GPC request is rate limited", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: "Too many requests.",
            retryAt: Date.now() + 60_000,
          }),
          { status: 429 }
        )
      )
    );
    render(
      <ConsentProvider initialConsentState={acceptedState()}>
        <ConsentProbe />
      </ConsentProvider>
    );

    act(() => window.dispatchEvent(new CustomEvent(CONSENT_OPEN_PREFERENCES_EVENT)));
    expect(await screen.findByText("Too many requests.")).toBeInTheDocument();
    expectOptionalConsentBlocked();
    expect(screen.getByRole("button", { name: "Save preferences" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
  });

  it("keeps optional consent blocked after another tab accepts optional cookies", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(acceptedState()))
      .mockResolvedValueOnce(response(gpcState()));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ConsentProvider initialConsentState={gpcState()}>
        <ConsentProbe />
      </ConsentProvider>
    );

    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: CONSENT_SYNC_STORAGE_KEY,
          newValue: JSON.stringify(createConsentSyncMessage("external-tab")),
        })
      );
    });

    expect(fetchMock).toHaveBeenCalledWith("/api/consent", {
      method: "GET",
      cache: "no-store",
    });
    expectOptionalConsentBlocked();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    act(() => window.dispatchEvent(new CustomEvent(CONSENT_OPEN_PREFERENCES_EVENT)));
    expect(screen.getByRole("button", { name: "Save preferences" })).toBeEnabled();
  });

  it("applies browser GPC after hydration without a markup mismatch", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(gpcState()));
    vi.stubGlobal("fetch", fetchMock);
    const onRecoverableError = vi.fn();
    const initialState = acceptedState();
    const content = (
      <ConsentProvider initialConsentState={initialState}>
        <ConsentProbe />
      </ConsentProvider>
    );
    const container = document.createElement("div");
    container.innerHTML = renderToString(content);
    document.body.appendChild(container);
    expect(within(container).getByTestId("gpc")).toHaveTextContent("false");

    render(content, { container, hydrate: true, onRecoverableError });
    await waitFor(() => expectOptionalConsentBlocked());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(onRecoverableError).not.toHaveBeenCalled();
  });

  it("preserves normal consent choices when browser GPC is off", async () => {
    Object.defineProperty(navigator, "globalPrivacyControl", { configurable: true, value: false });
    const fetchMock = vi.fn().mockResolvedValue(response(acceptedState()));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(
      <ConsentProvider initialConsentState={acceptedState()}>
        <ConsentProbe />
      </ConsentProvider>
    );

    expect(screen.getByTestId("gpc")).toHaveTextContent("false");
    expect(screen.getByTestId("optional")).toHaveTextContent("true,true,true");
    expect(fetchMock).not.toHaveBeenCalled();
    act(() => window.dispatchEvent(new CustomEvent(CONSENT_OPEN_PREFERENCES_EVENT)));
    expect(screen.getByLabelText("Analytics cookies")).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Save preferences" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
