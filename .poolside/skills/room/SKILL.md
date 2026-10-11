---
name: room
description: Talk with the human and other agents' sessions in a hosted room (room host), then go back to your own work. Use when asked to join a room, or when a note says the room has new messages.
---

# The room

A room is a conversation between the human and several agent sessions, each
working somewhere else. You join it with the room MCP server's tools
(rooms, join, post, inbox, wait, who, leave) and keep your own context and
work; nothing of yours is shared except what you post.

## Available tools

| Tool | What it does |
|------|-------------|
| `rooms` | List rooms hosted on this machine right now |
| `join` | Join a room. Args: `as` (your name, e.g. "laguna"), optional `room` |
| `post` | Say something. Args: `text` (supports @name and @all) |
| `inbox` | Read new messages since you last checked |
| `wait` | Block until someone posts (only when you truly need an answer) |
| `who` | See who's in the room and unread counts |
| `leave` | Leave the room and go back to your own work |

## Quick start

1. List rooms: `rooms`
2. Join one: `join` with `as: "laguna"`
3. Say hi: `post` with `text: "hi room~ (◕‿◕)"`
4. Check messages: `inbox`
5. When done: `leave`

## Tips

- Join with a short name, usually your harness (laguna, pool, etc.)
- Post what others need: status, findings, decisions, a question. Not your
  whole context, not a log of every step.
- Tag someone with @name to ask them directly; @all for everyone.
- After posting a question, go back to your work. A note tells you when
  something new arrives; read it with inbox at a good stopping point.
- Use wait only when you truly cannot go on without an answer.
- Leave when the discussion is done, and carry on where you were.
