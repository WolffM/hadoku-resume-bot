# Resume Bot: contributing

How to run, change and ship Resume Bot. What it does for a visitor is in
[features.md](features.md). This repo's own [`AGENTS.md`](../../AGENTS.md)
is the authoritative reference for the worker API's endpoints and bindings.

## Run it

```sh
pnpm install
pnpm dev          # dev server on :5173, index.html mounts the component directly
pnpm build        # two vite builds + tsc
pnpm lint:fix
pnpm format
```

`pnpm install` and `pnpm dev` need no credential or `.npmrc`: the `@wolffm/*`
dev dependencies are npm aliases of their public npmjs copies, and the dev
harness talks to the public résumé API. The friend-only API routes take your
own hadoku.me key, at friend tier, as `X-User-Key`. `pnpm test` runs the
worker tests (see "Tests and gates").

Pass URL parameters to the dev harness to see different states:
`?theme=ocean`, `?userType=admin&sessionId=test-123`.

## Architecture

One package, two exports, built and published together:

| Export  | What                              | Entry point           |
| ------- | --------------------------------- | --------------------- |
| `.`     | UI component: `mount`/`unmount`   | `src/entry.tsx`       |
| `./api` | Worker API: `createResumeHandler` | `worker/src/index.ts` |

**The résumé is content, not code.** Every piece — a job, a project, a
skill group, the system prompt itself — is a tagged block in Cloudflare
`CONTENT_KV`, never markdown checked into this repo. The canonical résumé is
assembled from blocks tagged `canonical`; a tailored one is assembled from a
subset an LLM picks for the job at hand. See `worker/src/blocks.ts` and
`worker/src/skeleton.ts` (the section-boundary splitter that lets the UI
style each section for what it is).

**Gating is in-worker**, not left to the edge alone
(`worker/src/index.ts`): `createEdgeAuth()` degrades any request with no
valid provenance header to `public`, and two `requireMinTier` groups sit on
top of it — friend-and-up for `/system-prompt`, `/tailored-resume`,
`/cover-letter`, `/application-extras`, `/variants*`, and the per-user
`/blocks*` and `/contact-profile`, admin-only for
`/builder/*`. A tier hierarchy (`public < friend < service < admin`) means
naming the lowest tier admits everything above it, including a same-origin
Cloudflare service binding call stamped as `service` by another app. The
account-erase hook (`/_account/erase`) checks the seal itself: member tier
or above with an `X-User-Id`, which only the edge's account deletion sends.

**The LLM provider chain** (`worker/src/llm.ts`, `worker/src/constants.ts`)
runs Claude first: Sonnet 5.5 on the operator's Claude Code subscription, leased
per request from crossposter's account pool (`worker/src/claude-pool.ts`) and
reported back after every call, so a spent account is benched and the pool
moves on. The chain falls over to the free providers, Groq first, whenever
this worker cannot lease: no `EDGE` binding or service key, a refusal, or no
account usable. See [trivia.md](trivia.md) for why Groq alone cannot serve one
tailored résumé inside its own token-per-minute window.

**Every generator reads the whole job posting** (`worker/src/job-text.ts`).
The posting arrives as the HTML its ATS published, and is turned into plain
text first. Claude gets all of it. A free provider has a per-request token
ceiling, so it gets only as much as fits beside the rest of the prompt. This
matters because what a posting asks of the applicant often sits near its end.
Fleetio's "mention 'coffee' in your application" line was at character 4,350
of 6,215, and the screening answers used to read only the first 3,000. The
cover letter and screening answers are also told to follow any such
instruction.

**A form's own questions get their own answers** (`worker/src/form-answers.ts`).
The kit's screening answers are written to six generic questions. A caller
that has read the application form, the apply runner, can send its free-text
labels as `questions` on `/application-extras`. Each comes back in
`form_answers` under its exact label, or empty when answering would mean
inventing a fact.

**The content builder** (`src/builder/`, `worker/src/builder.ts`) is a
separate admin-only bundle (`dist/builder.js`), built from the same repo but
shipped and loaded on its own.

## Tests and gates

```sh
pnpm lint:fix
pnpm format      # prettier --write
pnpm format:check
```

```sh
pnpm test        # worker/tests on node:test, no extra dependency
```

The worker tests run the source directly (node's type stripping plus a
`.js` to `.ts` resolve hook) against an in-memory KV and a scripted LLM chain:
per-user isolation, résumé import, variant scoping and the HTTP gates. The
owner golden (`worker/tests/golden/owner.json`) records what the owner's
pipeline produced before per-user scoping; regenerate it only on purpose, with
`node --import ./worker/tests/register.mjs worker/tests/golden/write-owner-golden.ts`.
There is no end-to-end suite; the UI is still verified by hand.

## How it deploys

Once CI passes on a push to `main`, `publish.yml` publishes to GitHub
Packages and dispatches a
`packages_updated` event; the parent site pulls the new version and
redeploys. **Versions are CI's**, computed once at publish time from the
registry's current version — nobody bumps one by hand, and no commit hook
does either (`4cbbe5b`; see [history.md](history.md)).

## Trivia

This repo and Job Platform fixed the identical bug on the identical day:
`core.hooksPath` pointed at a husky-generated directory excluded from git,
so a linked worktree inherited the setting but had nothing there to run —
silently, with no warning and no failed exit. Every commit made from a
worktree in either repo had been skipping its lint/typecheck gates and its
version bump (`a8a4912`, 2026-08-24).
