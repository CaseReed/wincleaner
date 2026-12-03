import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface SpaceRoot { name: string; path: string; bytes: number; files: number }
export interface SpaceFile { index: number; path: string; bytes: number; modified: number | null }
export interface SpaceFolder { index: number; path: string; bytes: number; files: number }
export interface SpaceResult {
  scan_id: number;
  scope: SpaceRoot | null;
  roots: SpaceRoot[];
  files: SpaceFile[];
  folders: SpaceFolder[];
  skipped_files: number;
  skipped_roots: string[];
}
export interface SpaceProgress { done: number; total: number; root: string; total_bytes: number }
export type RevealKind = "file" | "folder";
export type ExploreKind = "overview" | "root" | "folder";

/** A fresh overview of the six known folders, with bounded rankings. */
export function spaceScan(): Promise<SpaceResult> { return invoke("space_scan"); }
/** Every result changes the generation: old row indices are refused. */
export function spaceExplore(scanId: number, kind: ExploreKind, index: number): Promise<SpaceResult> {
  return invoke("space_explore", { scanId, kind, index });
}
export function spaceReveal(kind: RevealKind, index: number, scanId: number): Promise<void> {
  return invoke("space_reveal", { kind, index, scanId });
}
export function onSpaceProgress(cb: (progress: SpaceProgress) => void): Promise<() => void> {
  return listen<SpaceProgress>("space-progress", (event) => cb(event.payload));
}
