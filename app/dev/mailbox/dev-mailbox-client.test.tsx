import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DevMailboxClient from "./dev-mailbox-client";

const originalFetch = global.fetch;

function mailboxResponse(email: string) {
  return new Response(
    JSON.stringify({
      messages: [
        {
          id: email,
          to: email,
          subject: "Test message",
          html: "<p>Body</p>",
          createdAt: "2026-02-23T00:00:00.000Z",
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((resolveResponse) => {
    resolve = resolveResponse;
  });
  return { promise, resolve };
}

describe("DevMailboxClient", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("loads and renders mailbox messages from the API", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          messages: [
            {
              id: "message-1",
              to: "user@example.com",
              subject: "Verify your email",
              preheader: "Confirm your email to finish setup.",
              html: "<p>Body</p>",
              text: "Body",
              createdAt: "2026-02-23T00:00:00.000Z",
            },
          ],
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    });
    global.fetch = fetchMock as typeof fetch;

    render(<DevMailboxClient />);

    expect(screen.getByText("Loading messages...")).toBeInTheDocument();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/dev/mailbox", {
        method: "GET",
        cache: "no-store",
        signal: expect.any(AbortSignal),
      });
    });

    expect(screen.getByText("user@example.com")).toBeInTheDocument();
    expect(screen.getByText("Verify your email")).toBeInTheDocument();
    expect(screen.getByText("Confirm your email to finish setup.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
  });

  it("shows an error when mailbox API returns non-OK response", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
    global.fetch = fetchMock as typeof fetch;

    render(<DevMailboxClient />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Unable to load mailbox messages. Please try again."
      );
    });
  });

  it("refreshes mailbox data on button click", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            messages: [
              {
                id: "message-1",
                to: "first@example.com",
                subject: "First",
                preheader: "First preheader",
                html: "<p>First</p>",
                text: "First",
                createdAt: "2026-02-23T00:00:00.000Z",
              },
            ],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            messages: [
              {
                id: "message-2",
                to: "second@example.com",
                subject: "Second",
                preheader: "Second preheader",
                html: "<p>Second</p>",
                text: "Second",
                createdAt: "2026-02-23T00:01:00.000Z",
              },
            ],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        )
      );
    global.fetch = fetchMock as typeof fetch;

    render(<DevMailboxClient />);

    await waitFor(() => {
      expect(screen.getByText("first@example.com")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    await waitFor(() => {
      expect(screen.getByText("second@example.com")).toBeInTheDocument();
    });
  });

  it("keeps messages visible and disables refresh while a refresh is pending", async () => {
    const refresh = deferredResponse();
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(mailboxResponse("first@example.com"))
      .mockReturnValueOnce(refresh.promise) as typeof fetch;

    render(<DevMailboxClient />);
    await screen.findByText("first@example.com");

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(screen.getByRole("button", { name: "Refreshing..." })).toBeDisabled();
    expect(screen.getByText("first@example.com")).toBeInTheDocument();
    expect(screen.queryByText("Loading messages...")).not.toBeInTheDocument();

    await act(async () => refresh.resolve(mailboxResponse("second@example.com")));

    expect(screen.getByText("second@example.com")).toBeInTheDocument();
    expect(screen.queryByText("first@example.com")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  });

  it("clears an initial load error when retrying and shows the recovered messages", async () => {
    const retry = deferredResponse();
    global.fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("Network error"))
      .mockReturnValueOnce(retry.promise) as typeof fetch;

    render(<DevMailboxClient />);
    await screen.findByRole("alert");

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refreshing..." })).toBeDisabled();

    await act(async () => retry.resolve(mailboxResponse("recovered@example.com")));

    expect(screen.getByText("recovered@example.com")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  });

  it("shows a refresh error, clears stale messages and allows another refresh", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(mailboxResponse("first@example.com"))
      .mockResolvedValueOnce(new Response(null, { status: 500 })) as typeof fetch;

    render(<DevMailboxClient />);
    await screen.findByText("first@example.com");

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Unable to load mailbox messages. Please try again."
    );
    expect(screen.queryByText("first@example.com")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  });

  it("aborts obsolete initial requests and ignores their late responses in StrictMode", async () => {
    const obsolete = deferredResponse();
    const current = deferredResponse();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(obsolete.promise)
      .mockReturnValueOnce(current.promise);
    global.fetch = fetchMock;

    const view = render(
      <StrictMode>
        <DevMailboxClient />
      </StrictMode>
    );

    const obsoleteSignal = fetchMock.mock.calls[0][1]?.signal;
    const currentSignal = fetchMock.mock.calls[1][1]?.signal;
    expect(obsoleteSignal?.aborted).toBe(true);
    expect(currentSignal?.aborted).toBe(false);

    await act(async () => current.resolve(mailboxResponse("current@example.com")));
    await act(async () => obsolete.resolve(mailboxResponse("obsolete@example.com")));

    expect(screen.getByText("current@example.com")).toBeInTheDocument();
    expect(screen.queryByText("obsolete@example.com")).not.toBeInTheDocument();

    view.unmount();
    expect(currentSignal?.aborted).toBe(true);
  });
});
