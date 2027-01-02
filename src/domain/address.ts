/** Same as server/src/utils/address.ts. One address line. Skips a city, state or PIN the address already contains (website addresses do). */
export function joinAddress(address: unknown, ...rest: unknown[]): string {
  const parts: string[] = [];
  for (const value of [address, ...rest]) {
    for (const piece of String(value ?? '').split(',')) {
      const text = piece.trim();
      if (text && !(parts.length > 0 && value !== address && parts.some((p) => p.toLowerCase() === text.toLowerCase()))) parts.push(text);
    }
  }
  return parts.join(', ');
}
