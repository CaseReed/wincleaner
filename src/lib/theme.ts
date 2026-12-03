export const THEME_KEY = "wincleaner.theme";

/// The remembered choice wins; otherwise we follow the system theme.
export function initialDark(): boolean {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "dark") return true;
    if (stored === "light") return false;
  } catch {
    // localStorage unavailable: fall back to the system theme.
  }
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

/// Called before React mounts: App's effect only runs after the first paint,
/// so a dark profile would otherwise flash the light theme at every launch.
export function applyInitialTheme() {
  document.documentElement.classList.toggle("dark", initialDark());
}
