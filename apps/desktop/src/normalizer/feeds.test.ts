import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareReaderOutput } from "../shared/reader-output";
import { feedItemMeta, gistOf, parseFeed, type ItemInput } from "./feeds";

const fixture = (name: string) => readFile(join(__dirname, "__fixtures__", name));
const NOW = () => new Date("2026-09-18T12:00:00Z");

function rssItems(...entries: string[]) {
  const xml = `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
    <channel><title>Notes</title><link>https://notes.example.test/</link><description>Notes</description>
    ${entries.map((entry, index) => `<item><title>Note ${index}</title><guid isPermaLink="false">note-${index}</guid>${entry}</item>`).join("")}
    </channel></rss>`;
  return parseFeed(new TextEncoder().encode(xml), "application/rss+xml", "https://notes.example.test/rss", NOW).items;
}

function readingCopy(item: ItemInput) {
  expect(item.summaryOnly).toBe(false);
  const output = prepareReaderOutput(item.content?.reader);
  if (!output.ok) throw new Error(`Unreadable feed item: ${output.reason}`);
  return output;
}

describe("parseFeed", () => {
  it("keeps a full image-only entry through reader preparation without synthesizing an article link", async () => {
    const url = "https://notes.example.test/chart.png";
    const [item] = rssItems(`<content:encoded><![CDATA[<figure><img alt="" width="640" height="400" src="${url}"></figure>]]></content:encoded>`);
    expect(item!.link).toBe("");
    expect(item!.content?.plain).toBeUndefined();
    expect(item!.signals.figures).toBe(true);
    const output = readingCopy(item!);
    expect(output.header.extent).toBe("full");
    const image = output.plan.ops.find((op) => op.op === "image");
    const asset = output.plan.assets.find((a) => a.id === image?.asset);
    expect(asset).toBeDefined();
    await expect(output.resolveAsset(asset!.binding, new AbortController().signal, {
      materialId: "item", theme: "light", resolveImage: async (src) => src,
    })).resolves.toBe(url);
  });

  it("preserves short declared RSS bodies including figures, executable examples and tables", () => {
    const entries = [
      "<p>今天下雪了。</p>",
      '<p>See <img src="https://notes.example.test/plot.png" alt="Plot"> here.</p>',
      '<pre><code class="language-js">let n = 1;</code></pre>',
      "<table><tr><th>Count</th><td>12</td></tr></table>",
    ].map((body, i) => `<link>https://notes.example.test/${i}</link><content:encoded><![CDATA[${body}]]></content:encoded>`);
    const [short, mixed, code, table] = rssItems(...entries).map(readingCopy);
    expect(short!.plan.copy.map((c) => c.value)).toContain("今天下雪了。");
    expect(mixed!.plan.ops.some((op) => op.op === "image")).toBe(true);
    expect(mixed!.plan.copy.map((c) => c.value).join(" ")).toContain("here.");
    const surface = code!.plan.ops.find((op) => op.op === "surface");
    expect(surface?.adapter).toBe("code-highlighter");
    expect(code!.getSource(code!.plan.assets.find((a) => a.id === surface?.asset)!.binding)).toBe("let n = 1;");
    expect(table!.plan.ops.filter((op) => op.op === "cell").map((op) => op.as)).toEqual(["th", "td"]);
    expect(table!.plan.copy.map((c) => c.value)).toContain("12");
  });

  it("keeps empty markup, tracking pixels and short ambiguous RSS descriptions summary-only", () => {
    const items = rssItems(
      '<content:encoded><![CDATA[<img width="1" height="1" src="https://notes.example.test/track" alt="">]]></content:encoded>',
      "<content:encoded><![CDATA[<hr><pre>   </pre>]]></content:encoded>",
      "",
      "<description>Just a teaser</description>",
      `<description>${"word ".repeat(155)}</description>`,
    );
    expect(items).toHaveLength(5);
    for (const item of items.slice(0, 4)) {
      expect(item.summaryOnly).toBe(true);
      expect(item.content).toBeUndefined();
    }
    expect(items[3]!.gist).toBe("Just a teaser");
    expect(readingCopy(items[4]!).header.extent).toBe("unknown");
  });

  it("retains linkless Atom content while an explicit summary stays a summary at any length", () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Notes</title>
      <entry><id>urn:note:a</id><title>A</title><content type="text">Hi.</content></entry>
      <entry><id>urn:note:b</id><title>B</title><summary type="html"><![CDATA[<img src="https://notes.example.test/preview.png"><p>${"summary ".repeat(170)}</p>]]></summary></entry>
    </feed>`;
    const [full, summary] = parseFeed(new TextEncoder().encode(xml), "application/atom+xml", "https://notes.example.test/feed", NOW).items;
    expect(full!.link).toBe("");
    expect(readingCopy(full!).plan.copy.map((c) => c.value)).toContain("Hi.");
    expect(summary!.summaryOnly).toBe(true);
    expect(summary!.content).toBeUndefined();
    expect(summary!.gist).toContain("summary");
  });

  it("maps an RSS 2.0 feed with full entries and ambiguous descriptions", async () => {
    const feed = parseFeed(new Uint8Array(await fixture("blog.rss")), "application/rss+xml", "https://systems.example.test/feed.xml", NOW);
    expect(feed.title).toBe("Systems Notes");
    expect(feed.siteUrl).toBe("https://systems.example.test/");
    expect(feed.items.map((item) => item.title)).toEqual(["Cache keys that include the prompt", "A short note on fair schedulers", "Why the retry budget is a proof"]);

    const [full, short, math] = feed.items;
    expect(full!.link).toBe("https://systems.example.test/posts/cache-keys");
    expect(full!.publishedAt).toBe("2026-09-14T09:30:00.000Z");
    expect(full!.meta).toEqual({ kind: "blogPost", publication: "Systems Notes", date: "2026-09-14T09:30:00.000Z" });
    expect(full!.summaryOnly).toBe(false);
    expect(full!.signals).toEqual({ code: true, figures: true, lang: "en-us" });
    expect(full!.readingMinutes).toBe(1);
    expect(full!.gist.startsWith("Two harnesses cache the tokenised prompt")).toBe(true);
    expect(full!.gist.length).toBeLessThanOrEqual(300);
    expect(full!.content?.reader?.schema).toBe("content.document.v1");
    expect(full!.content?.markdown).toContain("```");
    expect(full!.content?.plain).toContain("cache_key");

    expect(short!.summaryOnly).toBe(true);
    expect(short!.content).toBeUndefined();
    expect(short!.gist).toBe("A fair scheduler that never overlaps runs is easier to reason about than one that tries to catch up. Skip the tick, log it, move on.");
    expect(short!.signals).toEqual({ lang: "en-us" });

    expect(math!.summaryOnly).toBe(false);
    expect(math!.signals.math).toBe(true);
    expect(math!.signals.code).toBeUndefined();
    expect(math!.signals.figures).toBeUndefined();
  });

  it("maps an Atom feed with the root language and summary-only entries", async () => {
    const feed = parseFeed(new Uint8Array(await fixture("blog.atom")), "application/atom+xml", "https://beweise.example.test/feed.atom", NOW);
    expect(feed.title).toBe("Beweise und Bilder");
    expect(feed.siteUrl).toBe("https://beweise.example.test/");
    expect(feed.lang).toBe("de");
    const [full, lemma, slow] = feed.items;
    expect(full!.summaryOnly).toBe(false);
    expect(full!.signals).toEqual({ code: true, figures: true, lang: "de" });
    expect(full!.externalId).toHaveLength(64);
    expect(lemma!.summaryOnly).toBe(true);
    expect(lemma!.gist).toBe("Every bounded monotone sequence converges; the proof is the supremum.");
    expect(slow!.summaryOnly).toBe(true);
    expect(slow!.signals.math).toBe(true);
  });

  it("falls back to now for entries without a date", () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><link>https://t.example.test/</link><description>d</description><item><title>Undated</title><link>https://t.example.test/a</link></item></channel></rss>`;
    const feed = parseFeed(new TextEncoder().encode(xml), "text/xml", "https://t.example.test/feed", NOW);
    expect(feed.items[0]!.publishedAt).toBe("2026-09-18T12:00:00.000Z");
    expect(feed.items[0]!.readingMinutes).toBe(1);
  });

  it("refuses HTML and malformed documents with a message that says what to do", () => {
    const html = new TextEncoder().encode("<!doctype html><html><head><title>Home</title></head><body>hi</body></html>");
    expect(() => parseFeed(html, "text/html", "https://x.example.test/")).toThrow(/Not a feed: .* HTML page/);
    expect(() => parseFeed(new TextEncoder().encode("<root><x/></root>"), "application/xml", "https://x.example.test/f")).toThrow(/neither RSS 2.0 nor Atom/);
    expect(() => parseFeed(new TextEncoder().encode("{\"json\": true}"), "application/json", "https://x.example.test/f")).toThrow(/Not a feed/);
  });

  it("maps podcast RSS and YouTube Atom entries with media signals, clean gist, chapters, and bibliographic kind", () => {
    const podcastXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>Latent Space</title>
    <link>https://www.latent.space</link>
    <description>AI Engineers</description>
    <itunes:author>Swyx &amp; Alessio</itunes:author>
    <item>
      <title>Episode 42: Reasoning Models</title>
      <link>https://www.latent.space/p/ep42</link>
      <pubDate>Wed, 25 Nov 2026 10:00:00 GMT</pubDate>
      <enclosure url="https://cdn.latent.space/ep42.mp3" length="54000000" type="audio/mpeg" />
      <itunes:duration>58:30</itunes:duration>
      <itunes:episode>42</itunes:episode>
      <podcast:transcript url="https://cdn.latent.space/ep42.vtt" type="text/vtt" />
      <description><![CDATA[
        <p>Deep dive into verifier loops and synthetic reasoning traces.</p>
        <p>00:00 Cold Open<br/>05:10 Verifier Loops</p>
        <p>Sponsored by ExampleCorp.</p>
      ]]></description>
    </item>
  </channel>
</rss>`;
    const parsed = parseFeed(new TextEncoder().encode(podcastXml), "application/rss+xml", "https://www.latent.space/feed", NOW);
    const ep = parsed.items[0]!;
    expect(ep.signals).toEqual({
      media: "audio",
      enclosureUrl: "https://cdn.latent.space/ep42.mp3",
      enclosureType: "audio/mpeg",
      durationSec: 3510,
      hasTranscript: true,
      transcripts: [{ url: "https://cdn.latent.space/ep42.vtt", type: "text/vtt" }],
      chapters: [
        { startSec: 0, title: "Cold Open" },
        { startSec: 310, title: "Verifier Loops" },
      ],
    });
    expect(ep.readingMinutes).toBe(59);
    expect(ep.gist).toBe("Deep dive into verifier loops and synthetic reasoning traces.");
    expect(ep.summaryOnly).toBe(false);
    expect(ep.content?.plain).toContain("Deep dive into verifier loops");
    expect(ep.meta).toEqual({
      kind: "podcastEpisode",
      publication: "Latent Space",
      date: "2026-11-25T10:00:00.000Z",
      issue: "42",
      creators: [{ role: "host", name: "Swyx & Alessio" }],
    });
  });
});

describe("gistOf", () => {
  it("collapses whitespace and cuts at a sentence boundary inside 300 characters", () => {
    const sentence = "This is a sentence that carries some words and then ends. ";
    const gist = gistOf(`  ${sentence.repeat(10)}`);
    expect(gist.length).toBeLessThanOrEqual(300);
    expect(gist.endsWith(".")).toBe(true);
    expect(gist).not.toContain("  ");
  });

  it("cuts at a word when no sentence ends in time", () => {
    const gist = gistOf("word ".repeat(200));
    expect(gist.length).toBeLessThanOrEqual(300);
    expect(gist.endsWith("…")).toBe(true);
  });
});

describe("feedItemMeta", () => {
  it("names the feed as the publication and calls it a newsletter only when its title says so", () => {
    expect(feedItemMeta("Systems Notes", "2026-09-14T09:30:00.000Z")).toEqual({ kind: "blogPost", publication: "Systems Notes", date: "2026-09-14T09:30:00.000Z" });
    for (const title of ["The Batch Newsletter", "Systems Weekly", "前端周刊", "ML Digest"]) expect(feedItemMeta(title, "2026").kind).toBe("newsletter");
  });
});
