// ============================================================
// Code Review — small shared UI pieces: action menus, avatars,
// icons, and the state pill.
// ============================================================

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CodeReviewDetail } from "../../../../shared/ipc-types";

// ------------------------------------------------------------
// ActionMenu — a pill button that opens a menu of actions.
// ------------------------------------------------------------

export interface ActionMenuItem {
  label: string;
  description?: string;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
}

interface ActionMenuProps {
  label: string;
  items: (ActionMenuItem | "separator")[];
  variant?: "primary" | "secondary";
  disabled?: boolean;
  busy?: boolean;
  title?: string;
}

export function ActionMenu({ label, items, variant = "secondary", disabled, busy, title }: ActionMenuProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const isDisabled = disabled || busy;
  const base =
    "flex items-center gap-1.5 h-7 pl-3 pr-2 rounded-full text-[13px] font-medium transition-colors disabled:cursor-not-allowed";
  const style =
    variant === "primary"
      ? isDisabled
        ? "bg-[var(--ctp-surface0)] text-[var(--ctp-overlay1)]"
        : "bg-[var(--ctp-text)] text-[var(--ctp-base)] hover:opacity-90"
      : isDisabled
        ? "bg-[var(--ctp-surface0)]/60 text-[var(--ctp-overlay1)]"
        : "bg-[var(--ctp-surface0)] text-[var(--ctp-text)] hover:bg-[var(--ctp-surface1)]";

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        title={title}
        disabled={isDisabled}
        onClick={() => setOpen((o) => !o)}
        className={`${base} ${style}`}
      >
        {busy ? `${label}…` : label}
        <ChevronDown />
      </button>
      {open && (
        <div
          className="absolute right-0 top-full mt-1.5 z-50 min-w-[220px] rounded-lg border border-[var(--ctp-surface1)] bg-[var(--ctp-mantle)] p-1 shadow-xl"
          role="menu"
        >
          {items.map((item, i) =>
            item === "separator" ? (
              <div key={`sep-${i}`} className="my-1 h-px bg-[var(--ctp-surface0)]" />
            ) : (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false);
                  item.onSelect();
                }}
                className={[
                  "block w-full rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors",
                  item.disabled
                    ? "cursor-not-allowed text-[var(--ctp-overlay0)]"
                    : item.danger
                      ? "text-[var(--ctp-red)] hover:bg-[var(--ctp-surface0)]"
                      : "text-[var(--ctp-text)] hover:bg-[var(--ctp-surface0)]",
                ].join(" ")}
              >
                <div>{item.label}</div>
                {item.description && (
                  <div className="mt-0.5 text-[11px] text-[var(--ctp-overlay1)]">{item.description}</div>
                )}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------
// Avatar — GitHub avatar with an initial-letter fallback.
// ------------------------------------------------------------

export function Avatar({ login, size = 16 }: { login: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  if (!login || failed) {
    return (
      <span
        className="inline-flex shrink-0 items-center justify-center rounded-full bg-[var(--ctp-surface1)] font-semibold uppercase text-[var(--ctp-subtext1)]"
        style={{ width: size, height: size, fontSize: Math.max(8, size * 0.5) }}
      >
        {login.slice(0, 1) || "?"}
      </span>
    );
  }
  return (
    <img
      src={`https://github.com/${encodeURIComponent(login)}.png?size=${size * 2}`}
      alt=""
      width={size}
      height={size}
      onError={() => setFailed(true)}
      className="shrink-0 rounded-full bg-[var(--ctp-surface1)]"
      style={{ width: size, height: size }}
    />
  );
}

// ------------------------------------------------------------
// State pill — Open / Draft / Merged / Closed.
// ------------------------------------------------------------

const STATE_STYLE: Record<CodeReviewDetail["state"], { label: string; color: string }> = {
  open: { label: "Open", color: "var(--ctp-green)" },
  draft: { label: "Draft", color: "var(--ctp-overlay2)" },
  merged: { label: "Merged", color: "var(--ctp-mauve)" },
  closed: { label: "Closed", color: "var(--ctp-red)" },
};

export function StatePill({ state }: { state: CodeReviewDetail["state"] }) {
  const s = STATE_STYLE[state];
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[13px] font-medium"
      style={{ color: s.color, backgroundColor: `color-mix(in srgb, ${s.color} 14%, transparent)` }}
    >
      <PullRequestIcon size={13} />
      {s.label}
    </span>
  );
}

// ------------------------------------------------------------
// Icons (stroke icons, 24px grid, matching the ActivityBar set)
// ------------------------------------------------------------

function Svg({ size = 14, children }: { size?: number; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  );
}

export function ChevronDown({ size = 12 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="m6 9 6 6 6-6" />
    </Svg>
  );
}

export function ChevronRight({ size = 12 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="m9 6 6 6-6 6" />
    </Svg>
  );
}

export function PullRequestIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="6" cy="6" r="2" />
      <circle cx="6" cy="18" r="2" />
      <circle cx="18" cy="18" r="2" />
      <path d="M6 8v8" />
      <path d="M18 16V9a3 3 0 0 0-3-3h-4" />
      <path d="M13 3.5 10.5 6 13 8.5" />
    </Svg>
  );
}

export function SearchIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </Svg>
  );
}

export function RefreshIcon({ size = 14, spinning }: { size?: number; spinning?: boolean }) {
  return (
    <span className="inline-flex" style={spinning ? { animation: "spin 1s linear infinite" } : undefined}>
      <Svg size={size}>
        <path d="M20 11a8 8 0 1 0-2.3 5.7" />
        <path d="M20 4v7h-7" />
      </Svg>
    </span>
  );
}

export function LinkIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
    </Svg>
  );
}

export function ExternalIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M14 4h6v6" />
      <path d="M20 4 10 14" />
      <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
    </Svg>
  );
}

export function ArrowRight({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </Svg>
  );
}

export function ArrowUp({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M12 19V5" />
      <path d="m6 11 6-6 6 6" />
    </Svg>
  );
}

export function PlusIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </Svg>
  );
}

export function MinusIcon({ size = 14 }: { size?: number }) {
  return (
    <Svg size={size}>
      <path d="M5 12h14" />
    </Svg>
  );
}

/** Square icon button used in the toolbar's icon group. */
export function IconButton({
  title,
  onClick,
  children,
  disabled,
}: {
  title: string;
  onClick: () => void;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--ctp-subtext0)] transition-colors hover:bg-[var(--ctp-surface1)] hover:text-[var(--ctp-text)] disabled:cursor-not-allowed disabled:opacity-40"
    >
      {children}
    </button>
  );
}
