import { useCallback, useEffect, useState } from "react";
import type { MaterialRecord } from "../../shared/contracts";
import { read } from "./api";
import type { ReaderTagsProps } from "./ReaderToolbar";

/**
 * Shared state and persistence for the reader toolbar's Tags popover (`#`):
 * toggles tags via `updateMaterialMeta` (preserving case-insensitive uniqueness)
 * and hands the updated record back so the reader header and Library stay in sync.
 */
export function useMaterialTags(
  material: MaterialRecord,
  onMaterialSaved: (record: MaterialRecord) => void,
): ReaderTagsProps {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    setOpen(false);
    setError(undefined);
  }, [material.id]);

  const onOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) setError(undefined);
  }, []);

  const onToggle = useCallback(async (tag: string, present: boolean) => {
    const trimmed = tag.trim();
    if (!trimmed) return false;
    const key = trimmed.toLowerCase();
    const current = material.tags;
    const next = present
      ? current.some((entry) => entry.toLowerCase() === key)
        ? current
        : [...current, trimmed]
      : current.filter((entry) => entry.toLowerCase() !== key);
    if (next.length === current.length && next.every((entry, idx) => entry === current[idx])) {
      return true;
    }
    setBusy(true);
    setError(undefined);
    try {
      const updated = await read.updateMaterialMeta(material.id, { tags: next });
      onMaterialSaved(updated);
      return true;
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Could not update tags.");
      return false;
    } finally {
      setBusy(false);
    }
  }, [material.id, material.tags, onMaterialSaved]);

  return { value: material.tags, open, onOpenChange, onToggle, busy, error };
}
