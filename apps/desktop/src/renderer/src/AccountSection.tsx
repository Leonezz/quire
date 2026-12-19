import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Laptop, LogOut, Mail, RefreshCw, Trash2, User } from "lucide-react";
import { Button, Chip, ConfirmSheet, Icon, Switch, TextField } from "@read/ui";
import type { AccountStatus, AddressRecord, AddressesResponse, DeviceRecord } from "../../shared/contracts";
import { accountErrorOf } from "./accountErrors";
import { read } from "./api";
import { isImeComposing } from "./format";
import { SettingsFieldRow, SettingsGroup, SettingsRow, StatusBadge } from "./SettingsLayout";
import { useResolvedImage } from "./useResolvedImage";

// Settings › Account: GitHub sign-in through the Quire server, the newsletter addresses it unlocks,
// and the Macs signed in to it. Everything else in Quire works signed out; this section says so.

export const ACCOUNT_PITCH = "Sign in to get an email address for newsletters. Everything else in Quire works without an account.";
const TAG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

const dateOf = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

function Alert({ children }: { children: React.ReactNode }) {
  return <p role="alert" className="t-text-in m-0 rounded-card bg-red-soft px-3.5 py-2.5 text-[12.5px] text-red-text">{children}</p>;
}

function AddressRow({
  address,
  onCopy,
  copied,
  onDisable,
}: {
  address: AddressRecord;
  onCopy: () => void;
  copied: boolean;
  onDisable?: (() => void) | undefined;
}) {
  const off = Boolean(address.disabledAt);
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="flex min-w-[200px] flex-1 flex-wrap items-center gap-2">
        <code className={`min-w-0 break-words font-mono text-[12.5px] ${off ? "text-label-3 line-through" : "text-label"}`}>
          {address.address}
        </code>
        {address.kind === "primary" ? <Chip tone="accent">Primary</Chip> : null}
        {address.label ? <Chip>{address.label}</Chip> : null}
        {address.retiresAt && !off ? <Chip>stops {dateOf(address.retiresAt)}</Chip> : null}
        {off ? <Chip>disabled</Chip> : null}
      </div>
      {!off ? (
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" variant="default" className="gap-1" onPress={onCopy}>
            {copied ? <Check /> : <Copy />}
            {copied ? "Copied" : "Copy"}
          </Button>
          {onDisable ? (
            <Button size="sm" variant="quiet" className="gap-1 text-red-text data-[hovered]:bg-red-soft data-[hovered]:text-red-text" onPress={onDisable}>
              Disable
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function MailAddresses({ onError }: { onError: (message: string | undefined) => void }) {
  const [data, setData] = useState<AddressesResponse | undefined>(undefined);
  const [tag, setTag] = useState("");
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [copied, setCopied] = useState<string | undefined>(undefined);
  const [disabling, setDisabling] = useState<AddressRecord | undefined>(undefined);
  const [syncNote, setSyncNote] = useState<string | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    read.mailAddresses()
      .then((d) => { if (!cancelled) setData(d); })
      .catch((cause: unknown) => { if (!cancelled) onError(accountErrorOf(cause, "Could not load your addresses.").message); });
    return () => { cancelled = true; };
  }, [onError]);

  const run = async (key: string, action: () => Promise<AddressesResponse>) => {
    setBusy(key); onError(undefined);
    try { setData(await action()); return true; } catch (cause: unknown) { onError(accountErrorOf(cause).message); return false; } finally { setBusy(undefined); }
  };
  const copy = (address: AddressRecord) => {
    void navigator.clipboard?.writeText(address.address);
    setCopied(address.id);
    setTimeout(() => setCopied((current) => (current === address.id ? undefined : current)), 1500);
  };
  const addAlias = async () => {
    const t = tag.trim().toLowerCase();
    if (!TAG_RE.test(t)) { onError("Use 1–32 lowercase letters, digits or dashes."); return; }
    if (await run("alias", () => read.mailCreateAlias(t))) setTag("");
  };
  const checkMail = async () => {
    setBusy("sync"); onError(undefined); setSyncNote(undefined);
    try {
      const r = await read.mailSyncNow();
      setSyncNote(r.fetched === 0 && !r.failed ? "No new mail." : `${r.added} new in the Inbox${r.failed ? ` · ${r.failed} could not be filed` : ""}.`);
    } catch (cause: unknown) { onError(accountErrorOf(cause).message); } finally { setBusy(undefined); }
  };

  if (!data) {
    return (
      <SettingsGroup title="Newsletter mail">
        <div className="px-4 py-4 text-[13px] text-label-3">Reading your addresses…</div>
      </SettingsGroup>
    );
  }

  const active = data.addresses.filter((a) => !a.disabledAt);
  const primary = active.find((a) => a.kind === "primary" && !a.retiresAt);

  if (!primary) {
    return (
      <SettingsGroup title="Newsletter mail">
        <SettingsRow
          label="Newsletter address"
          hint="Get an address, then subscribe to newsletters with it. New issues arrive directly in your Inbox."
        >
          <Button variant="primary" size="sm" className="gap-1" isDisabled={busy !== undefined} onPress={() => void run("enable", () => read.mailEnable())}>
            <Mail />{busy === "enable" ? "Getting an address…" : "Get a newsletter address"}
          </Button>
        </SettingsRow>
      </SettingsGroup>
    );
  }

  const aliases = data.addresses.filter((a) => a.kind === "alias");
  const retiring = active.filter((a) => a.kind === "primary" && a.retiresAt);

  return (
    <SettingsGroup
      title="Newsletter mail"
      footer={
        <>
          {data.usage.active} of {data.limits.activeAddresses} active · {data.usage.createdLast30Days} of {data.limits.creationsPer30Days} created in the last 30 days. Any <code>+word</code> after the address works too and needs no slot.
        </>
      }
    >
      <ul aria-label="Newsletter addresses" className="m-0 grid list-none divide-y divide-separator-soft p-0">
        <AddressRow address={primary} copied={copied === primary.id} onCopy={() => copy(primary)} />
        {retiring.map((a) => <AddressRow key={a.id} address={a} copied={copied === a.id} onCopy={() => copy(a)} />)}
        {aliases.map((a) => <AddressRow key={a.id} address={a} copied={copied === a.id} onCopy={() => copy(a)} onDisable={() => setDisabling(a)} />)}
      </ul>

      <SettingsFieldRow label="Add alias" hint="Create a dedicated +tag address that can be disabled independently.">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
          <TextField
            aria-label="New alias"
            placeholder="alias, e.g. stratechery"
            value={tag}
            onChange={setTag}
            className="[&_input]:font-mono [&_input]:text-[13px]"
            onKeyDown={(event) => { if (!isImeComposing(event) && event.key === "Enter") { event.preventDefault(); void addAlias(); } }}
          />
          <Button isDisabled={busy !== undefined || !tag.trim()} onPress={() => void addAlias()}>
            {busy === "alias" ? "Adding…" : "Add alias"}
          </Button>
        </div>
      </SettingsFieldRow>

      <SettingsRow
        label="Only accept registered aliases"
        hint={data.acceptOnlyRegisteredAliases ? "Only the aliases listed above receive mail." : "Any +word tag after your primary address receives mail."}
      >
        <Switch
          aria-label="Only accept registered aliases"
          isSelected={data.acceptOnlyRegisteredAliases}
          isDisabled={busy !== undefined}
          onChange={(value) => void run("policy", () => read.mailSetAliasPolicy(value))}
        />
      </SettingsRow>

      <SettingsRow
        label="Mail sync"
        hint="Fetch held newsletter issues into this Mac’s Inbox."
        detail={syncNote ? <span role="status" className="text-[12px] text-label-2">{syncNote}</span> : undefined}
      >
        <Button size="sm" variant="default" className="gap-1" isDisabled={busy !== undefined} onPress={() => void checkMail()}>
          <RefreshCw />{busy === "sync" ? "Checking…" : "Check mail now"}
        </Button>
      </SettingsRow>

      <ConfirmSheet
        isOpen={disabling !== undefined}
        title="Disable this alias?"
        message={`Mail to ${disabling?.address ?? ""} will bounce from now on. A disabled alias cannot be turned back on.`}
        confirmLabel="Disable"
        busyLabel="Disabling…"
        busy={busy === "disable"}
        onConfirm={() => { const a = disabling; if (a) void run("disable", () => read.mailDisableAddress(a.id)).then(() => setDisabling(undefined)); }}
        onCancel={() => { if (busy !== "disable") setDisabling(undefined); }}
      />
    </SettingsGroup>
  );
}

function Devices({ onError }: { onError: (message: string | undefined) => void }) {
  const [devices, setDevices] = useState<DeviceRecord[] | undefined>(undefined);
  const load = useCallback(
    () => read.accountDevices().then((d) => setDevices(d.devices)).catch((cause: unknown) => onError(accountErrorOf(cause, "Could not list your Macs.").message)),
    [onError],
  );
  useEffect(() => { void load(); }, [load]);
  if (!devices) return null;

  return (
    <SettingsGroup title="Signed-in Macs">
      <ul aria-label="Signed-in Macs" className="m-0 grid list-none divide-y divide-separator-soft p-0">
        {devices.map((d) => (
          <li key={d.id} className="flex items-center justify-between gap-3 px-4 py-3 text-[13px]">
            <div className="flex min-w-0 items-center gap-2.5">
              <Icon of={Laptop} size="md" className="text-label-3" />
              <span className="min-w-0 truncate font-medium text-label">{d.name}</span>
              {d.current ? (
                <StatusBadge tone="ok">this Mac</StatusBadge>
              ) : (
                <span className="text-[12px] text-label-3">last seen {dateOf(d.lastSeenAt)}</span>
              )}
            </div>
            {!d.current ? (
              <Button
                size="sm"
                variant="quiet"
                onPress={() => void read.accountRemoveDevice(d.id).then(load, (cause: unknown) => onError(accountErrorOf(cause).message))}
              >
                Sign out
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </SettingsGroup>
  );
}

export function AccountSection() {
  const [status, setStatus] = useState<AccountStatus | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const avatarSrc = useResolvedImage(status?.signedIn ? status.user?.avatarUrl : undefined);

  useEffect(() => {
    let cancelled = false;
    read.accountStatus()
      .then((s) => {
        if (cancelled) return;
        setStatus(s);
        if (s.signedIn) void read.accountRefresh().then((fresh) => { if (!cancelled) setStatus(fresh); }).catch(() => undefined);
      })
      .catch(() => undefined);
    const unsubscribe = read.onAccountChanged((s) => { if (!cancelled) setStatus(s); });
    return () => { cancelled = true; unsubscribe(); };
  }, []);

  const signIn = async () => {
    setError(undefined);
    try { await read.accountSignIn(); setStatus((s) => (s ? { ...s, signingIn: true } : s)); } catch (cause: unknown) { setError(accountErrorOf(cause).message); }
  };
  const deleteAccount = async () => {
    setBusy(true); setError(undefined);
    try { await read.accountDelete(); setConfirmDelete(false); } catch (cause: unknown) { setError(accountErrorOf(cause).message); } finally { setBusy(false); }
  };

  if (!status) {
    return (
      <div className="rounded-card border border-separator bg-content px-5 py-8 text-center text-[13px] text-label-3">
        Checking the account…
      </div>
    );
  }

  if (!status.signedIn) {
    return (
      <div className="grid gap-4">
        {status.lastError ? <Alert>{status.lastError}</Alert> : null}
        {error ? <Alert>{error}</Alert> : null}
        <SettingsGroup
          title="Quire account"
          footer="Quire keeps your library, notes, and reading on this Mac. The server only holds newsletter mail until your Macs fetch it, for up to 30 days."
        >
          <div className="grid gap-3.5 px-5 py-5">
            <div className="flex items-start gap-3.5">
              <div className="grid size-10 shrink-0 place-items-center rounded-full bg-accent-soft text-accent-text">
                <Icon of={User} size="md" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold text-label">Optional newsletter inbox</div>
                <p className="m-0 mt-0.5 text-[12.5px] leading-[17.5px] text-label-2">{ACCOUNT_PITCH}</p>
              </div>
            </div>
            {status.signingIn ? (
              <div className="flex flex-wrap items-center gap-2 rounded-control bg-content-2 px-3.5 py-2.5">
                <span role="status" className="text-[13px] text-label-2">Finish signing in in your browser…</span>
                <div className="ml-auto flex items-center gap-1.5">
                  <Button size="sm" variant="quiet" onPress={() => void read.accountCancelSignIn()}>Cancel</Button>
                  <Button size="sm" variant="plain" onPress={() => void signIn()}>Open the browser again</Button>
                </div>
              </div>
            ) : (
              <div>
                <Button variant="primary" onPress={() => void signIn()}>Sign in with GitHub</Button>
              </div>
            )}
          </div>
        </SettingsGroup>
      </div>
    );
  }

  const user = status.user!;
  return (
    <div className="grid gap-5">
      <div className="flex items-center justify-between gap-4 rounded-card border border-separator bg-content px-4 py-3.5">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {avatarSrc ? (
            <img src={avatarSrc} alt="" className="size-10 shrink-0 rounded-full object-cover ring-1 ring-separator" />
          ) : (
            <div className="grid size-10 shrink-0 place-items-center rounded-full bg-accent-soft text-accent-text">
              <Icon of={User} size="md" />
            </div>
          )}
          <div className="grid min-w-0">
            <strong className="truncate text-[14px] font-semibold leading-5 text-label">{user.githubLogin}</strong>
            <span className="truncate text-[12px] text-label-3">{user.email ?? "GitHub account"}</span>
          </div>
        </div>
        <Button size="sm" variant="default" className="shrink-0 gap-1" onPress={() => void read.accountSignOut()}>
          <LogOut />Sign out
        </Button>
      </div>

      {error ? <Alert>{error}</Alert> : null}

      <MailAddresses onError={setError} />
      <Devices onError={setError} />

      <SettingsGroup title="Danger zone">
        <SettingsRow
          label="Delete Quire account"
          hint="Stops incoming newsletter mail and signs out every Mac. Your local library on this Mac is untouched."
        >
          <Button
            size="sm"
            variant="quiet"
            className="gap-1 text-red-text data-[hovered]:bg-red-soft data-[hovered]:text-red-text"
            onPress={() => setConfirmDelete(true)}
          >
            <Trash2 />Delete account…
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <ConfirmSheet
        isOpen={confirmDelete}
        title="Delete your Quire account?"
        message="Mail stops arriving and every Mac is signed out. Signing in again within 7 days undoes this; after that the account and any held mail are erased. Your library on this Mac is not touched."
        confirmLabel="Delete account"
        busyLabel="Deleting…"
        busy={busy}
        onConfirm={() => void deleteAccount()}
        onCancel={() => { if (!busy) setConfirmDelete(false); }}
      />
    </div>
  );
}
