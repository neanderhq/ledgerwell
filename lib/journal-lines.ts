export function hasReversibleLines(lines: ReadonlyArray<{ cents: string }>) {
  return lines.length >= 2 && lines.every(line => BigInt(line.cents) !== 0n)
    && lines.reduce((total, line) => total + BigInt(line.cents), 0n) === 0n;
}
