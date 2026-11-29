export type View = "overview" | "live" | "workstations" | "enrol" | "reply";
export type Tab = "overview" | "live" | "workstations";

export interface Route {
  view: View;
  id: string | null;
}

const VIEWS: ReadonlySet<string> = new Set(["overview", "live", "workstations", "enrol", "reply"]);

export const TAB_OF: Record<View, Tab> = {
  overview: "overview",
  reply: "overview",
  live: "live",
  workstations: "workstations",
  enrol: "workstations",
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
