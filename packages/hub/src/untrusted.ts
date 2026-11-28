// Text a model wrote after reading files (session results, the hub's notes), wrapped for the
// hub's LLM so that it cannot close its envelope or forge the state block.
export function untrusted(source: string, text: string): string {
  const escapeMarkup = (value: string) => value.replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  return `<untrusted source="${escapeMarkup(source)}">\n${escapeMarkup(text)}\n</untrusted>`;
}
