import { describe, expect, it } from "vitest";

import { READER_PAYLOAD_LIMITS, resolveReaderDocument } from "./registry";

const fallback = { reason: "invalid-payload", status: "fallback" } as const;

function v2Document(value = "Readable text") {
  return {
    children: [
      {
        children: [{ type: "text", value }],
        type: "paragraph",
      },
    ],
    losses: [],
    type: "root",
  };
}

describe("resolveReaderDocument", () => {
  it("accepts normal v2 object or JSON payloads and rejects unregistered schemas", () => {
    expect(
      resolveReaderDocument("reader.document.v1", v2Document()),
    ).toEqual({
      reason: "unregistered-schema",
      status: "fallback",
    });
    expect(
      resolveReaderDocument("reader.document.v2", v2Document()),
    ).toMatchObject({
      document: v2Document(),
      schema: "reader.document.v2",
      status: "ready",
    });
    expect(
      resolveReaderDocument("reader.document.v2", JSON.stringify(v2Document())),
    ).toMatchObject({
      document: v2Document(),
      schema: "reader.document.v2",
      status: "ready",
    });
  });

  it("returns fallback for malformed JSON", () => {
    expect(
      resolveReaderDocument("reader.document.v2", '{"type":"root"'),
    ).toEqual(fallback);
  });

  it("rejects a 1,200-deep valid-shaped section tree before recursive schema traversal", () => {
    let child: Record<string, unknown> = {
      children: [{ type: "text", value: "leaf" }],
      type: "paragraph",
    };
    for (let depth = 0; depth < 1_200; depth += 1) {
      child = { children: [child], type: "section" };
    }

    expect(() =>
      resolveReaderDocument("reader.document.v2", {
        children: [child],
        losses: [],
        type: "root",
      }),
    ).not.toThrow();
    expect(
      resolveReaderDocument("reader.document.v2", {
        children: [child],
        losses: [],
        type: "root",
      }),
    ).toEqual(fallback);
  });

  it("rejects JSON larger than the total payload byte budget before parsing", () => {
    const chunk = "x".repeat(READER_PAYLOAD_LIMITS.maxStringBytes - 64);
    const payload = JSON.stringify({
      children: Array.from({ length: 5 }, () => ({
        lang: null,
        meta: null,
        type: "code",
        value: chunk,
      })),
      losses: [],
      type: "root",
    });
    expect(new TextEncoder().encode(payload).byteLength).toBeGreaterThan(
      READER_PAYLOAD_LIMITS.maxBytes,
    );

    expect(resolveReaderDocument("reader.document.v2", payload)).toEqual(
      fallback,
    );
  });

  it("rejects an individual string larger than its byte budget", () => {
    const payload = v2Document(
      "x".repeat(READER_PAYLOAD_LIMITS.maxStringBytes + 1),
    );

    expect(resolveReaderDocument("reader.document.v2", payload)).toEqual(
      fallback,
    );
  });

  it("rejects a payload whose JSON value count exceeds the node budget", () => {
    const payload = {
      children: Array.from(
        { length: Math.floor(READER_PAYLOAD_LIMITS.maxNodes / 2) + 1 },
        () => ({ type: "thematicBreak" }),
      ),
      losses: [],
      type: "root",
    };

    expect(resolveReaderDocument("reader.document.v2", payload)).toEqual(
      fallback,
    );
  });

  it("fails closed for cyclic objects and accessor-backed traversal traps", () => {
    const cyclicSection: { children: unknown[]; type: "section" } = {
      children: [],
      type: "section",
    };
    cyclicSection.children.push(cyclicSection);
    const cyclicDocument = {
      children: [cyclicSection],
      losses: [],
      type: "root",
    };

    const accessorDocument = v2Document() as Record<string, unknown>;
    Object.defineProperty(accessorDocument, "trap", {
      enumerable: true,
      get() {
        throw new Error("must not execute untrusted getters");
      },
    });

    expect(() =>
      resolveReaderDocument("reader.document.v2", cyclicDocument),
    ).not.toThrow();
    expect(resolveReaderDocument("reader.document.v2", cyclicDocument)).toEqual(
      fallback,
    );
    expect(() =>
      resolveReaderDocument("reader.document.v2", accessorDocument),
    ).not.toThrow();
    expect(
      resolveReaderDocument("reader.document.v2", accessorDocument),
    ).toEqual(fallback);
  });

  it("caches repeated JSON string resolutions and validates strict grammar rules", () => {
    const json = JSON.stringify(v2Document("Cached passage"));
    const first = resolveReaderDocument("reader.document.v2", json);
    const second = resolveReaderDocument("reader.document.v2", json);
    expect(first.status).toBe("ready");
    expect(second.status).toBe("ready");
    if (first.status === "ready" && second.status === "ready") {
      expect(second.document).toBe(first.document);
    }

    // Extra unknown key rejected (.strict())
    expect(
      resolveReaderDocument("reader.document.v2", {
        ...v2Document(),
        extra: true,
      }),
    ).toEqual(fallback);

    // Nested link rejected
    expect(
      resolveReaderDocument("reader.document.v2", {
        type: "root",
        losses: [],
        children: [
          {
            type: "paragraph",
            children: [
              {
                type: "link",
                url: "https://example.org",
                title: null,
                children: [
                  {
                    type: "link",
                    url: "https://example.org/inner",
                    title: null,
                    children: [{ type: "text", value: "inner" }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ).toEqual(fallback);

    // Duplicate footnote definitions rejected
    expect(
      resolveReaderDocument("reader.document.v2", {
        type: "root",
        losses: [],
        children: [
          { type: "footnoteDefinition", identifier: "f1", label: "1", children: [] },
          { type: "footnoteDefinition", identifier: "f1", label: "2", children: [] },
        ],
      }),
    ).toEqual(fallback);

    // Empty table rejected
    expect(
      resolveReaderDocument("reader.document.v2", {
        type: "root",
        losses: [],
        children: [{ type: "table", caption: [], head: null, bodies: [], foot: null }],
      }),
    ).toEqual(fallback);

    // Invalid image URL rejected
    expect(
      resolveReaderDocument("reader.document.v2", {
        type: "root",
        losses: [],
        children: [
          {
            type: "figure",
            media: [{ type: "image", alt: "x", title: null, url: "javascript:alert(1)" }],
            caption: [],
            credit: [],
          },
        ],
      }),
    ).toEqual(fallback);

    // Dangling targetAnchor and unresolved footnoteReference repaired without mutating caller object
    const callerObj = {
      type: "root",
      losses: [],
      children: [
        {
          type: "paragraph",
          children: [
            {
              type: "link",
              url: "https://example.org/a",
              targetAnchor: "missing-anchor",
              title: null,
              children: [{ type: "text", value: "ref" }],
            },
            { type: "footnoteReference", identifier: "missing-note", label: "7" },
          ],
        },
      ],
    };
    const repaired = resolveReaderDocument("reader.document.v2", callerObj);
    expect(repaired.status).toBe("ready");
    expect((callerObj.children[0]!.children[0] as Record<string, unknown>).targetAnchor).toBe("missing-anchor");
    expect(callerObj.children[0]!.children[1]?.type).toBe("footnoteReference");
    if (repaired.status === "ready") {
      const p = repaired.document.children[0];
      if (p?.type === "paragraph") {
        expect((p.children[0] as Record<string, unknown>).targetAnchor).toBeUndefined();
        expect(p.children[1]).toEqual({ type: "superscript", children: [{ type: "text", value: "7" }] });
      }
    }
  });
});
