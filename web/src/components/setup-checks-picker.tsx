"use client";

import { cx } from "@/components/ui";
import type { SetupCheck } from "@/lib/api";
import { orderedChecks, SETUP_CHECKS } from "@/lib/setup-checks";

/** Checkboxes for the optional setup checks. Each one becomes part of the candidate's
 * agreement, so changing them after the candidate agreed asks the candidate again. */
export function SetupChecksPicker({
  value,
  onChange,
  disabled = false,
}: {
  value: SetupCheck[];
  onChange: (v: SetupCheck[]) => void;
  disabled?: boolean;
}) {
  return (
    <div className="grid gap-2">
      {SETUP_CHECKS.map((c) => {
        const on = value.includes(c.key);
        return (
          <label
            key={c.key}
            className={cx(
              "flex gap-3 rounded-xl border p-3 text-sm",
              disabled ? "cursor-not-allowed opacity-70" : "cursor-pointer",
              on ? "border-accent bg-accent-soft/50" : "border-line hover:bg-sunken/50",
            )}
          >
            <input
              type="checkbox"
              name="setup_checks"
              value={c.key}
              checked={on}
              disabled={disabled}
              onChange={() => onChange(orderedChecks(on ? value.filter((k) => k !== c.key) : [...value, c.key]))}
              className="mt-0.5 accent-[var(--color-accent)]"
            />
            <span>
              <span className="font-medium">{c.label}</span>
              <span className="block text-muted">{c.help}</span>
            </span>
          </label>
        );
      })}
    </div>
  );
}
