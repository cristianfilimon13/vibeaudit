import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The settings form edits only name, branch and description. The source of a
// project changes through Change source, and the API refuses any other key on
// the generic PATCH, so the form must neither show a source field nor send one.

const mockToastSuccess = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({
  toast: { success: mockToastSuccess, error: mockToastError },
}));

import { ProjectForm } from "@/components/projects/project-form";

const fetchMock = vi.fn();

function patchCalls() {
  return fetchMock.mock.calls.filter(
    ([, init]) => (init as RequestInit | undefined)?.method === "PATCH"
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  fetchMock.mockImplementation((input: string | URL) => {
    if (String(input) === "/api/user/github-token") {
      return Promise.resolve({ ok: true, json: async () => ({ configured: true }) });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({ id: "p1", slug: "renamed" }),
    });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
});

function renderEditForm(onSuccess = vi.fn()) {
  render(
    <ProjectForm
      mode="edit"
      projectId="p1"
      defaultValues={{ name: "App", branch: "main", description: "Old" }}
      onSuccess={onSuccess}
    />
  );
  return onSuccess;
}

describe("ProjectForm in edit mode", () => {
  it("shows name, branch and description, and no source field", () => {
    renderEditForm();

    const fields = screen.getAllByRole("textbox");
    expect(fields.map((field) => field.getAttribute("id"))).toEqual([
      "name",
      "branch",
      "description",
    ]);
    expect(screen.getByLabelText("Project Name")).toHaveValue("App");
    expect(screen.getByLabelText("Branch")).toHaveValue("main");
    expect(screen.getByLabelText("Description (optional)")).toHaveValue("Old");

    expect(screen.queryByLabelText(/Repository/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Repository Source/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Filesystem" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "GitHub" })).not.toBeInTheDocument();
    expect(
      document.querySelector(
        'input[name="repoPath"], input[name="repoType"], input[name="installationId"], input[name="githubRepoId"]'
      )
    ).toBeNull();
  });

  it("sends exactly name, branch and description to the project PATCH", async () => {
    const onSuccess = renderEditForm();

    fireEvent.change(screen.getByLabelText("Description (optional)"), {
      target: { value: "New description" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(patchCalls()).toHaveLength(1));
    const [url, init] = patchCalls()[0] as [string, RequestInit];
    expect(url).toBe("/api/projects/p1");
    const body = JSON.parse(init.body as string);
    expect(Object.keys(body).sort()).toEqual(["branch", "description", "name"]);
    expect(body).toEqual({ name: "App", branch: "main", description: "New description" });

    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith({ id: "p1", slug: "renamed" }));
    expect(mockToastSuccess).toHaveBeenCalledWith("Project updated");
  });

  it("sends an empty description when the project has none", async () => {
    render(
      <ProjectForm mode="edit" projectId="p1" defaultValues={{ name: "App", branch: "main" }} />
    );

    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => expect(patchCalls()).toHaveLength(1));
    const body = JSON.parse((patchCalls()[0][1] as RequestInit).body as string);
    expect(body).toEqual({ name: "App", branch: "main", description: "" });
  });

  it("does not save an empty name", async () => {
    renderEditForm();

    fireEvent.change(screen.getByLabelText("Project Name"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    const alert = await screen.findByText("Name is required");
    expect(alert).toHaveAttribute("role", "alert");
    expect(screen.getByLabelText("Project Name")).toHaveAttribute("aria-describedby", alert.id);
    expect(patchCalls()).toHaveLength(0);
  });

  it("does not save a branch with invalid characters", async () => {
    renderEditForm();

    fireEvent.change(screen.getByLabelText("Branch"), { target: { value: "bad branch" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    const alert = await screen.findByText("Branch contains invalid characters");
    expect(alert).toHaveAttribute("role", "alert");
    expect(screen.getByLabelText("Branch")).toHaveAttribute("aria-invalid", "true");
    expect(patchCalls()).toHaveLength(0);
  });

  it("shows a refused save as an alert beside the toast", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve({ ok: false, json: async () => ({ error: "Validation failed" }) })
    );
    renderEditForm();

    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Validation failed")
    );
    expect(mockToastError).toHaveBeenCalledWith("Validation failed");
  });
});
