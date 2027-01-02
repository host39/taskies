export function maxInputCodeUnits(characters: number): number {
  // Native maxlength counts UTF-16 code units. The domain validates the actual character count.
  return characters * 2;
}
