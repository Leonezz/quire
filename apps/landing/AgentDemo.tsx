import { useState, type ReactNode } from "react";
import { ArrowUp, History, Plus } from "lucide-react";
import {
  AgentToolLine, AgentTurn, Button, CitationPill, InspectorSection, Menu, MenuItem,
  MenuSelect, MenuTrigger, Panel,
} from "@read/ui";
import "./agent.css";

const examples = [
  {
    action: "Explain",
    question: "Why does the moving shade matter?",
    answer: "The shadow passes the reader’s feet while the book stays open on one page. A few lines can fill an afternoon.",
    citations: [0],
  },
  {
    action: "Verify",
    question: "Did the reader finish the book?",
    answer: "The essay never says. The reader tells us only that they read a single page three times.",
    citations: [0],
  },
  {
    action: "Related",
    question: "What connects these two essays?",
    answer: "Both writers pause on a page. One reads it three times under an oak. The other leaves a question mark in the margin.",
    citations: [0, 1],
  },
  {
    action: "Summarise",
    question: "What could I try on my next page?",
    answer: "Read one passage twice. Leave a question in the margin for your future self.",
    citations: [0, 1],
  },
] as const;

type Example = typeof examples[number];
type Source = { title: string };
const questions = examples.map(({ question }) => ({ id: question, label: question }));

export function AgentDemo({ children, sources, onOpen }: {
  children: ReactNode;
  sources: [Source, Source];
  onOpen: (index: number) => void;
}) {
  const [example, setExample] = useState<Example | null>(examples[2]);
  const [previous, setPrevious] = useState<Example[]>([examples[2]]);
  const [draft, setDraft] = useState<Example>(examples[0]);

  function show(item: Example) {
    setExample(item);
    setPrevious((items) => [item, ...items.filter((other) => other !== item)]);
    setDraft(examples[(examples.indexOf(item) + 1) % examples.length]!);
  }

  return (
    <div className="ask-demo">
      {children}
      <Panel title="Agent" onClose={() => onOpen(0)} className="ask-panel">
        <InspectorSection title="Context">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate rounded-pill bg-content px-2.5 text-[12.5px] font-medium leading-[26px] shadow-[0_0_0_1px_var(--separator)]">
              {sources[0].title}
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              <Button variant="quiet" size="sm" aria-label="New conversation" isDisabled={!example} onPress={() => setExample(null)}>
                <Plus />
              </Button>
              <MenuTrigger>
                <Button variant="quiet" size="sm" aria-label="Conversation history"><History /></Button>
                <Menu aria-label="Sample conversations">
                  {previous.map((item) => (
                    <MenuItem key={item.action} id={item.action} onAction={() => show(item)} textValue={item.question}>
                      {item.question}
                    </MenuItem>
                  ))}
                </Menu>
              </MenuTrigger>
            </div>
          </div>
          <div className="ask-actions" role="group" aria-label="Choose an example question">
            {examples.map((item) => (
              <Button key={item.action} size="sm" aria-pressed={item === example} onPress={() => show(item)}>
                {item.action}
              </Button>
            ))}
          </div>
        </InspectorSection>

        <div key={example?.action} className="ask-exchange" aria-live="polite">
          {example ? (
            <>
              <AgentTurn role="user">{example.question}</AgentTurn>
              <div className="ask-tools grid min-w-0 gap-1">
                {example.citations.length > 1 && <AgentToolLine name="library_search" status="done" summary="“reading” → 2 hits" />}
                <AgentToolLine name="material_read" status="done" summary={sources[example.citations.at(-1)!].title} />
              </div>
              <AgentTurn role="agent">
                <span className="t-stream">
                  {example.answer.split(" ").map((word, i) => (
                    <span key={i} style={{ animationDelay: `${24 * i}ms` }}>{word} </span>
                  ))}
                </span>
                <span className="ask-citations">
                  {example.citations.map((index) => (
                    <CitationPill key={index} id={String(index)} label={sources[index].title} onPress={() => onOpen(index)} />
                  ))}
                </span>
              </AgentTurn>
            </>
          ) : (
            <p className="text-[13px] text-label-2">Choose a sample question below, or pick an action above.</p>
          )}
        </div>

        {/* Keep the desktop composer footprint, but only offer questions the demo can answer locally. */}
        <div className="ask-composer">
          <span className="text-[11.5px] text-label-3">Sample question</span>
          <div className="flex min-w-0 items-center justify-between gap-1">
            <MenuSelect aria-label="Sample question" options={questions} value={draft.question}
              onChange={(question) => setDraft(examples.find((item) => item.question === question)!)} />
            <Button size="sm" variant="primary" aria-label="Send sample question" onPress={() => show(draft)}>
              <ArrowUp />
            </Button>
          </div>
        </div>
      </Panel>
    </div>
  );
}
