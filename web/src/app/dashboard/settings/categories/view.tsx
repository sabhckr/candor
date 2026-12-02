"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Badge, Button, cx, ErrorText } from "@/components/ui";
import { api, type Schemas } from "@/lib/api";
import { canManageHiring, useStaffSession } from "@/lib/staff-session";

type Category = Schemas["CategoryOut"];

export function CategoriesPage() {
  const session = useStaffSession();
  const hr = canManageHiring(session);
  const [cats, setCats] = useState<Category[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [description, setDescription] = useState("");
  const [quickTag, setQuickTag] = useState(true);
  const [adding, setAdding] = useState(false);

  const load = useCallback(() => {
    api<Category[]>("/api/observation-categories").then(setCats, (e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  async function patch(c: Category, body: Partial<Pick<Category, "enabled" | "quick_tag" | "sort_order">>) {
    setBusy(c.id);
    setError("");
    try {
      const updated = await api<Category>(`/api/observation-categories/${c.id}`, { method: "PATCH", body });
      setCats((list) => list?.map((x) => (x.id === c.id ? updated : x)) ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    } finally {
      setBusy(null);
    }
  }

  async function move(i: number, dir: -1 | 1) {
    if (!cats) return;
    const a = cats[i];
    const b = cats[i + dir];
    if (!a || !b) return;
    // Renumber so the order is explicit even if earlier values tied.
    const order = cats.map((c) => c.id);
    [order[i], order[i + dir]] = [order[i + dir], order[i]];
    setBusy(a.id);
    try {
      const updated = await Promise.all(
        order.map((id, n) => {
          const c = cats.find((x) => x.id === id)!;
          return c.sort_order === n * 10 ? Promise.resolve(c) : api<Category>(`/api/observation-categories/${id}`, { method: "PATCH", body: { sort_order: n * 10 } });
        }),
      );
      setCats(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not reorder");
      load();
    } finally {
      setBusy(null);
    }
  }

  async function add(e: FormEvent) {
    e.preventDefault();
    setAdding(true);
    setError("");
    try {
      const c = await api<Category>("/api/observation-categories", { method: "POST", body: { label, description, quick_tag: quickTag } });
      setCats((list) => [...(list ?? []), c]);
      setLabel("");
      setDescription("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add the category");
    } finally {
      setAdding(false);
    }
  }

  return (
    <div className="max-w-3xl space-y-6">
      <header>
        <p className="eyebrow">Settings</p>
        <h1 className="mt-1 font-display text-4xl">Observation categories</h1>
        <p className="mt-2 text-ink-2">
          Categories organise the observation feed and the quick tags interviewers use for notes
          in the live room. They describe <em>what happened</em> (for example “Shared screen” or
          “Asked to repeat the question”), never a judgment about the person. Labels that judge
          honesty, character, confidence or emotion are refused.
        </p>
      </header>
      <ErrorText>{error}</ErrorText>

      {!cats ? (
        <p className="text-sm text-muted">Loading…</p>
      ) : (
        <ul className="card divide-y divide-line">
          {cats.map((c, i) => (
            <li key={c.id} className={cx("flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3", !c.enabled && "opacity-60")}>
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-2 font-medium">
                  {c.label}
                  {c.built_in && <Badge>Built in</Badge>}
                  {!c.enabled && <Badge tone="warn">Hidden</Badge>}
                </p>
                {c.description && <p className="text-sm text-ink-2">{c.description}</p>}
              </div>
              {hr && (
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <label className="flex items-center gap-1.5">
                    <input type="checkbox" checked={c.quick_tag} disabled={busy === c.id} onChange={(e) => void patch(c, { quick_tag: e.target.checked })} className="accent-[var(--color-accent)]" />
                    Quick tag
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input type="checkbox" checked={c.enabled} disabled={busy === c.id} onChange={(e) => void patch(c, { enabled: e.target.checked })} className="accent-[var(--color-accent)]" />
                    Shown
                  </label>
                  <span className="flex">
                    <button type="button" aria-label={`Move ${c.label} up`} disabled={i === 0 || !!busy} onClick={() => void move(i, -1)} className="rounded px-1.5 hover:bg-sunken disabled:opacity-30">↑</button>
                    <button type="button" aria-label={`Move ${c.label} down`} disabled={i === cats.length - 1 || !!busy} onClick={() => void move(i, 1)} className="rounded px-1.5 hover:bg-sunken disabled:opacity-30">↓</button>
                  </span>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {hr ? (
        <form onSubmit={add} className="card space-y-3 p-5">
          <h2 className="font-medium">Add a category</h2>
          <div>
            <label className="label" htmlFor="cat-label">Label</label>
            <input id="cat-label" className="field" required maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Asked to repeat the question" />
          </div>
          <div>
            <label className="label" htmlFor="cat-desc">Description <span className="font-normal text-muted">(optional)</span></label>
            <input id="cat-desc" className="field" maxLength={400} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={quickTag} onChange={(e) => setQuickTag(e.target.checked)} className="accent-[var(--color-accent)]" />
            Offer as a quick tag in the live room
          </label>
          <Button type="submit" busy={adding}>Add category</Button>
        </form>
      ) : (
        <p className="text-sm text-muted">Only HR managers and admins can change categories.</p>
      )}
    </div>
  );
}
