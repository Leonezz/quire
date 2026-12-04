import { useEffect, useState } from "react";
import { Settings as SettingsIcon, User } from "lucide-react";
import { Button, Icon } from "@read/ui";
import type { AccountStatus } from "../../shared/contracts";
import { read } from "./api";
import { useResolvedImage } from "./useResolvedImage";

export interface SidebarAccountProps {
  onOpenAccount: () => void;
  onOpenSettings: () => void;
}

/**
 * Bottom-left sidebar footer: the signed-in GitHub account (or a Sign in entry) on the left,
 * and the Settings gear on the right. Clicking the account jumps straight to Settings › Account.
 */
export function SidebarAccount({ onOpenAccount, onOpenSettings }: SidebarAccountProps) {
  const [status, setStatus] = useState<AccountStatus | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    read.accountStatus().then((s) => { if (!cancelled) setStatus(s); }).catch(() => undefined);
    const unsubscribe = read.onAccountChanged((s) => { if (!cancelled) setStatus(s); });
    return () => { cancelled = true; unsubscribe(); };
  }, []);

  const user = status?.signedIn ? status.user : undefined;
  const avatarSrc = useResolvedImage(user?.avatarUrl);
  const subtitle = user
    ? (user.email ?? (user.mailEnabled ? "Newsletter mail" : "GitHub account"))
    : status?.signingIn
      ? "Finish in browser…"
      : status?.lastError
        ? "Signed out"
        : undefined;

  return (
    <div className="mx-2.5 mt-1 flex items-center gap-1 border-t border-separator-soft pt-2">
      <Button
        variant="quiet"
        size="sm"
        aria-label={user ? `Account: ${user.githubLogin}` : status?.signingIn ? "Signing in" : "Sign in"}
        className="h-auto min-w-0 flex-1 justify-start gap-2 px-2 py-1.5 text-left"
        onPress={onOpenAccount}
      >
        {avatarSrc ? (
          <img src={avatarSrc} alt="" className="size-6 shrink-0 rounded-full object-cover" />
        ) : (
          <span className="relative flex size-6 shrink-0 items-center justify-center rounded-full bg-fill text-label-2">
            <Icon of={User} size="sm" />
            {!user && status?.lastError ? <span aria-hidden="true" className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-red" /> : null}
          </span>
        )}
        <span className="grid min-w-0 flex-1 leading-tight">
          <span className="truncate text-[12.5px] font-medium text-label">
            {user ? user.githubLogin : status?.signingIn ? "Signing in…" : "Sign in"}
          </span>
          {subtitle ? <span className="truncate text-[11px] font-normal text-label-3">{subtitle}</span> : null}
        </span>
      </Button>
      <Button
        variant="quiet"
        size="sm"
        aria-label="Settings (⌘,)"
        className="shrink-0 px-2 text-label-2"
        onPress={onOpenSettings}
      >
        <Icon of={SettingsIcon} size="md" />
      </Button>
    </div>
  );
}
