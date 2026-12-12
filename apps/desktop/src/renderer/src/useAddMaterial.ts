import { useCallback, useEffect, useRef, useState } from "react";
import type { OpenUrlResult } from "../../shared/contracts";
import { read } from "./api";

// Keep the preflight in step with quire_engine::infra::net::MAX_BYTES.
const MAX_BYTES = 32 * 1024 * 1024;

export function useAddMaterial(onAdded: (id: string, existing: boolean) => Promise<void>) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const submit = useCallback(async (load: () => Promise<OpenUrlResult>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setError(undefined);
    try {
      const result = await load();
      if (!result.ok) throw new Error(result.message);
      await onAdded(result.material.id, Boolean(result.existing));
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not add this material. Try again.");
      setOpen(true);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [onAdded]);
  const file = useCallback((input: File) => submit(async () => {
    if (!input.size) throw new Error("This file is empty. Choose another file.");
    if (input.size > MAX_BYTES) throw new Error("Choose a file up to 32 MB.");
    return read.openFile({ name: input.name, mediaType: input.type, bytes: new Uint8Array(await input.arrayBuffer()) });
  }), [submit]);
  useEffect(() => {
    const over = (event: DragEvent) => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); };
    const drop = (event: DragEvent) => {
      const input = event.dataTransfer?.files[0];
      if (!input) return;
      event.preventDefault();
      if (!open && document.querySelector('[role="dialog"]')) return;
      void file(input);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => { window.removeEventListener("dragover", over); window.removeEventListener("drop", drop); };
  }, [file, open]);
  return {
    open, busy, error, setOpen, file,
    close: () => { setOpen(false); setError(undefined); },
    url: (url: string) => submit(() => read.openUrl(url)),
  };
}
