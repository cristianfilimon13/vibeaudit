import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildFilename,
  buildZipFilename,
  EndpointDownloadError,
  sanitizeFilename,
  triggerEndpointDownload,
} from "@/lib/audit-export";

describe("sanitizeFilename", () => {
  it("lowercases and replaces non-alphanumeric runs", () => {
    expect(sanitizeFilename("My/Cool Project!")).toBe("my-cool-project");
  });
});

describe("buildFilename", () => {
  it("builds filenames with sanitized project + domain short + date", () => {
    expect(buildFilename("My Project", "SECURITY", "2026-05-27")).toBe(
      "my-project_sec_2026-05-27.md",
    );
  });

  it("falls back to the raw lowercased domain when no metadata exists", () => {
    expect(buildFilename("Proj", "CUSTOM_DOMAIN", "2026-05-27")).toBe(
      "proj_custom_domain_2026-05-27.md",
    );
  });
});

describe("buildZipFilename", () => {
  it("includes run-{N} when runNumber is provided", () => {
    expect(buildZipFilename("My Project", "2026-05-27", 5)).toBe(
      "my-project_audit_run-5_2026-05-27.zip",
    );
  });

  it("includes run-{N} when runNumber is 0", () => {
    expect(buildZipFilename("Proj", "2026-05-27", 0)).toBe(
      "proj_audit_run-0_2026-05-27.zip",
    );
  });

  it("omits run-{N} when runNumber is null", () => {
    expect(buildZipFilename("Foo Bar", "2026-05-27", null)).toBe(
      "foo-bar_audit_2026-05-27.zip",
    );
  });

  it("omits run-{N} when runNumber is undefined", () => {
    expect(buildZipFilename("Foo", "2026-05-27")).toBe(
      "foo_audit_2026-05-27.zip",
    );
  });

  it("sanitizes special chars in project name", () => {
    expect(buildZipFilename("My/Cool Project!", "2026-01-01", null)).toBe(
      "my-cool-project_audit_2026-01-01.zip",
    );
  });

  it("appends the severities of a filtered export", () => {
    expect(buildZipFilename("Foo", "2026-05-27", null, ["HIGH", "INFO"])).toBe(
      "foo_audit_2026-05-27_high-info.zip",
    );
  });

  it("appends nothing for an empty severity list", () => {
    expect(buildZipFilename("Foo", "2026-05-27", 2, [])).toBe(
      "foo_audit_run-2_2026-05-27.zip",
    );
  });
});

describe("triggerEndpointDownload", () => {
  const fetchMock = vi.fn();
  let clickedHref: string | null;
  let clickedDownload: string | null;
  let clickSpy: ReturnType<typeof vi.spyOn>;

  function mockResponse({
    ok = true,
    status = 200,
    contentDisposition = null,
  }: {
    ok?: boolean;
    status?: number;
    contentDisposition?: string | null;
  }): Response {
    return {
      ok,
      status,
      headers: { get: (name: string) => (name === "Content-Disposition" ? contentDisposition : null) },
      blob: async () => new Blob(["report-bytes"], { type: "application/zip" }),
    } as unknown as Response;
  }

  beforeEach(() => {
    clickedHref = null;
    clickedDownload = null;
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:mock-url"),
      revokeObjectURL: vi.fn(),
    });
    clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        clickedHref = this.href;
        clickedDownload = this.download;
      });
  });

  afterEach(() => {
    clickSpy.mockRestore();
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it("downloads the blob using the quoted Content-Disposition filename", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({ contentDisposition: 'attachment; filename="proj_audit_2026-05-27.zip"' }),
    );

    await triggerEndpointDownload("/api/runs/run-1/export");

    expect(fetchMock).toHaveBeenCalledWith("/api/runs/run-1/export");
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(clickedDownload).toBe("proj_audit_2026-05-27.zip");
    expect(clickedHref).toContain("blob:mock-url");
  });

  it("parses an unquoted Content-Disposition filename", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({ contentDisposition: "attachment; filename=report.md" }),
    );

    await triggerEndpointDownload("/api/runs/run-1/export?domain=SECURITY");

    expect(clickedDownload).toBe("report.md");
  });

  it("uses the fallback filename when no Content-Disposition header is present", async () => {
    fetchMock.mockResolvedValue(mockResponse({ contentDisposition: null }));

    await triggerEndpointDownload("/api/runs/run-1/export", "custom-fallback");

    expect(clickedDownload).toBe("custom-fallback");
  });

  it("throws on a non-OK response and never triggers a download", async () => {
    fetchMock.mockResolvedValue(mockResponse({ ok: false, status: 404 }));

    await expect(triggerEndpointDownload("/api/runs/missing/export")).rejects.toThrow(
      "Download failed (404)",
    );
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it("the error carries the HTTP status so a caller can tell a 404 apart", async () => {
    fetchMock.mockResolvedValue(mockResponse({ ok: false, status: 404 }));

    const error = await triggerEndpointDownload("/api/runs/missing/export").catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(EndpointDownloadError);
    expect((error as EndpointDownloadError).status).toBe(404);
  });
});
