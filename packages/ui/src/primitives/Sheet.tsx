import { Dialog, DialogTrigger, Heading, Modal, ModalOverlay, composeRenderProps, type DialogProps, type ModalOverlayProps } from "react-aria-components";
import { cx } from "../cx";

export { DialogTrigger };

/** Centered sheet: dimmed, blurred window behind; Esc and outside click dismiss. */
export type SheetSize = "md" | "lg" | "xl";
const sizes: Record<SheetSize, string> = { md: "w-[560px]", lg: "w-[760px]", xl: "w-[880px]" };

export function Sheet({ className, children, size = "md", ...props }: ModalOverlayProps & { children: React.ReactNode; size?: SheetSize | undefined }) {
  const isWindow = size === "xl";
  return (
    <ModalOverlay
      {...props}
      isDismissable
      className={composeRenderProps(className, (cls) => cx(
        "fixed inset-0 z-40 grid justify-center bg-[rgba(15,17,21,.26)] backdrop-blur-[6px] t-scrim",
        isWindow ? "place-items-center p-6" : "place-items-start pt-16",
        cls,
      ))}
    >
      <Modal className={cx(sizes[size], "t-modal max-w-[92vw] rounded-window bg-content outline-none", isWindow ? "shadow-window" : "shadow-float")}>{children}</Modal>
    </ModalOverlay>
  );
}

export function SheetDialog({ title, className, children, ...props }: DialogProps & { title: string; children: React.ReactNode }) {
  return (
    <Dialog {...props} className={cx("flex flex-col gap-4 p-6 pb-5 outline-none", className)}>
      <Heading slot="title" className="m-0 text-[18px] font-semibold leading-[23px] tracking-[-.015em] text-label">{title}</Heading>
      {children}
    </Dialog>
  );
}

/** Two-pane macOS window sheet (e.g. Settings): left navigation rail on ground, right content pane on content-2. */
export function SheetWindow({
  title,
  titleTrailing,
  sidebar,
  header,
  className,
  children,
  ...props
}: DialogProps & {
  title: string;
  titleTrailing?: React.ReactNode;
  sidebar: React.ReactNode;
  header?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Dialog
      {...props}
      className={cx(
        "grid h-[min(640px,84vh)] grid-cols-[216px_minmax(0,1fr)] overflow-hidden rounded-window outline-none",
        className,
      )}
    >
      <aside className="flex min-h-0 flex-col border-r border-separator bg-ground">
        <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 px-4">
          <Heading slot="title" className="m-0 text-[15px] font-semibold tracking-[-.012em] text-label">
            {title}
          </Heading>
          {titleTrailing}
        </div>
        {sidebar}
      </aside>
      <div className="flex min-h-0 min-w-0 flex-col bg-content-2">
        {header}
        {children}
      </div>
    </Dialog>
  );
}

export function SheetFooter({ children }: { children: React.ReactNode }) {
  return <div className="flex justify-end gap-2 pt-1">{children}</div>;
}
