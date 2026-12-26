// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaterialSummary } from "../../shared/contracts";
import { flush, mockRead } from "./testApi";

const api = vi.hoisted(() => ({ read: {} as ReturnType<typeof import("./testApi").mockRead> }));
vi.mock("./api", () => ({ get read() { return api.read; }, isPreview: true }));

import { ReaderArticle } from "./ReaderArticle";
import { prepareReaderOutput } from "../../shared/reader-output";
import type { MaterialRecord } from "../../shared/contracts";
import { readerFor } from "./testContent";
import { DEFAULT_PREFS } from "./readingPrefs";

const A = "0123456789abcdef";
const B = "fedcba9876543210";
const GONE = "deadbeefdeadbeef";

const summary = (id: string, title: string, extra: Partial<MaterialSummary> = {}) => ({ id, title, url: `https://example.org/${id}`, origin: "web", ...extra }) as MaterialSummary;

const output = prepareReaderOutput(readerFor([{
  id: "p", func: "par", body: [
    { id: "literal", func: "text", text: "Literal [0123456789abcdef] “the quick brown fox jumps over”" },
    ...[A, A, B, GONE].map((materialId, index) => ({
      id: "ref" + index, func: "ref" as const, kind: "material" as const,
      dest: { kind: "material" as const, materialId }, body: [],
      numberText: "[" + [1, 1, 2, 3][index] + "]",
    })),
  ],
}]));

afterEach(cleanup);

async function setup() {
  api.read = mockRead({ listMaterials: vi.fn(async () => [summary(A, "On Foxes", { byline: "Ann Author", publication: "Fox Quarterly" }), summary(B, "Dogs, Lazily")]) });
  const onOpenMaterial = vi.fn();
  const material = { title: "Report", meta: {}, origin: "agent", lineage: [A, B] } as MaterialRecord;
  render(<ReaderArticle material={material} content={{ view: "artifact", readingMinutes: 1 }} output={output}
    prefs={DEFAULT_PREFS} resolveImage={vi.fn()} onOpenLink={vi.fn()} onOpenMaterial={onOpenMaterial} />);
  await flush();
  return { onOpenMaterial };
}

describe("compiled artifact references", () => {
  it("opens only explicit material references and leaves adjacent prose untouched", async () => {
    const { onOpenMaterial } = await setup();
    expect(screen.getByText(/Literal \[0123456789abcdef\]/)).toBeTruthy();
    const references = screen.getAllByRole("link", { name: "[1]" });
    expect(references).toHaveLength(2);
    fireEvent.click(references[0]!);
    expect(onOpenMaterial).toHaveBeenCalledExactlyOnceWith(A);
    fireEvent.click(screen.getByRole("link", { name: "[2]" }));
    expect(onOpenMaterial).toHaveBeenLastCalledWith(B);
  });

  it("marks a removed source as unavailable in the host source list", async () => {
    await setup();
    expect((screen.getByRole("button", { name: /no longer in the library/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("not among the sources the agent read")).toBeTruthy();
  });

  it("lists the sources after the text with their titles and details", async () => {
    const { onOpenMaterial } = await setup();
    const list = screen.getByRole("region", { name: "Sources" });
    const items = [...list.querySelectorAll("li")].map((item) => item.textContent);
    expect(items).toEqual([
      "[1]On FoxesAnn Author · Fox Quarterly",
      "[2]Dogs, Lazilyexample.org",
      "[3]Material deadbeef (no longer in the library)not among the sources the agent read",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Dogs, Lazily" }));
    expect(onOpenMaterial).toHaveBeenLastCalledWith(B);
  });
});
