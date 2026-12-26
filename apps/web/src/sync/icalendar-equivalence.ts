function boundary(stack: string[], match: RegExpExecArray, first: boolean) {
  if (match[1].toUpperCase() === "END") return stack.pop() === match[2];
  if (!stack.length && (!first || match[2] !== "VCALENDAR")) return false;
  stack.push(match[2]);
  return true;
}

// Compare all content lines, including fields and alarms opaque to Taskies.
// Keep component boundaries and repeated properties in order. A server may
// refold lines, reorder distinct properties or substitute its own PRODID.
function signature(body: string): string | undefined {
  const components: string[] = [];
  const result: string[] = [];
  const properties: { name: string; line: string }[] = [];
  const flush = () => {
    properties.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const property of properties) result.push(property.line);
    properties.length = 0;
  };
  let product = false;
  for (const line of body.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    if (!line) continue;
    const component = /^(BEGIN|END):([A-Z0-9-]+)$/i.exec(line);
    if (component) {
      flush();
      if (!boundary(components, component, !result.length)) return;
      result.push(line);
      continue;
    }
    const name = /^([^:;]+)[;:]/.exec(line)?.[1].toUpperCase();
    if (!components.length || !name || name.trim() === "BEGIN" || name.trim() === "END") return;
    if (components.length === 1 && /^PRODID:.+/i.test(line)) {
      if (product) return;
      product = true;
      properties.push({ name, line: "PRODID:" });
    } else properties.push({ name, line });
  }
  if (!components.length && result.length) return JSON.stringify(result);
}

export function sameCalendarCopy(expected: string, actual: string): boolean {
  const original = signature(expected);
  return original !== undefined && original === signature(actual);
}
