# Quire

[![project tokens](https://img.shields.io/badge/built%20with-491M%20tokens-10b981?style=flat&labelColor=18181b)](https://github.com/Leonezz/token-island)
[![author tokens](https://tokens.zhuwenq.cc/u/leonezz/badge.svg?metric=tokens&label=author%20tokens&theme=auto)](https://github.com/Leonezz/token-island)

[Quire for Mac](https://quire-app.zhuwenq.cc/) is a quiet place to read everything you subscribe to.

Read RSS feeds, email newsletters, arXiv papers, PDFs, and transcripts from YouTube and podcasts in one app. Quire remembers where you were and keeps your highlights and notes on your Mac.

[Subscribe to feeds and newsletters](https://quire-app.zhuwenq.cc/rss-reader-mac/) · [Annotate a PDF and copy notes as Markdown](https://quire-app.zhuwenq.cc/pdf-reader-mac/)

*A quire is a gathering of folded sheets, the unit a book is bound from.*

![Quire reading a blog post, with the library on the left and the contents rail beside the text](docs/launch/screenshots/2-reader.png)

## What it does

**One reading surface for every source.** Paste a link or drop a file. Web articles are extracted and re-typeset: title, author, date, body, code, math, tables, figures, footnotes. PDFs open in a proper viewer with page thumbnails, search, and pinch zoom. Everything is stored locally, pictures included, so it reads the same offline.

**Typography you control once.** Typeface, size, measure, line height, light / paper / dark themes. Set it once and every material follows.

**Find your way through long pieces.** A contents rail runs beside the text: one tick per heading, the current one dark. Hover it to see where you are; press `t` to open the full outline. `⌘F` searches the page.

**Keep what matters.** Select any passage to highlight it in one of four colours, attach a note, or copy a citation with the title, author and link already filled in. Highlights work on PDFs too. Export everything you marked as Markdown.

**Honest about quality.** Quire tells you where the text came from and when an extraction is partial, and always offers the original.

**Subscribe, then decide.** Paste a feed, a site, or an arXiv category like `cs.CL`. In the Inbox, press `↵` to read now, `q` to add an item to Read Later, `k` to save it in your Library, or `e` to dismiss it. Read Later groups items by reading status and lets you reorder each group. Sources shows each subscription's health. `⌘K` finds anything by title.

**An agent that reads with you.** Press `⌘J` to ask about the article, a selected passage, or the whole library: explain, verify, find related material, summarise, or write a synthesis. Answers cite only the materials the agent actually opened, a synthesis is kept as its own artifact with its sources attached, and conversations stay with the material they are about (`⌘⇧J` lists them all). When a page came through garbled, ask the agent to rebuild it from the saved original. Runs on the Codex CLI signed in on your Mac.

**A library you can shape.** Every material carries Zotero-style metadata, read from the page (citation tags, JSON-LD, Open Graph, arXiv) and editable in the Info panel (`i`): type, creators, abstract, journal or site, identifiers, tags, related materials. Copy a citation or BibTeX, filter the Library by type or tag, search, delete in bulk. Every pane is resizable and remembers its size; `⌘,` opens Settings.

## Where it is going

- Inbox items suggested by the agent, and syntheses across everything you have read.
- Site-specific extraction profiles for the last stubborn layouts.

## Get it

Alpha builds for macOS are published on the [Releases page](https://github.com/Leonezz/quire/releases): download the `.dmg` for your Mac (`arm64` for Apple silicon, `x64` for Intel) and drag Quire to Applications.

Since alpha.5 Quire is signed with a Developer ID certificate and notarized by Apple, so it opens like any other downloaded app. Quire checks for newer alphas and offers them in **Settings › About**, where they install in place.

**Coming from alpha.4 or earlier?** Those builds carried a development certificate, so installing alpha.5 in place stops at a code-signature error and **Settings › About** then offers the download page. Download alpha.5 once and replace Quire in Applications; your library stays where it is (`~/Library/Application Support/Quire`), and later updates install in place again.

The agent needs the [Codex CLI](https://github.com/openai/codex) installed; everything else works without it. Quire runs Codex in a home of its own (`~/Library/Application Support/Quire/codex` by default), so its conversations stay out of your Codex app and it asks you to sign in to ChatGPT once, from the agent panel. Threads an older Quire left in `~/.codex` can be listed and archived with `node apps/desktop/scripts/clean-codex-threads.mjs [--archive | --delete]`.

## Run it from source

The macOS app uses Tauri 2, a Rust engine and a React frontend built with Vite. On macOS 14 or later, install Xcode Command Line Tools, CMake, stable Rust with Cargo, Node.js 22 or later, and pnpm 10.

```bash
pnpm install
pnpm dev
```

For a browser preview with sample data, run `pnpm --filter @read/desktop dev:web`. To build the macOS app and disk image, run `pnpm --filter @read/desktop package`.

## Contributing

Run `pnpm typecheck && pnpm test` for the TypeScript packages. The UI tests use Chromium, which you can install with `pnpm --filter @read/ui exec playwright install chromium`. Build the frontend resources with `pnpm --filter @read/desktop build:web` before running `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --workspace` for the Rust workspace.

Design decisions live in `docs/adr/`, the roadmap in `docs/plan.md`.
