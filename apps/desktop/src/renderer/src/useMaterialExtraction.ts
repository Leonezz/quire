import { useCallback, useEffect, useRef, useState } from "react";

import type { MaterialRecord } from "../../shared/contracts";
import { agentStore, useAgentRun, useAgentStatus } from "./agentStore";
import { read } from "./api";
import { canRebuild, type RebuildState } from "./RebuildBanner";

/** Tracks uncontracted materials already auto-dispatched to the agent extraction layer in this session. */
const autoExtractedMaterials = new Set<string>();

type RebuildPhase =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "failed"; error?: string | undefined };

/**
 * Whether a captured page/newsletter has no deterministic contract yet (`generic_fallback` or
 * `degraded_plaintext`), or matched a single-sample `provisional` learned recipe that sibling articles
 * on the same domain can now cross-validate.
 */
export function needsAgentExtraction(material: MaterialRecord): boolean {
  return (
    material.capture !== undefined &&
    material.rebuiltAs === undefined &&
    material.origin !== "agent" &&
    (material.quality.safety === "degraded_plaintext" ||
      material.extraction?.origin === "generic_fallback" ||
      (material.extraction?.origin === "learned_recipe" && material.extraction?.provisional === true))
  );
}

function extractionChanged(before: MaterialRecord, after: MaterialRecord): boolean {
  return (
    before.reader?.payload !== after.reader?.payload ||
    before.extraction?.origin !== after.extraction?.origin ||
    before.extraction?.key !== after.extraction?.key ||
    before.extraction?.provisional !== after.extraction?.provisional ||
    before.quality.safety !== after.quality.safety ||
    before.title !== after.title
  );
}

export interface UseMaterialExtractionOptions {
  material: MaterialRecord;
  temporary?: boolean;
  panelSession: string | undefined;
  onRevealAgentPanel: () => void;
  onMaterialSaved: (record: MaterialRecord) => void;
}

export interface MaterialExtractionController {
  rebuild: RebuildState;
  rebuildError: string | undefined;
  rebuildSession: string | undefined;
  setRebuildSession: (sessionId: string | undefined) => void;
  onRebuild: (() => void) | undefined;
  onReextract: (() => void) | undefined;
  onRevertRebuild: (() => void) | undefined;
}

/**
 * Manages contract-only automatic background agent extraction, manual rebuilds,
 * and one-click snapshot reverts (`<id>.prev.json`) for a captured material.
 */
export function useMaterialExtraction({
  material,
  temporary,
  panelSession,
  onRevealAgentPanel,
  onMaterialSaved,
}: UseMaterialExtractionOptions): MaterialExtractionController {
  const [rebuildSession, setRebuildSession] = useState<string | undefined>(undefined);
  const [rebuildPhase, setRebuildPhase] = useState<RebuildPhase>({ kind: "idle" });
  const rebuildRun = useAgentRun(rebuildSession);
  const { status: agentStatus } = useAgentStatus();

  useEffect(() => {
    setRebuildSession(undefined);
    setRebuildPhase({ kind: "idle" });
  }, [material.id]);

  const rebuildOutcome = rebuildRun?.outcome;
  useEffect(() => {
    if (rebuildOutcome && rebuildOutcome.status !== "done") {
      setRebuildPhase({ kind: "failed", error: rebuildOutcome.message });
    }
  }, [rebuildOutcome]);

  const rebuild: RebuildState =
    rebuildPhase.kind === "starting" || (rebuildRun !== undefined && rebuildOutcome === undefined)
      ? "running"
      : rebuildPhase.kind === "failed"
        ? "failed"
        : "idle";

  const startRebuild = useCallback(
    async (options?: { background?: boolean }) => {
      const background = options?.background === true;
      if (!background) {
        onRevealAgentPanel();
      }
      setRebuildPhase({ kind: "starting" });
      try {
        const result = await agentStore.ask({
          context: { kind: "material", materialId: material.id },
          task: "rebuild",
          text: "",
          ...(panelSession ? { sessionId: panelSession } : {}),
        });
        if (!result.ok) {
          setRebuildPhase({ kind: "failed", error: result.message });
          return;
        }
        setRebuildSession(result.sessionId);
        setRebuildPhase({ kind: "idle" });
      } catch (cause: unknown) {
        setRebuildPhase({
          kind: "failed",
          error: cause instanceof Error ? cause.message : "The agent did not answer.",
        });
      }
    },
    [material.id, onRevealAgentPanel, panelSession],
  );

  // Deterministic first, agent last: a stale record (extracted by an older build) is first re-run
  // through the current built-in contracts and learned recipes from its stored capture. Only when the
  // refreshed record still has no contract (or only a provisional rule) does one silent background
  // agent extraction/verification pass run, without stealing focus.
  const currentMaterialId = useRef(material.id);
  currentMaterialId.current = material.id;
  useEffect(() => {
    const agentSignedIn = Boolean(agentStatus?.available && agentStatus.account);
    if (
      temporary ||
      !needsAgentExtraction(material) ||
      !agentSignedIn ||
      rebuild !== "idle" ||
      autoExtractedMaterials.has(material.id)
    ) {
      return;
    }
    autoExtractedMaterials.add(material.id);
    const id = material.id;
    void (async () => {
      let current = material;
      try {
        const refreshed = await read.refreshMaterialExtraction(id);
        if (extractionChanged(material, refreshed)) onMaterialSaved(refreshed);
        current = refreshed;
      } catch {
        // Keep the record as it was; the agent pass below still applies.
      }
      if (currentMaterialId.current !== id || !needsAgentExtraction(current)) return;
      void startRebuild({ background: true });
    })();
    // Fires once per material id (autoExtractedMaterials); `onMaterialSaved` is read at call time.
  }, [
    agentStatus?.account,
    agentStatus?.available,
    material.capture,
    material.extraction?.origin,
    material.extraction?.provisional,
    material.id,
    material.origin,
    material.quality.safety,
    material.rebuiltAs,
    temporary,
    rebuild,
    startRebuild,
  ]);

  const revertRebuild = useCallback(async () => {
    try {
      autoExtractedMaterials.add(material.id);
      const reverted = await read.revertMaterialExtraction(material.id);
      onMaterialSaved(reverted);
    } catch (cause: unknown) {
      setRebuildPhase({
        kind: "failed",
        error: cause instanceof Error ? cause.message : "Could not revert extraction.",
      });
    }
  }, [material.id, onMaterialSaved]);

  const canResetExtraction = Boolean(
    material.extraction?.hasPrevious ||
      (material.capture !== undefined &&
        material.extraction?.origin &&
        (material.extraction.origin.startsWith("agent_") ||
          material.extraction.origin === "learned_recipe")),
  );
  const onRebuild = canRebuild(material) ? () => void startRebuild({ background: false }) : undefined;
  const onRevertRebuild = canResetExtraction ? () => void revertRebuild() : undefined;
  // A plain-text message has an archived MIME source even when there was no
  // standalone HTML capture. It can use the local extractor without an agent.
  const archivedMail = material.origin === "email" && !material.rebuiltAs;
  const onReextract = !temporary && !canResetExtraction && (canRebuild(material) || archivedMail)
    ? () => void revertRebuild() : undefined;
  const rebuildError = rebuildPhase.kind === "failed" ? rebuildPhase.error : undefined;

  return {
    rebuild,
    rebuildError,
    rebuildSession,
    setRebuildSession,
    onRebuild,
    onReextract,
    onRevertRebuild,
  };
}
