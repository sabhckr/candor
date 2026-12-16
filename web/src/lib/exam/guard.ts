/** Copy, cut, paste, drag-and-drop, the right-click menu and the common shortcuts are
 * switched off inside the exam page, and each attempt is counted. Nothing on the clipboard
 * is ever read. This applies to this page only: the computer's own clipboard, screenshots
 * and other devices are outside a web page's reach, and Candor does not claim otherwise. */

export type Count = (type: string) => void;

const SHORTCUTS = new Set(["c", "x", "v", "a", "p", "s", "u"]);

export function installCopyBlock(root: HTMLElement, count: Count, onBlocked: () => void): () => void {
  const block = (type: string) => (e: Event) => {
    e.preventDefault();
    count(type);
    onBlocked();
  };
  const onKey = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && SHORTCUTS.has(e.key.toLowerCase())) {
      e.preventDefault();
      count("shortcut_blocked");
      onBlocked();
    }
  };
  const handlers: [string, EventListener][] = [
    ["copy", block("copy_blocked")],
    ["cut", block("cut_blocked")],
    ["paste", block("paste_blocked")],
    ["contextmenu", block("context_menu_blocked")],
    ["dragstart", block("drop_blocked")],
    ["drop", block("drop_blocked")],
  ];
  for (const [name, fn] of handlers) root.addEventListener(name, fn);
  root.addEventListener("keydown", onKey);
  return () => {
    for (const [name, fn] of handlers) root.removeEventListener(name, fn);
    root.removeEventListener("keydown", onKey);
  };
}
