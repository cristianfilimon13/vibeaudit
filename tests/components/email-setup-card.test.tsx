import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The super-admin's view of the instance email. The super-admin turns email on
// here: the Resend key and the sender go to the server, the key comes back only
// masked. The page refreshes after each change, so the Notifications note follows.
const mockRefresh = vi.hoisted(() => vi.fn());
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
vi.mock("sonner", () => ({ toast: mockToast }));

import { EmailSetupCard } from "@/components/settings/email-setup-card";
import type { EmailSetup } from "@/lib/notifications/email-setup";

const SENDER = "VibeAudit <audits@mail.acme.dev>";
const ENV_SENDER = "VibeAudit <env@mail.acme.dev>";
const PLACEHOLDER_SENDER = "VibeAudit <notifications@example.com>";
const SAVE_BEFORE_TEST = "Save changes before sending a test email.";
const PLACEHOLDER_WARNING =
  "The sender is on example.com. Resend cannot verify that domain, so it rejects every send.";

const OFF: EmailSetup = {
  source: null,
  maskedKey: null,
  sender: PLACEHOLDER_SENDER,
  senderIsPlaceholder: true,
  envKeySet: false,
  savedKeyUnreadable: false,
};
const SAVED: EmailSetup = {
  source: "settings",
  maskedKey: "re_...efgh",
  sender: SENDER,
  senderIsPlaceholder: false,
  envKeySet: false,
  savedKeyUnreadable: false,
};
const FROM_ENV: EmailSetup = { ...SAVED, source: "env", maskedKey: "re_...7890", envKeySet: true };

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("EmailSetupCard — turning email on", () => {
  it("offers a key and a sender field while email is off", () => {
    render(<EmailSetupCard setup={OFF} />);

    expect(screen.getByText("Off")).toBeInTheDocument();
    expect(screen.getByLabelText("Resend API key")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("Resend API key")).toHaveValue("");
    // The example.com default never prefills the field: Resend rejects it.
    expect(screen.getByLabelText("Sender")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Turn email on" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Send test email" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove saved key" })).not.toBeInTheDocument();
  });

  it("saves the key and the sender, then refreshes the page", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(SAVED));
    render(<EmailSetupCard setup={OFF} />);

    fireEvent.change(screen.getByLabelText("Resend API key"), {
      target: { value: "re_live_key_abcdefgh" },
    });
    fireEvent.change(screen.getByLabelText("Sender"), { target: { value: SENDER } });
    fireEvent.click(screen.getByRole("button", { name: "Turn email on" }));

    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/email",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ apiKey: "re_live_key_abcdefgh", sender: SENDER }),
      })
    );
    expect(mockToast.success).toHaveBeenCalled();
    expect(screen.getByLabelText("Resend API key")).toHaveValue("");
  });

  it("shows the server's reason and keeps the page when the save fails", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: "Use a sender on a domain you verified in Resend." }, 400)
    );
    render(<EmailSetupCard setup={OFF} />);

    fireEvent.change(screen.getByLabelText("Resend API key"), {
      target: { value: "re_live_key_abcdefgh" },
    });
    fireEvent.change(screen.getByLabelText("Sender"), { target: { value: SENDER } });
    fireEvent.click(screen.getByRole("button", { name: "Turn email on" }));

    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith(
        "Use a sender on a domain you verified in Resend."
      )
    );
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});

describe("EmailSetupCard — email on", () => {
  it("shows the masked key saved here, the sender and the actions", () => {
    render(<EmailSetupCard setup={SAVED} />);

    expect(screen.getByText("On")).toBeInTheDocument();
    expect(screen.getByText("re_...efgh")).toBeInTheDocument();
    expect(screen.getByText("Saved here")).toBeInTheDocument();
    expect(screen.getByLabelText("Sender")).toHaveValue(SENDER);
    expect(screen.getByLabelText("Resend API key")).toHaveAttribute(
      "placeholder",
      "Leave empty to keep the saved key"
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send test email" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove saved key" })).toBeInTheDocument();
  });

  it("says the saved key wins when the env file has one too", () => {
    render(<EmailSetupCard setup={{ ...SAVED, envKeySet: true }} />);

    expect(
      screen.getByText("The env file also sets RESEND_API_KEY. The key saved here wins.")
    ).toBeInTheDocument();
  });

  it("names the env file as the source and offers no remove for it", () => {
    render(<EmailSetupCard setup={FROM_ENV} />);

    expect(screen.getByText("From the env file")).toBeInTheDocument();
    expect(
      screen.getByText("A key you save here replaces the one in the env file.")
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove saved key" })).not.toBeInTheDocument();
  });

  it("sends a test email and names the address", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ to: "admin@acme.dev" }));
    render(<EmailSetupCard setup={SAVED} />);

    fireEvent.click(screen.getByRole("button", { name: "Send test email" }));

    await waitFor(() =>
      expect(mockToast.success).toHaveBeenCalledWith("Test email sent to admin@acme.dev")
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/email/test",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("removes the saved key, then refreshes the page", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(OFF));
    render(<EmailSetupCard setup={SAVED} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove saved key" }));

    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/email",
      expect.objectContaining({ method: "DELETE" })
    );
  });

  // An edit typed after the click is never sent, so the save would drop it.
  it("locks both fields while a save runs", async () => {
    let finishSave!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (finishSave = resolve)));
    render(<EmailSetupCard setup={SAVED} />);

    fireEvent.change(screen.getByLabelText("Sender"), {
      target: { value: "Audits <audits@acme.dev>" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(screen.getByLabelText("Resend API key")).toBeDisabled();
    expect(screen.getByLabelText("Sender")).toBeDisabled();

    finishSave(jsonResponse(SAVED));
    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1));
    // The refresh runs in a transition: the fields unlock when it ends.
    await waitFor(() => expect(screen.getByLabelText("Sender")).toBeEnabled());
  });

  // The test email goes out with the saved setup, not with the fields on screen.
  it.each([
    ["a new key", "Resend API key", "re_new_key_12345678"],
    ["a new sender", "Sender", "Audits <audits@acme.dev>"],
  ])("asks to save first while %s is not saved yet", (_case, field, value) => {
    render(<EmailSetupCard setup={SAVED} />);
    expect(screen.queryByText(SAVE_BEFORE_TEST)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(field), { target: { value } });

    expect(screen.getByRole("button", { name: "Send test email" })).toBeDisabled();
    expect(screen.getByText(SAVE_BEFORE_TEST)).toBeInTheDocument();
  });

  it("offers the test again when the fields are back to the saved setup", () => {
    render(<EmailSetupCard setup={SAVED} />);
    const senderField = screen.getByLabelText("Sender");

    fireEvent.change(senderField, { target: { value: "Audits <audits@acme.dev>" } });
    fireEvent.change(senderField, { target: { value: SENDER } });

    expect(screen.getByRole("button", { name: "Send test email" })).toBeEnabled();
    expect(screen.queryByText(SAVE_BEFORE_TEST)).not.toBeInTheDocument();
  });

  it("shows the sender email now goes out from after the setup changes", () => {
    const { rerender } = render(<EmailSetupCard setup={SAVED} />);
    expect(screen.getByLabelText("Sender")).toHaveValue(SENDER);

    // After Remove, the refresh brings the sender of the env file.
    rerender(<EmailSetupCard setup={{ ...FROM_ENV, sender: ENV_SENDER }} />);
    expect(screen.getByLabelText("Sender")).toHaveValue(ENV_SENDER);

    // With no env key, the example.com default comes back: the field stays empty.
    rerender(<EmailSetupCard setup={OFF} />);
    expect(screen.getByLabelText("Sender")).toHaveValue("");
  });
});

describe("EmailSetupCard — warnings", () => {
  it("warns when the sender is the example.com placeholder", () => {
    render(<EmailSetupCard setup={{ ...FROM_ENV, sender: PLACEHOLDER_SENDER, senderIsPlaceholder: true }} />);

    expect(screen.getByText(PLACEHOLDER_WARNING)).toBeInTheDocument();
  });

  it("explains a saved key that cannot be read and offers to remove it", () => {
    render(<EmailSetupCard setup={{ ...OFF, savedKeyUnreadable: true }} />);

    expect(
      screen.getByText(
        "The saved key cannot be read: AUTH_SECRET changed after it was saved. Paste the key again, or remove it."
      )
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove saved key" })).toBeInTheDocument();
  });
});

describe("EmailSetupCard — focus target", () => {
  it("is a focus target for the link from the Notifications tab", () => {
    render(<EmailSetupCard setup={OFF} />);

    const card = document.getElementById("email-setup");
    expect(card).not.toBeNull();
    expect(card).toHaveAttribute("tabindex", "-1");
    expect(card).toHaveAccessibleName("Email");
  });
});
