/// Update-check bookkeeping, kept pure so the rules can be tested without
/// rendering the panel or touching the network: release notes are flattened to
/// plain text here, and the "tell the user once per version" rule lives here
/// too.

import type { TranslationKey } from "@/i18n";

export const AUTO_CHECK_KEY = "wincleaner.autoCheckUpdates";
export const LAST_NOTIFIED_KEY = "wincleaner.lastNotifiedVersion";
export const PENDING_UPDATE_KEY = "wincleaner.pendingUpdate";

/// Flattens a GitHub release body into text.
///
/// Release notes are attacker-influenced markdown if the answer is ever
/// spoofed, so nothing is ever *rendered*: no markdown dependency, no HTML, no
/// `dangerouslySetInnerHTML` (docs/design-updater.md §3). This only removes the
/// three markers that read badly as raw text — headings, link targets and
/// backticks — and leaves every other character exactly as it came.
export function toPlainText(notes: string): string {
  return notes
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`/g, "");
}

/// One toast per newer version, not one per launch.
export function shouldNotify(lastNotified: string | null, latest: string | null): boolean {
  return latest !== null && latest !== "" && lastNotified !== latest;
}

/// The translation key of every failure, keyed by the stable code
/// `src-tauri/src/update.rs` sends across the IPC boundary. An unknown code
/// reads as offline, which is true of a broken IPC call too.
export function updateErrorKey(code: string): TranslationKey {
  switch (code) {
    case "not-available":
    case "rate-limited":
    case "malformed":
      return `updates.error.${code}`;
    default:
      return "updates.error.offline";
  }
}

/// The translation key of every install failure, keyed by the stable code
/// `src-tauri/src/update_install.rs` sends. An unknown code is a plain
/// failure.
export function installErrorKey(code: string): TranslationKey {
  switch (code) {
    case "operation-in-progress":
      return "updates.install.error.busy";
    case "not-installable":
    case "no-package":
    case "changed":
    case "offline":
    case "signature":
      return `updates.install.error.${code}`;
    default:
      return "updates.install.error.failed";
  }
}

/// The download's share done, 0 to 100, or null while the size is unknown.
export function progressPercent(downloaded: number, total: number | null): number | null {
  if (total === null || total <= 0) return null;
  return Math.min(100, Math.floor((downloaded / total) * 100));
}

/// Off unless the user has explicitly turned it on: an application whose
/// headline promise is "no network access" does not get to opt itself in.
export function readAutoCheck(): boolean {
  try {
    return localStorage.getItem(AUTO_CHECK_KEY) === "true";
  } catch {
    // localStorage unavailable: stay off, which is the safe answer.
    return false;
  }
}

/// Whether the user has ever answered, here or with the Settings switch. Until
/// they have, the first-launch row asks them once (docs/design-updater.md §1).
/// Unreadable storage counts as answered: a question that can never be
/// remembered would come back at every start.
export function autoCheckAnswered(): boolean {
  try {
    return localStorage.getItem(AUTO_CHECK_KEY) !== null;
  } catch {
    return true;
  }
}

export function writeAutoCheck(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_CHECK_KEY, enabled ? "true" : "false");
  } catch {
    // Nothing to do: the choice still holds for this session.
  }
}

export function readLastNotified(): string | null {
  try {
    return localStorage.getItem(LAST_NOTIFIED_KEY);
  } catch {
    return null;
  }
}

export function markNotified(version: string): void {
  try {
    localStorage.setItem(LAST_NOTIFIED_KEY, version);
  } catch {
    // Nothing to do: the toast may show once more on the next launch.
  }
}

/// The version an install was started for, written just before the
/// installer takes over. The next start compares it with its own version:
/// equal is a finished update (the What's new notice says so already),
/// anything else is an install that did not complete.
export function markPendingUpdate(version: string): void {
  try {
    localStorage.setItem(PENDING_UPDATE_KEY, version);
  } catch {
    // Nothing to do: only the "did not complete" notice is lost.
  }
}

export function clearPendingUpdate(): void {
  try {
    localStorage.removeItem(PENDING_UPDATE_KEY);
  } catch {
    // Nothing to do.
  }
}

/// Reads and clears the marker: the notice is shown once, on the start right
/// after the attempt. Returns the version that failed to install, or null.
export function takeFailedUpdate(current: string): string | null {
  let pending: string | null;
  try {
    pending = localStorage.getItem(PENDING_UPDATE_KEY);
  } catch {
    return null;
  }
  if (pending === null) return null;
  clearPendingUpdate();
  return pending === current ? null : pending;
}
