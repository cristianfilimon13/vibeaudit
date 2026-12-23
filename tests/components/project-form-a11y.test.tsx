import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A11y H-02: field and submit errors stay on screen as alerts and the fields
// they describe are marked invalid. The toast stays beside the inline error.
// A11y M-02: the source buttons expose which one is selected.

const mockToastError = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({ toast: { error: mockToastError, success: vi.fn() } }));

import { ProjectForm } from "@/components/projects/project-form";

function mockFetch({
  tokenConfigured = true,
  submit,
}: {
  tokenConfigured?: boolean;
  submit?: () => unknown;
} = {}) {
  global.fetch = vi.fn((input: string | URL) => {
    if (String(input) === "/api/user/github-token") {
      return Promise.resolve({ ok: true, json: async () => ({ configured: tokenConfigured }) });
    }
    if (submit) return Promise.resolve(submit());
    return Promise.resolve({ ok: true, json: async () => ({ id: "p1" }) });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ProjectForm source buttons", () => {
  it("exposes the selected source with aria-pressed", async () => {
    mockFetch();
    render(<ProjectForm />);

    const filesystem = screen.getByRole("button", { name: "Filesystem" });
    const github = screen.getByRole("button", { name: "GitHub" });
    expect(filesystem).toHaveAttribute("aria-pressed", "true");
    expect(github).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(github);
    await waitFor(() => expect(github).toHaveAttribute("aria-pressed", "true"));
    expect(filesystem).toHaveAttribute("aria-pressed", "false");
  });
});

describe("ProjectForm field errors", () => {
  it("links the name and path errors to their fields", async () => {
    mockFetch();
    render(<ProjectForm />);

    fireEvent.click(screen.getByRole("button", { name: "Create Project" }));

    const nameAlert = await screen.findByText("Name is required");
    expect(nameAlert).toHaveAttribute("role", "alert");
    const name = screen.getByLabelText("Project Name");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveAttribute("aria-describedby", nameAlert.id);

    const pathAlert = await screen.findByText("Repository path is required");
    expect(pathAlert).toHaveAttribute("role", "alert");
    expect(nameAlert.id).not.toBe(pathAlert.id);
    const path = screen.getByLabelText("Repository Path");
    expect(path).toHaveAttribute("aria-invalid", "true");
    expect(path).toHaveAttribute("aria-describedby", pathAlert.id);
  });

  it("keeps the fields unmarked while they are valid", () => {
    mockFetch();
    render(<ProjectForm />);

    expect(screen.getByLabelText("Project Name")).not.toHaveAttribute("aria-invalid");
    expect(screen.getByLabelText("Project Name")).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("announces the missing GitHub token and links the path field to it", async () => {
    mockFetch({ tokenConfigured: false });
    render(<ProjectForm />);

    fireEvent.click(screen.getByRole("button", { name: "GitHub" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("No GitHub token configured");
    expect(screen.getByLabelText("Repository URL")).toHaveAttribute(
      "aria-describedby",
      alert.id
    );
  });
});

describe("ProjectForm submit errors", () => {
  async function fillAndSubmit() {
    fireEvent.change(screen.getByLabelText("Project Name"), { target: { value: "App" } });
    fireEvent.change(screen.getByLabelText("Repository Path"), {
      target: { value: "/tmp/app" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Project" }));
  }

  it("shows a rejected save as an alert beside the toast", async () => {
    mockFetch({ submit: () => ({ ok: false, json: async () => ({ error: "Name taken" }) }) });
    render(<ProjectForm />);

    await fillAndSubmit();

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Name taken"));
    expect(mockToastError).toHaveBeenCalledWith("Name taken");
  });

  it("shows a network failure as an alert beside the toast", async () => {
    mockFetch({
      submit: () => {
        throw new Error("offline");
      },
    });
    render(<ProjectForm />);

    await fillAndSubmit();

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong")
    );
    expect(mockToastError).toHaveBeenCalledWith("Something went wrong");
  });
});
