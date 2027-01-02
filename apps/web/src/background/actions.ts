/** Returns only the actions whose work finished, so the native queue can acknowledge them. */
export async function storedActions<Item extends { id: string }>(
  items: Item[],
  apply: (item: Item) => Promise<void>,
  failed: (item: Item) => void
): Promise<string[]> {
  const stored: string[] = [];
  for (const item of items) {
    try {
      await apply(item);
      stored.push(item.id);
    } catch {
      failed(item);
    }
  }
  return stored;
}
