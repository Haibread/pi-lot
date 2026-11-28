// Text a model wrote after reading files (session results, the hub's notes), wrapped for the
// hub's LLM so that it cannot close its envelope or forge the state block.
export function escapeMarkup(value: string): string {
  return value.replaceAll("<", "&lt;").replaceAll('"', "&quot;");
}

export function untrusted(source: string, text: string): string {
  return `<untrusted source="${escapeMarkup(source)}">\n${escapeMarkup(text)}\n</untrusted>`;
}

export const FIELD_CHARS = 300;

// A field a workstation or a session wrote, for one line of a report: a line break in it would
// let it forge the lines after it.
export function oneLine(text: string, max: number = FIELD_CHARS): string {
  const flat = text.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, " ");
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

// The longest start of the text that fits the room once escaped, followed by the marker.
export function fit(text: string, room: number, marker: string): string {
  if (escapeMarkup(text).length <= room) {
    return text;
  }
  const limit = room - escapeMarkup(marker).length;
  let used = 0;
  let end = 0;
  for (const char of text) {
    const cost = escapeMarkup(char).length;
    if (used + cost > limit) {
      break;
    }
    used += cost;
    end += char.length;
  }
  return `${text.slice(0, end)}${marker}`;
}
