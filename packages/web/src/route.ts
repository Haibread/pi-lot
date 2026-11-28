export type View =
  | "overview"
  | "live"
  | "approval"
  | "workstations"
  | "enrol"
  | "policy"
  | "proposal"
  | "reply";
export type Tab = "overview" | "live" | "approval" | "workstations";

export interface Route {
  view: View;
  id: string | null;
}

const VIEWS: ReadonlySet<string> = new Set([
  "overview",
  "live",
  "approval",
  "workstations",
  "enrol",
  "policy",
  "proposal",
  "reply",
]);

export const TAB_OF: Record<View, Tab> = {
  overview: "overview",
  reply: "overview",
  live: "live",
  approval: "approval",
  workstations: "workstations",
  enrol: "workstations",
  policy: "workstations",
  proposal: "overview",
};

export function parseRoute(hash: string): Route {
  const [view = "", ...rest] = hash.replace(/^#/, "").split("/");
  if (!VIEWS.has(view)) {
    return { view: "overview", id: null };
  }
  const id = rest.join("/");
  return { view: view as View, id: id.length > 0 ? decodeURIComponent(id) : null };
}

export function href(view: View, id?: string | number | null): string {
  return id === undefined || id === null
    ? `#${view}`
    : `#${view}/${encodeURIComponent(String(id))}`;
}
