/** Validate the local Git worktrees named by a global managed-room record. */
import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ManagedEpisode, ManagedRoomRecord } from "./managed-store.js";

type Identity = Pick<ManagedRoomRecord, "id" | "name">;

function safeSegment(value: string): boolean {
  return typeof value === "string" && value.length > 0 && value !== "." && value !== ".." && !/[\x00-\x1f/\\]/.test(value);
}

/** An absent component is fine before a worktree is created; a link is not. */
function assertPlainDirectories(paths: string[]): void {
  for (const path of paths) {
    let entry;
    try { entry = lstatSync(path); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(`unsafe room worktree directory at ${path}`);
    }
  }
}

/** New episodes use .room/<room-id>/<episode-id>; imports keep .room/<name>. */
export function assertManagedWorktreeRoot(room: Identity, episode: ManagedEpisode): string {
  if (!safeSegment(room.id) || !safeSegment(room.name) || !safeSegment(episode.id)) {
    throw new Error("unsafe room worktree identity");
  }
  const cwd = realpathSync(episode.cwd);
  if (cwd !== resolve(episode.cwd)) throw new Error("unsafe room project directory");
  const local = join(cwd, ".room");
  const expected = episode.legacyDir ? join(local, room.name) : join(local, room.id, episode.id);
  if (typeof episode.worktreeDir !== "string" || resolve(episode.worktreeDir) !== expected ||
      (episode.legacyDir && resolve(episode.legacyDir) !== expected)) {
    throw new Error("room worktree directory is outside the expected project room path");
  }
  assertPlainDirectories(episode.legacyDir ? [local, expected] : [local, join(local, room.id), expected]);
  return expected;
}

/** A saved desk path must name exactly that seat's local desk, with no links. */
export function assertManagedWorktreePath(room: Identity, episode: ManagedEpisode, path: string, seat?: string): string {
  const root = assertManagedWorktreeRoot(room, episode);
  if (seat !== undefined && !safeSegment(seat)) throw new Error("unsafe room seat name");
  const expected = seat === undefined ? join(root, "trunk") : join(root, "desks", seat);
  if (typeof path !== "string" || resolve(path) !== expected) {
    throw new Error("outside the recorded room worktree directory");
  }
  assertPlainDirectories(seat === undefined ? [expected] : [join(root, "desks"), expected]);
  return expected;
}
