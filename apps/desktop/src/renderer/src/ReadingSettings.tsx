import { Check, Type } from "lucide-react";
import { Button, ChoiceCard, ChoiceCardGroup, DialogTrigger, Icon, Popover, Segment, Segmented, Switch, ToolbarButton, cx } from "@read/ui";
import { DEFAULT_PREFS, SIZES, prefsStyle, type ReadingPrefs } from "./readingPrefs";
import { SettingsFieldRow, SettingsGroup, SettingsRow } from "./SettingsLayout";

function PopoverRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[84px_minmax(0,1fr)] items-center gap-2.5">
      <span className="text-[12.5px] font-medium text-label-2">{label}</span>
      {children}
    </div>
  );
}

const TYPEFACES = [
  ["sans", "SF Pro", "Clean UI sans", "font-sans"],
  ["serif", "New York", "Bookish serif", "font-serif"],
  ["mono", "Mono", "Technical mono", "font-mono"],
] as const;

const MEASURE_PREVIEW_WIDTH: Record<ReadingPrefs["measure"], string> = {
  narrow: "max-w-[380px]",
  normal: "max-w-[470px]",
  wide: "max-w-full",
};

export function isDefaultReadingPrefs(prefs: ReadingPrefs): boolean {
  return (
    prefs.font === DEFAULT_PREFS.font &&
    prefs.size === DEFAULT_PREFS.size &&
    prefs.measure === DEFAULT_PREFS.measure &&
    prefs.lineHeight === DEFAULT_PREFS.lineHeight &&
    prefs.theme === DEFAULT_PREFS.theme &&
    prefs.justify === DEFAULT_PREFS.justify &&
    prefs.focus === DEFAULT_PREFS.focus &&
    prefs.contentPolicy === DEFAULT_PREFS.contentPolicy
  );
}

type ReadingSettingsProps = {
  prefs: ReadingPrefs;
  onChange: (next: ReadingPrefs) => void;
  showContentPolicy?: boolean;
};

function ContentPolicy({ prefs, onChange }: ReadingSettingsProps) {
  return (
    <Segmented
      aria-label="Article content"
      className="flex"
      selectedKeys={[prefs.contentPolicy]}
      onSelectionChange={(keys) => {
        const [policy] = keys;
        if (policy === "focus" || policy === "full") onChange({ ...prefs, contentPolicy: policy });
      }}
    >
      <Segment id="focus" className="flex-1">Focused</Segment>
      <Segment id="full" className="flex-1">Full</Segment>
    </Segmented>
  );
}

/** Compact reading controls for the reader toolbar's Aa popover (392px wide). */
export function ReadingControls({ prefs, onChange, showContentPolicy = false }: ReadingSettingsProps) {
  const set = <K extends keyof ReadingPrefs>(key: K, value: ReadingPrefs[K]) => onChange({ ...prefs, [key]: value });
  const sizeIndex = SIZES.indexOf(prefs.size);
  return (
    <div className="grid gap-3">
      {showContentPolicy && (
        <PopoverRow label="Content">
          <ContentPolicy prefs={prefs} onChange={onChange} />
        </PopoverRow>
      )}
      <PopoverRow label="Typeface">
        <ChoiceCardGroup
          aria-label="Typeface"
          className="grid-cols-3 gap-1.5"
          selectedKeys={[prefs.font]}
          onSelectionChange={(keys) => {
            const k = [...keys][0];
            if (k) set("font", k as ReadingPrefs["font"]);
          }}
        >
          {TYPEFACES.map(([key, name, , cls]) => (
            <ChoiceCard key={key} id={key} aria-label={name} className="items-center gap-0.5 px-2 py-2 text-center">
              <b className={cx("text-[21px] font-medium leading-6 text-label", cls)}>Aa</b>
              <small className={cx("text-[11.5px] font-medium", prefs.font === key ? "text-accent-text" : "text-label-3")}>{name}</small>
            </ChoiceCard>
          ))}
        </ChoiceCardGroup>
      </PopoverRow>
      <PopoverRow label="Size">
        <div className="inline-flex items-center rounded-pill bg-fill p-0.5">
          <Button variant="quiet" size="sm" isDisabled={sizeIndex <= 0} onPress={() => set("size", SIZES[sizeIndex - 1] ?? prefs.size)} aria-label="Smaller"><span className="text-[12px] leading-none">A</span></Button>
          <span className="min-w-[54px] text-center text-[12.5px] font-medium tabular-nums text-label-2">{prefs.size} px</span>
          <Button variant="quiet" size="sm" isDisabled={sizeIndex >= SIZES.length - 1} onPress={() => set("size", SIZES[sizeIndex + 1] ?? prefs.size)} aria-label="Larger"><span className="text-[15.5px] leading-none">A</span></Button>
        </div>
      </PopoverRow>
      <PopoverRow label="Measure">
        <Segmented aria-label="Measure" className="flex" selectedKeys={[prefs.measure]} onSelectionChange={(keys) => { const k = [...keys][0]; if (k) set("measure", k as ReadingPrefs["measure"]); }}>
          <Segment id="narrow" className="flex-1">Narrow</Segment>
          <Segment id="normal" className="flex-1">Normal</Segment>
          <Segment id="wide" className="flex-1">Wide</Segment>
        </Segmented>
      </PopoverRow>
      <PopoverRow label="Line height">
        <Segmented aria-label="Line height" className="flex" selectedKeys={[prefs.lineHeight]} onSelectionChange={(keys) => { const k = [...keys][0]; if (k) set("lineHeight", k as ReadingPrefs["lineHeight"]); }}>
          <Segment id="tight" className="flex-1">Tight</Segment>
          <Segment id="comfortable" className="flex-1">Comfortable</Segment>
          <Segment id="loose" className="flex-1">Loose</Segment>
        </Segmented>
      </PopoverRow>
      <PopoverRow label="Theme">
        <Segmented aria-label="Theme" className="flex" selectedKeys={[prefs.theme]} onSelectionChange={(keys) => { const k = [...keys][0]; if (k) set("theme", k as ReadingPrefs["theme"]); }}>
          <Segment id="light" className="flex-1">Light</Segment>
          <Segment id="sepia" className="flex-1">Paper</Segment>
          <Segment id="dark" className="flex-1">Dark</Segment>
          <Segment id="system" className="flex-1">System</Segment>
        </Segmented>
      </PopoverRow>
      <PopoverRow label="Justify">
        <Switch isSelected={prefs.justify} onChange={(v) => set("justify", v)} aria-label="Justify text" />
      </PopoverRow>
      <PopoverRow label="Focus mode">
        <div className="flex items-center gap-2.5">
          <Switch isSelected={prefs.focus} onChange={(v) => set("focus", v)} aria-label="Focus mode" />
          <span className="text-[11.5px] text-label-3">Hides the inspector and the progress line</span>
        </div>
      </PopoverRow>
      <div className="flex items-center justify-between pt-1 text-[11.5px] text-label-3">
        <span>Applies to every material</span>
        <Button variant="plain" size="sm" onPress={() => onChange(showContentPolicy ? DEFAULT_PREFS : { ...DEFAULT_PREFS, contentPolicy: prefs.contentPolicy })}>Reset</Button>
      </div>
    </div>
  );
}

/** Full Settings › Reading pane: live typography specimen plus grouped Appearance and Typography cards. */
export function ReadingSettingsPane({ prefs, onChange }: { prefs: ReadingPrefs; onChange: (next: ReadingPrefs) => void }) {
  const set = <K extends keyof ReadingPrefs>(key: K, value: ReadingPrefs[K]) => onChange({ ...prefs, [key]: value });
  const sizeIndex = SIZES.indexOf(prefs.size);
  const specimenStyle = prefsStyle(prefs) as React.CSSProperties;

  return (
    <div className="grid gap-5">
      <SettingsGroup title="Preview">
        <div style={specimenStyle} className="bg-content px-5 py-4">
          <div className={cx("mx-auto transition-[max-width] duration-200", MEASURE_PREVIEW_WIDTH[prefs.measure])}>
            <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] font-medium uppercase tracking-[.06em] text-label-3">
              <span>Specimen</span>
              <span className="tabular-nums normal-case tracking-normal">
                {TYPEFACES.find(([k]) => k === prefs.font)?.[1]} · {prefs.size} px · {prefs.measure}
              </span>
            </div>
            <p className="m-0 mb-1.5 text-[17px] font-semibold leading-6 tracking-[-.012em] text-label" style={{ fontFamily: "var(--font-display)" }}>
              On the Craft of Close Reading
            </p>
            <p
              className="m-0 text-label-2"
              style={{
                font: "var(--t-reading)",
                textAlign: prefs.justify ? "justify" : "start",
              }}
            >
              Good reading tools step behind the page. Steady rhythm, generous margins, and quiet chrome let complex arguments settle without distraction.
            </p>
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup title="Appearance">
        <SettingsRow label="Color theme" hint="Applies across the reading surface and window chrome.">
          <Segmented
            aria-label="Theme"
            selectedKeys={[prefs.theme]}
            onSelectionChange={(keys) => {
              const k = [...keys][0];
              if (k) set("theme", k as ReadingPrefs["theme"]);
            }}
          >
            <Segment id="light">Light</Segment>
            <Segment id="sepia">Paper</Segment>
            <Segment id="dark">Dark</Segment>
            <Segment id="system">System</Segment>
          </Segmented>
        </SettingsRow>
        <SettingsRow label="Article content" hint="Focused keeps extras such as sharing links collapsible. Full opens all sections.">
          <ContentPolicy prefs={prefs} onChange={onChange} />
        </SettingsRow>
        <SettingsRow label="Focus mode" hint="Hides the inspector rail and the bottom reading progress line.">
          <Switch isSelected={prefs.focus} onChange={(v) => set("focus", v)} aria-label="Focus mode" />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Typography & page" footer="Reading preferences apply immediately to every article, transcript, and reflowed PDF.">
        <SettingsFieldRow label="Typeface" hint="Body font for articles, transcripts, and reflowed papers.">
          <ChoiceCardGroup
            aria-label="Typeface"
            className="grid-cols-3 gap-2.5"
            selectedKeys={[prefs.font]}
            onSelectionChange={(keys) => {
              const k = [...keys][0];
              if (k) set("font", k as ReadingPrefs["font"]);
            }}
          >
            {TYPEFACES.map(([key, name, subtitle, cls]) => {
              const active = prefs.font === key;
              return (
                <ChoiceCard key={key} id={key} aria-label={name} className="gap-2 px-3.5 py-3">
                  <div className="flex w-full items-start justify-between gap-2">
                    <b className={cx("text-[22px] font-medium leading-7 tracking-[-.01em] text-label", cls)}>Aa</b>
                    {active ? (
                      <span className="grid size-5 shrink-0 place-items-center rounded-full bg-accent text-on-accent">
                        <Icon of={Check} size="sm" />
                      </span>
                    ) : (
                      <span aria-hidden="true" className="size-5 shrink-0 rounded-full border border-separator bg-content" />
                    )}
                  </div>
                  <div className="grid gap-0.5">
                    <span className={cx("text-[13px] font-semibold leading-[17px]", active ? "text-accent-text" : "text-label")}>{name}</span>
                    <small className="text-[11.5px] font-normal leading-[15px] text-label-3">{subtitle}</small>
                  </div>
                </ChoiceCard>
              );
            })}
          </ChoiceCardGroup>
        </SettingsFieldRow>
        <SettingsRow label="Text size" hint="Base font size from 16 px to 22 px.">
          <div className="inline-flex items-center rounded-pill bg-fill p-[3px]">
            <Button variant="quiet" size="sm" isDisabled={sizeIndex <= 0} onPress={() => set("size", SIZES[sizeIndex - 1] ?? prefs.size)} aria-label="Smaller"><span className="text-[12px] leading-none">A</span></Button>
            <span className="min-w-[58px] text-center text-[12.5px] font-semibold tabular-nums text-label">{prefs.size} px</span>
            <Button variant="quiet" size="sm" isDisabled={sizeIndex >= SIZES.length - 1} onPress={() => set("size", SIZES[sizeIndex + 1] ?? prefs.size)} aria-label="Larger"><span className="text-[15.5px] leading-none">A</span></Button>
          </div>
        </SettingsRow>
        <SettingsRow label="Column width" hint="Target line measure of the reading column.">
          <Segmented aria-label="Measure" selectedKeys={[prefs.measure]} onSelectionChange={(keys) => { const k = [...keys][0]; if (k) set("measure", k as ReadingPrefs["measure"]); }}>
            <Segment id="narrow">Narrow</Segment>
            <Segment id="normal">Normal</Segment>
            <Segment id="wide">Wide</Segment>
          </Segmented>
        </SettingsRow>
        <SettingsRow label="Line spacing" hint="Vertical leading between lines of body text.">
          <Segmented aria-label="Line height" selectedKeys={[prefs.lineHeight]} onSelectionChange={(keys) => { const k = [...keys][0]; if (k) set("lineHeight", k as ReadingPrefs["lineHeight"]); }}>
            <Segment id="tight">Tight</Segment>
            <Segment id="comfortable">Comfortable</Segment>
            <Segment id="loose">Loose</Segment>
          </Segmented>
        </SettingsRow>
        <SettingsRow label="Justify text" hint="Aligns body paragraphs flush to both margins.">
          <Switch isSelected={prefs.justify} onChange={(v) => set("justify", v)} aria-label="Justify text" />
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}

/** The Aa popover. Every control changes the page live; the values apply to every material. */
export function ReadingSettings({ prefs, onChange, showContentPolicy = false }: ReadingSettingsProps) {
  return (
    <DialogTrigger>
      <ToolbarButton aria-label="Reading settings"><Type /></ToolbarButton>
      <Popover placement="bottom end" className="w-[392px]" aria-label="Reading settings">
        <ReadingControls prefs={prefs} onChange={onChange} showContentPolicy={showContentPolicy} />
      </Popover>
    </DialogTrigger>
  );
}
