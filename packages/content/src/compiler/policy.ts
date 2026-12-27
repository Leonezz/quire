import type { Actions, ContentDocument, DisplayEquation, InlineEquation, Relation, Resource } from "../document";
import { walkContent, type ContentNode } from "../semantic";

export interface ReaderOptions {
  policy?: "focus" | "full";
  /** Ordered host preferences for explicitly localized sibling variants. */
  locales?: readonly string[];
  /** Targets of annotations, a pending jump, or other host-owned references. */
  protectedNodes?: readonly string[];
}

type Localized = Extract<ContentNode, { func: "q.group" | "q.span" }>;

/** Only publisher-declared groups participate. Lang alone is never enough to
 * hide a translation, a bilingual glossary cell, or a quoted foreign phrase. */
export function inactiveLocales(
  nodes: Iterable<ContentNode>, parents: ReadonlyMap<string, string | undefined>,
  protectedIds: ReadonlySet<string>, locales: readonly string[] = [],
) {
  const groups = new Map<string, Localized[]>();
  for (const node of nodes) {
    if ((node.func === "q.group" || node.func === "q.span") && node.localeGroup) {
      append(groups, node.localeGroup, node);
    }
  }
  const inactive = new Set<string>();
  if (!groups.size) return inactive;
  const cache = new Map<string, string | undefined>();
  function languageScript(tag: string) {
    if (!cache.has(tag)) {
      try {
        const locale = new Intl.Locale(tag).maximize();
        cache.set(tag, locale.language + "-" + locale.script);
      } catch { cache.set(tag, undefined); }
    }
    return cache.get(tag);
  }
  for (const variants of groups.values()) {
    const first = variants[0]!;
    const langs = variants.map((node) => node.lang?.toLowerCase() ?? "");
    if (variants.length < 2 || new Set(langs).size !== langs.length ||
        variants.some((node, i) => node.func !== first.func || parents.get(node.id) !== parents.get(first.id) ||
          !languageScript(langs[i]!))) continue;
    let choice = 0;
    for (const locale of locales) {
      const exact = langs.indexOf(locale.toLowerCase());
      const match = exact >= 0 ? exact : langs.findIndex((tag) => languageScript(tag) === languageScript(locale));
      if (match >= 0) { choice = match; break; }
    }
    for (const [index, variant] of variants.entries()) {
      if (index !== choice && !protectedIds.has(variant.id)) inactive.add(variant.id);
    }
  }
  return inactive;
}

type Timed = Extract<Relation, { kind: "timed" }>;
type Frame = Extract<Relation, { kind: "depictsAt" }>;

type Equation = InlineEquation | DisplayEquation;
type FormulaTarget = "reader" | "text";

/** A MathML presentation tree and its TeX annotation are two encodings of
 * one occurrence. Selecting an encoding is not evidence of equivalence.
 * Keep ambiguous sets (including multiple annotations) and conflicts visible. */
export function formulaChoice(eq: Equation, target: FormulaTarget) {
  if (eq.agreement === "equivalent") return { form: eq.forms[0]!, reason: "equivalent-form" };
  if (eq.agreement !== "unverified" || eq.forms.length !== 2) return;
  const mathml = eq.forms.find((form) => form.format === "mathml");
  const tex = eq.forms.find((form) => form.format === "tex");
  if (!mathml || tex?.format !== "tex") return;
  return { form: target === "reader" ? mathml : tex, reason: "alternative-encoding", fallback: tex.value };
}

export function projectFormula(
  eq: Equation, target: FormulaTarget,
  writer: {
    warn(node: string, code: string, message: string): void;
    decide(node: string, disposition: "suppressed", reason: string): void;
  },
  protectedIds?: ReadonlySet<string>,
) {
  const choice = formulaChoice(eq, target);
  const forms = choice ? eq.forms.filter((form) => {
    if (form === choice.form || protectedIds?.has(form.id)) return true;
    writer.decide(form.id, "suppressed", choice.reason);
    return false;
  }) : eq.forms;
  let warning: string | undefined;
  if (eq.agreement === "conflict" || eq.agreement === "unverified") {
    const conflict = eq.agreement === "conflict";
    const message = conflict ? "Conflicting formula representations" : "Unverified formula representations";
    writer.warn(eq.id, conflict ? "FORM_CONFLICT" : "FORM_UNVERIFIED", message);
    if (!choice) warning = message;
  }
  return { forms, warning, fallback: choice?.fallback };
}

function append<T>(map: Map<string, T[]>, id: string, value: T) {
  const list = map.get(id);
  if (list) list.push(value);
  else map.set(id, [value]);
}

/** Index only declared relations. No source bytes, text, locators or extension payloads
 * participate in visibility decisions. In particular a reference can follow its target. */
export class ReaderPolicy {
  readonly mode: "focus" | "full";
  readonly nodes = new Map<string, ContentNode>();
  readonly resources: Map<string, Resource>;
  readonly backlinks = new Map<string, string[]>();
  readonly frames = new Map<string, Frame[]>();
  readonly times = new Map<string, Timed[]>();
  readonly playback = new Map<string, Timed>();
  readonly protected = new Set<string>();
  readonly inactive: ReadonlySet<string>;
  private readonly verified = new Set<string>();

  constructor(doc: ContentDocument, options: ReaderOptions) {
    this.mode = options.policy ?? "focus";
    this.resources = new Map(doc.resources.map((r) => [r.id, r]));
    const parents = new Map<string, string>();
    const hasMoment = new Set<string>();
    const targets = new Set(options.protectedNodes);
    if (doc.meta.titleNode) targets.add(doc.meta.titleNode);
    for (const { dest } of doc.meta.companions ?? []) {
      if (dest.kind === "node") targets.add(dest.target);
    }
    walkContent(doc.body, (node, parent) => {
      this.nodes.set(node.id, node);
      if (parent) parents.set(node.id, parent);
      if ("dest" in node && node.dest?.kind === "node") {
        targets.add(node.dest.target);
        if (node.func === "ref" && node.kind === "footnote") {
          append(this.backlinks, node.dest.target, node.id);
          targets.add(node.id);
        }
      }
      if ("dest" in node && node.dest?.kind === "moment" && node.dest.media === doc.meta.primaryMedia) {
        let owner = parent;
        while (owner && !hasMoment.has(owner)) {
          hasMoment.add(owner);
          owner = parents.get(owner);
        }
      }
    }, (record, parent) => parents.set(record.id, parent));
    for (const relation of doc.relations) {
      if (relation.kind === "depictsAt") append(this.frames, relation.from, relation);
      if (relation.kind === "timed") {
        append(this.times, relation.from, relation);
        const { from, media, range, startMs } = relation;
        // A primary playback surface may expose one seek command per utterance.
        // Word cues alone and secondary clocks do not create more buttons.
        if (!range && media === doc.meta.primaryMedia && this.nodes.get(from)?.func === "q.utterance" &&
            !hasMoment.has(from) && startMs < (this.playback.get(from)?.startMs ?? Infinity)) {
          this.playback.set(from, relation);
        }
      }
      if ("to" in relation) targets.add(relation.to);
      targets.add(relation.from);
    }

    // A confidence badge alone is insufficient. Its evidence must actually identify
    // the group, and contradictory assessments about it or its links keep it open.
    const evidence = new Map(doc.provenance
      .filter((e) => e.outcome === "mapped" || e.outcome === "merged")
      .map((e) => [e.id, new Set(e.targets)]));
    for (const a of doc.assessments) {
      const aside = this.nodes.get(a.node)?.func === "q.aside";
      if (a.field !== "purpose" && !(aside && a.field === "role")) continue;
      if (a.confidence === "high" && a.evidence.some((id) => evidence.get(id)?.has(a.node))) {
        if (a.field === (aside ? "role" : "purpose")) this.verified.add(a.node);
      } else {
        targets.add(a.node);
      }
    }
    for (const target of targets) {
      let id: string | undefined = target;
      while (id && !this.protected.has(id)) {
        this.protected.add(id);
        id = parents.get(id);
      }
    }
    this.inactive = this.mode === "full" ? new Set() :
      inactiveLocales(this.nodes.values(), parents, this.protected, options.locales);
  }

  collapse(group: Actions): boolean {
    return this.mode === "focus" && !this.protected.has(group.id) &&
      this.verified.has(group.id) && group.purpose === "share" &&
      group.items.every((link) => link.purpose === "share" && link.dest.kind !== "unresolved");
  }

  collapseSponsor(id: string): boolean {
    const node = this.nodes.get(id);
    return node?.func === "q.aside" && node.role === "sponsor" && this.mode === "focus" &&
      !this.protected.has(id) && this.verified.has(id);
  }
}
