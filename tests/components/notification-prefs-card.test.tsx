import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockToastError = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
  },
}));

import { NotificationPrefsCard } from "@/components/settings/notification-prefs-card";
import { defaultNotificationPrefs } from "@/lib/notifications/prefs";

const ENDPOINT = "/api/user/notification-prefs";
const LOAD_ERROR = "Couldn't load notification preferences.";
const SAVE_ERROR = "Couldn't save this change. The previous value is back.";
const EMAIL_OFF_NOTE = "Email is off on this instance. Your choices still save.";
const ASK_ADMIN = "Ask the admin of this instance to turn it on.";
const SET_UP_EMAIL = "Set up email in Integrations";

const storedPrefs = {
  emailOnRunComplete: true,
  emailOnRunFailed: true,
  emailOnSourceDisconnected: true,
};

type FakeResponse = { ok: boolean; status: number; json: () => Promise<unknown> };

function response(body: unknown, ok = true): FakeResponse {
  return { ok, status: ok ? 200 : 500, json: async () => body };
}

function nonJsonResponse(): FakeResponse {
  return {
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON");
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const failures: Array<[string, () => Promise<FakeResponse>]> = [
  ["HTTP 500", async () => response({ error: "Internal server error" }, false)],
  ["a rejected fetch", async () => Promise.reject(new TypeError("Failed to fetch"))],
  ["a non-JSON body", async () => nonJsonResponse()],
];

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function patchCalls() {
  return fetchMock.mock.calls.filter(
    ([, init]) => (init as RequestInit | undefined)?.method === "PATCH"
  );
}

function switchByName(name: string) {
  return screen.getByRole("switch", { name });
}

async function renderLoaded(
  props: { emailConfigured: boolean; onOpenEmailSetup?: () => void } = {
    emailConfigured: true,
  }
) {
  fetchMock.mockResolvedValueOnce(response(storedPrefs));
  render(<NotificationPrefsCard {...props} />);
  await screen.findByRole("switch", { name: "Audit run complete" });
}

describe("NotificationPrefsCard", () => {
  it("keeps the notifications anchor and shows the three rows with a sender", async () => {
    await renderLoaded();

    expect(document.getElementById("notifications")).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(ENDPOINT);
    expect(screen.getAllByRole("switch")).toHaveLength(3);
    expect(switchByName("Audit run complete")).toBeInTheDocument();
    expect(switchByName("Audit run failed")).toBeInTheDocument();
    expect(switchByName("GitHub source disconnected")).toBeInTheDocument();
    expect(screen.getByText("Email me when an audit run finishes.")).toBeInTheDocument();
    expect(screen.queryByText(/check-up/i)).not.toBeInTheDocument();
  });

  // Every stored preference has a sender, so every one gets a row. A new
  // preference without a row fails here.
  it("renders one switch for each notification preference", async () => {
    await renderLoaded();

    expect(screen.getAllByRole("switch")).toHaveLength(
      Object.keys(defaultNotificationPrefs).length
    );
  });

  it("saves a change and shows success only after the server confirms it", async () => {
    await renderLoaded();
    fetchMock.mockResolvedValueOnce(
      response({ ...storedPrefs, emailOnSourceDisconnected: false })
    );

    fireEvent.click(switchByName("GitHub source disconnected"));

    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledWith("Notification settings saved");
    });
    expect(fetchMock).toHaveBeenCalledWith(ENDPOINT, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ emailOnSourceDisconnected: false }),
    });
    expect(switchByName("GitHub source disconnected")).toHaveAttribute(
      "aria-checked",
      "false"
    );
    expect(screen.queryByText(SAVE_ERROR)).not.toBeInTheDocument();
  });

  describe("when the GET fails", () => {
    it.each(failures)("shows an error and Retry, never defaults, on %s", async (_label, fail) => {
      fetchMock.mockImplementationOnce(fail);

      render(<NotificationPrefsCard emailConfigured />);

      expect(await screen.findByText(LOAD_ERROR)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
      expect(screen.queryAllByRole("switch")).toHaveLength(0);
      expect(screen.queryByText("Audit run complete")).not.toBeInTheDocument();
    });

    it("repeats the GET on Retry and shows the stored values", async () => {
      fetchMock
        .mockResolvedValueOnce(response({ error: "Internal server error" }, false))
        .mockResolvedValueOnce(
          response({ ...storedPrefs, emailOnRunFailed: false })
        );

      render(<NotificationPrefsCard emailConfigured />);
      fireEvent.click(await screen.findByRole("button", { name: "Retry" }));

      expect(
        await screen.findByRole("switch", { name: "Audit run failed" })
      ).toHaveAttribute("aria-checked", "false");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenNthCalledWith(2, ENDPOINT);
      expect(screen.queryByText(LOAD_ERROR)).not.toBeInTheDocument();
    });
  });

  describe("while a PATCH is in flight", () => {
    it("disables every switch and ignores further clicks", async () => {
      await renderLoaded();
      const pending = deferred<FakeResponse>();
      fetchMock.mockReturnValueOnce(pending.promise);

      fireEvent.click(switchByName("Audit run complete"));

      await waitFor(() => {
        expect(switchByName("Audit run complete")).toBeDisabled();
      });
      for (const toggle of screen.getAllByRole("switch")) {
        expect(toggle).toBeDisabled();
      }

      fireEvent.click(switchByName("Audit run complete"));
      fireEvent.click(switchByName("Audit run failed"));
      fireEvent.keyDown(switchByName("GitHub source disconnected"), { key: "Enter" });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(patchCalls()).toHaveLength(1);

      await act(async () => {
        pending.resolve(response({ ...storedPrefs, emailOnRunComplete: false }));
      });

      for (const toggle of screen.getAllByRole("switch")) {
        expect(toggle).not.toBeDisabled();
      }
      expect(switchByName("Audit run complete")).toHaveAttribute("aria-checked", "false");
      expect(switchByName("Audit run failed")).toHaveAttribute("aria-checked", "true");
    });

    it("sends one PATCH for two clicks in the same tick, before React re-renders", async () => {
      await renderLoaded();
      const pending = deferred<FakeResponse>();
      fetchMock.mockReturnValueOnce(pending.promise);

      act(() => {
        fireEvent.click(switchByName("Audit run complete"));
        fireEvent.click(switchByName("Audit run failed"));
      });

      expect(patchCalls()).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        pending.resolve(response({ ...storedPrefs, emailOnRunComplete: false }));
      });
      expect(switchByName("Audit run failed")).toHaveAttribute("aria-checked", "true");
    });
  });

  describe("when the PATCH fails", () => {
    it.each(failures)(
      "puts back the confirmed value and says so on %s",
      async (_label, fail) => {
        await renderLoaded();
        const pending = deferred<FakeResponse>();
        fetchMock.mockImplementationOnce(() => pending.promise.then(fail));

        fireEvent.click(switchByName("Audit run complete"));

        await waitFor(() => {
          expect(switchByName("Audit run complete")).toHaveAttribute(
            "aria-checked",
            "false"
          );
        });

        await act(async () => {
          pending.resolve(response(null));
        });

        expect(await screen.findByText(SAVE_ERROR)).toBeInTheDocument();
        expect(switchByName("Audit run complete")).toHaveAttribute("aria-checked", "true");
        for (const toggle of screen.getAllByRole("switch")) {
          expect(toggle).not.toBeDisabled();
        }
        expect(mockToastSuccess).not.toHaveBeenCalled();
      }
    );

    it("starts the next change from the confirmed value", async () => {
      await renderLoaded();
      fetchMock
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockResolvedValueOnce(response({ ...storedPrefs, emailOnRunComplete: false }));

      fireEvent.click(switchByName("Audit run complete"));
      await screen.findByText(SAVE_ERROR);

      fireEvent.click(switchByName("Audit run complete"));

      await waitFor(() => {
        expect(mockToastSuccess).toHaveBeenCalledWith("Notification settings saved");
      });
      const [first, second] = patchCalls();
      expect((first[1] as RequestInit).body).toBe(
        JSON.stringify({ emailOnRunComplete: false })
      );
      expect((second[1] as RequestInit).body).toBe(
        JSON.stringify({ emailOnRunComplete: false })
      );
      expect(screen.queryByText(SAVE_ERROR)).not.toBeInTheDocument();
      expect(switchByName("Audit run complete")).toHaveAttribute("aria-checked", "false");
    });
  });

  describe("email delivery on the instance", () => {
    it("says email is off and still saves a toggle", async () => {
      await renderLoaded({ emailConfigured: false });
      fetchMock.mockResolvedValueOnce(
        response({ ...storedPrefs, emailOnRunFailed: false })
      );

      expect(screen.getByText(EMAIL_OFF_NOTE)).toBeInTheDocument();

      fireEvent.click(switchByName("Audit run failed"));

      await waitFor(() => {
        expect(patchCalls()).toHaveLength(1);
      });
      expect((patchCalls()[0][1] as RequestInit).body).toBe(
        JSON.stringify({ emailOnRunFailed: false })
      );
      await waitFor(() => {
        expect(switchByName("Audit run failed")).toHaveAttribute("aria-checked", "false");
      });
    });

    // Only the env file turns email on, and only the admin of the instance
    // edits it. A user who cannot act gets no env key names.
    it("tells a user who cannot set up email to ask the admin", async () => {
      await renderLoaded({ emailConfigured: false });

      expect(screen.getByText(ASK_ADMIN)).toBeInTheDocument();
      expect(screen.queryByText(/RESEND_API_KEY/)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: SET_UP_EMAIL })).not.toBeInTheDocument();
    });

    it("sends the admin to the email setup in Integrations", async () => {
      const onOpenEmailSetup = vi.fn();
      await renderLoaded({ emailConfigured: false, onOpenEmailSetup });

      expect(screen.getByText(EMAIL_OFF_NOTE)).toBeInTheDocument();
      expect(screen.queryByText(ASK_ADMIN)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: SET_UP_EMAIL }));

      expect(onOpenEmailSetup).toHaveBeenCalledTimes(1);
    });

    it("shows no note when email is configured", async () => {
      await renderLoaded({ emailConfigured: true, onOpenEmailSetup: vi.fn() });

      expect(screen.queryByText(EMAIL_OFF_NOTE)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: SET_UP_EMAIL })).not.toBeInTheDocument();
    });
  });
});
