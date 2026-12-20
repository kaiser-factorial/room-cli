// Tests make their own git repos and authors. Run from inside a seat's desk, the seat's
// GIT_AUTHOR_* / GIT_COMMITTER_* would win over the tests' -c user.name, so clear them.
for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
  delete process.env[k];
}

// Never write fixture memberships to a real session directory or inherit its chat identity.
for (const key of ["ROOM_MEMBERS_DIR", "ROOM_CHAT_ID", "ROOM_SEAT", "CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID", "ROOM_WAKE_FROM", "ROOM_WAKE_ADAPTER"]) {
  delete process.env[key];
}
