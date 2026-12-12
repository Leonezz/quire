import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { AtSign, BookOpen, Check, CornerDownLeft, FileText, Globe, Plus, X } from "lucide-react";
import type { MaterialSummary } from "../../shared/contracts";
import { hostLabel } from "./ArtifactLineage";
import { KIND_LABELS } from "./materialMeta";

export const MAX_REFERENCES = 8;
const MAX_RESULTS = 30;

function sourceOf(item: MaterialSummary) {
  if (item.origin === "file") return "Local file";
  if (item.origin === "agent") return "Agent";
  return item.publication || hostLabel({ ...item, finalUrl: item.url }).replace(/^www\./, "");
}

function referenceOf(item: MaterialSummary) {
  const source = sourceOf(item);
  const kind = item.mediaType === "application/pdf" ? "PDF" : KIND_LABELS[item.kind];
  return {
    id: item.id, title: item.title, source, kind,
    titleKey: item.title.toLowerCase(),
    detail: [...new Set([source, item.byline].filter(Boolean))].join(" · "),
    search: [item.title, item.byline, source, kind, ...item.tags].join(" ").toLowerCase(),
  };
}

type Reference = ReturnType<typeof referenceOf>;

function rank(item: Reference, query: string) {
  if (item.titleKey === query) return 0;
  if (item.titleKey.startsWith(query)) return 1;
  if (item.titleKey.includes(" " + query)) return 2;
  return item.titleKey.includes(query) ? 3 : 4;
}

/** Keep the article IDs separate from the question and from answer citations. */
export function useArticleReferences(library: ReadonlyMap<string, MaterialSummary> | undefined, currentId?: string) {
  const [ids, setIds] = useState<string[]>([]);
  const articles = useMemo(() => library && [...library.values()]
    .filter((item) => item.id !== currentId)
    .sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))
    .map(referenceOf), [library, currentId]);
  const full = ids.length >= MAX_REFERENCES;
  const missing = !!library && ids.some((id) => !library.has(id));
  const add = (id: string) => setIds((prev) => prev.includes(id) || prev.length >= MAX_REFERENCES ? prev : [...prev, id]);
  const remove = (id: string) => setIds((prev) => prev.filter((saved) => saved !== id));
  return { ids, library, articles, full, missing, add, remove, clear: () => setIds([]) };
}

export type ArticleReferences = ReturnType<typeof useArticleReferences>;

function ArticleIcon({ kind }: { kind: string }) {
  const Icon = kind === "PDF" ? FileText : kind === "Web page" ? Globe : BookOpen;
  return <Icon aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.6} />;
}

export function RecentReferences({ references, onPick }: { references: ArticleReferences; onPick: (id: string) => void }) {
  const recent = references.articles?.slice(0, 3);
  if (!recent?.length) return null;
  return (
    <div className="mt-8 w-full">
      <h3 className="mb-1 px-2.5 text-[12px] font-medium text-label-2">Recently added</h3>
      {recent.map((article) => {
        const selected = references.ids.includes(article.id);
        return (
          <button key={article.id} type="button" aria-pressed={selected} disabled={!selected && references.full}
            aria-label={`Reference: ${article.title}`} title={article.title}
            onClick={() => onPick(article.id)}
            className="group flex w-full items-center gap-2.5 rounded-card px-2.5 py-2 text-left text-label-2 outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent-ring disabled:opacity-50">
            <ArticleIcon kind={article.kind} />
            <span className="min-w-0 flex-1 truncate text-[13px] text-label">{article.title}</span>
            <span className="max-w-[28%] truncate text-[12px] text-label-3 @max-[449px]/agent:hidden">{article.source || article.kind}</span>
            {selected ? <Check className="size-4 shrink-0 text-accent-text" /> : <Plus className="size-4 shrink-0 text-label-3 group-hover:text-accent-text" />}
          </button>
        );
      })}
    </div>
  );
}

export function ReferenceChips({ references, onRemove }: { references: ArticleReferences; onRemove: (id: string) => void }) {
  const group = useRef<HTMLDivElement>(null);
  const count = references.ids.length;
  const previous = useRef(0);
  useLayoutEffect(() => {
    if (group.current && count > previous.current) group.current.scrollTop = group.current.scrollHeight;
    previous.current = count;
  }, [count]);
  if (!references.ids.length) return null;
  return (
    <div className="px-3 pt-3">
      <div ref={group} aria-label="Referenced articles" role="group" className="list-scroll flex max-h-24 flex-wrap gap-1.5 overflow-y-auto @min-[490px]/composer:max-h-[130px]">
        {references.ids.map((id) => {
          const title = references.library?.get(id)?.title;
          return (
            <span key={id} title={title} className={`inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-[8px] pl-2 text-[12px] font-medium ${title ? "bg-accent-soft text-accent-text" : "bg-orange-soft text-orange-text"}`}>
              <BookOpen className="size-3.5 shrink-0" />
              <span className="max-w-[25ch] truncate">{title ?? "Article unavailable"}</span>
              <button type="button" onClick={() => onRemove(id)} aria-label={`Remove reference: ${title ?? id}`}
                className="grid size-6 shrink-0 place-items-center rounded-control outline-none hover:bg-fill focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-ring">
                <X className="size-3.5" />
              </button>
            </span>
          );
        })}
      </div>
      {references.missing ? <p role="alert" className="mt-1 text-[12px] text-orange-text">Remove unavailable articles to send.</p> : null}
    </div>
  );
}

interface Mention { start: number; end: number; query: string; insertedAt?: number }

/** Allow Chinese without a space before @, but don't take over email addresses or handles in URLs. */
function mentionAt(text: string, end: number): Mention | undefined {
  const start = text.lastIndexOf("@", end - 1);
  if (start < 0 || start >= end || (start > 0 && /[a-zA-Z0-9._%+\-/@]/.test(text[start - 1]!))) return;
  const query = text.slice(start + 1, end);
  if (/[\n\r]/.test(query)) return;
  return { start, end, query };
}

export function useReferencePicker(references: ArticleReferences | undefined, draft: string, setDraft: (value: string) => void, field: RefObject<HTMLTextAreaElement | null>) {
  const listId = useId();
  const [mention, setMention] = useState<Mention>();
  const [index, setIndex] = useState(0);
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (caret.current === null) return;
    field.current?.focus();
    field.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [draft, field, mention]);

  const matches = useMemo(() => {
    if (!mention || !references?.articles || references.full) return [];
    const query = mention.query.trim().toLowerCase();
    const words = query.split(/\s+/).filter(Boolean);
    const hits = references.articles.filter((item) => !references.ids.includes(item.id) && words.every((word) => item.search.includes(word)));
    if (query) hits.sort((a, b) => rank(a, query) - rank(b, query));
    return hits.slice(0, MAX_RESULTS);
  }, [mention, references?.articles, references?.full, references?.ids]);
  const active = Math.min(index, Math.max(matches.length - 1, 0));

  const dismiss = () => {
    // The toolbar inserts a temporary query. Cancelling it restores the original draft.
    if (mention?.insertedAt !== undefined) setDraft(draft.slice(0, mention.insertedAt) + draft.slice(mention.end));
    setMention(undefined);
  };
  const pick = (id: string) => {
    if (!mention) return;
    references?.add(id);
    const start = mention.insertedAt ?? mention.start;
    setDraft(draft.slice(0, start) + draft.slice(mention.end));
    caret.current = start;
    setMention(undefined);
  };
  const open = () => {
    const pos = field.current?.selectionStart ?? draft.length;
    const prefix = draft.slice(0, pos);
    const inserted = mentionAt(prefix + "@", pos + 1) ? "@" : " @";
    const end = pos + inserted.length;
    // Keep any selected prose and the text after the caret intact.
    setDraft(prefix + inserted + draft.slice(pos));
    setMention({ start: end - 1, end, query: "", insertedAt: pos });
    setIndex(0);
    caret.current = end;
  };
  const change = (node: HTMLTextAreaElement) => {
    setDraft(node.value);
    if (!references) return;
    const next = mentionAt(node.value, node.selectionStart);
    // Once dismissed, a literal @ stays ordinary text while the reader keeps typing.
    if (next && next.start === mention?.start) setMention({ ...next, insertedAt: mention.insertedAt });
    else if (next && draft.slice(0, next.start + 1) !== node.value.slice(0, next.start + 1)) setMention(next);
    else setMention(undefined);
    setIndex(0);
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!mention) return false;
    if (event.key === "Escape") {
      if (mention.insertedAt !== undefined) caret.current = mention.insertedAt;
      dismiss();
    }
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (matches.length) setIndex((active + (event.key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length);
    } else if ((event.key === "Enter" || (event.key === "Tab" && matches.length)) && !event.shiftKey) {
      if (matches[active]) pick(matches[active].id);
    } else {
      if (["Home", "End", "ArrowLeft", "ArrowRight", "Tab", "Enter"].includes(event.key)) setMention(undefined);
      return false;
    }
    event.stopPropagation();
    event.preventDefault();
    return true;
  };
  return {
    open, change, keyDown, dismiss, visible: !!mention,
    fieldProps: mention ? {
      "aria-autocomplete": "list" as const, "aria-controls": listId,
      "aria-activedescendant": matches[active] ? `${listId}-${active}` : undefined,
    } : {},
    menu: mention && references ? (
      <ReferenceMenu listId={listId} articles={matches} active={active} onActive={setIndex} onPick={pick}
        loading={!references.articles} full={references.full} query={mention.query.trim()} />
    ) : null,
  };
}

function ReferenceMenu({ listId, articles, active, onActive, onPick, query, loading, full }: {
  listId: string; articles: Reference[]; active: number; onActive: (index: number) => void;
  onPick: (id: string) => void; query: string; loading: boolean; full: boolean;
}) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = menu.current;
    const anchor = el?.parentElement;
    if (!el || !anchor) return;
    const position = () => {
      const { top, bottom } = anchor.getBoundingClientRect();
      const panel = anchor.closest("[data-agent-panel]")?.getBoundingClientRect();
      const above = top - Math.max(0, panel?.top ?? 0) - 14;
      const below = Math.min(window.innerHeight, panel?.bottom ?? window.innerHeight) - bottom - 14;
      const up = above >= 320 || above > below;
      el.style.bottom = up ? "calc(100% + 8px)" : "auto";
      el.style.top = up ? "auto" : "calc(100% + 8px)";
      el.style.maxHeight = `${Math.max(100, Math.min(342, up ? above : below))}px`;
    };
    position();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(position);
    observer?.observe(anchor);
    window.addEventListener("resize", position);
    return () => { observer?.disconnect(); window.removeEventListener("resize", position); };
  }, []);
  useLayoutEffect(() => {
    document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: "nearest" });
  }, [active, articles, listId]);

  return (
    <div ref={menu} className="absolute left-0 z-30 flex w-full flex-col overflow-hidden rounded-[14px] border border-separator bg-content p-1.5 shadow-[0_6px_32px_rgba(15,22,44,.14)]"
      onMouseDown={(event) => event.preventDefault()}>
      <div className="flex shrink-0 items-center gap-1.5 px-2 py-1.5 text-[12px] font-medium text-label-2">
        <AtSign className="size-3.5 text-accent-text" />
        {query ? "Library matches" : "Recently added"}
        <span className="ml-auto text-[11px] font-normal text-label-3">↑ ↓ &nbsp; ↵ &nbsp; Esc</span>
      </div>
      <div role="listbox" id={listId} aria-label="Library articles" className="list-scroll min-h-0 overflow-y-auto">
        {articles.map((item, index) => (
          <div role="option" id={`${listId}-${index}`} key={item.id} aria-selected={index === active} title={item.title}
            onMouseMove={() => onActive(index)} onClick={() => onPick(item.id)}
            className="flex cursor-default items-center gap-2.5 rounded-[9px] px-2.5 py-2 text-label-2 aria-selected:bg-accent-soft aria-selected:text-accent-text">
            <ArticleIcon kind={item.kind} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium leading-[18px] text-label">{item.title}</div>
              <div className="truncate text-[11.5px] leading-[16px] text-label-2">{[item.kind, item.detail].filter(Boolean).join(" · ")}</div>
            </div>
            {index === active ? <CornerDownLeft className="size-3.5 shrink-0" /> : null}
          </div>
        ))}
      </div>
      {!articles.length ? (
        <p role="status" className="px-2.5 py-3 text-[13px] text-label-2">
          {full ? `You can reference up to ${MAX_REFERENCES} articles per message.` : loading ? "Opening library…" : query ? "No matching articles" : "No more articles to reference"}
        </p>
      ) : null}
    </div>
  );
}
