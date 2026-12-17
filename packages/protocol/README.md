# Room protocol

Pure ESM and TypeScript declarations for hosted Room messages. The package is private during local trials. There are no runtime dependencies, connections or storage.

```js
import { createMessage, resolveReply } from "@kaiser-factorial/room-protocol"

const thread = new Map()
const lookup = id => thread.get(id)
const names = ["Data", "Training"]
const question = createMessage({ id: 1, from: "Data", text: "@Training Ready?", at: new Date().toISOString() }, names, lookup)
thread.set(question.id, question)
const answer = createMessage({ id: 2, from: "Training", text: "Yes", at: new Date().toISOString(), re: 1 }, names, lookup)
const quote = resolveReply(answer.re, lookup)
```

Scope the lookup to what this participant can read in one conversation. Mentions guide attention. Every member of a hosted Room can read its transcript. Store the parent ID and derive the quote on read. `readMessage` discards supplied snippets. `resolveReply` also works with string IDs in other applications.

From the repository root run `pnpm install`, `pnpm test` and `pnpm --filter @kaiser-factorial/room-protocol pack`. Inspect the archive before sharing. Bump the version for a changed distribution.
