import { afterEach, describe, expect, it, vi } from "vitest";

/// What the page looked like when React was handed the tree: the first paint
/// can happen before any effect of App runs.
const darkAtRender = vi.hoisted(() => ({ value: null as boolean | null }));

vi.mock("react-dom/client", () => ({
  default: {
    createRoot: () => ({
      render: () => {
        darkAtRender.value = document.documentElement.classList.contains("dark");
      },
    }),
  },
}));
vi.mock("./App", () => ({ default: () => null }));

afterEach(() => {
  document.documentElement.classList.remove("dark");
  localStorage.clear();
  darkAtRender.value = null;
  vi.resetModules();
});

describe("startup", () => {
  it("applies the remembered dark theme before React mounts", async () => {
    localStorage.setItem("wincleaner.theme", "dark");
    document.body.innerHTML = '<div id="root"></div>';
    await import("./main");
    expect(darkAtRender.value).toBe(true);
  });

  it("leaves a remembered light theme light", async () => {
    document.documentElement.classList.add("dark");
    localStorage.setItem("wincleaner.theme", "light");
    document.body.innerHTML = '<div id="root"></div>';
    await import("./main");
    expect(darkAtRender.value).toBe(false);
  });
});
