interface StrikeAgents {
  primary?: string;
  backup?: string;
}

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`.toLowerCase();
}

export function normalizeStrikeText(text: string, agents?: StrikeAgents): string | undefined {
  const count = /Strike\s+#(\d+)\b/i.exec(text)?.[1]
    ?? /Strike\s+recorded\b[^:\n]*:\s*(\d+)\s*\/2\b/i.exec(text)?.[1];
  if (!count) return undefined;

  const explicitRole = /\b(Primary|Backup)\s+Agent\b/i.exec(text)?.[1]?.toLowerCase();
  const lowerText = text.toLowerCase();
  const role = explicitRole === "backup" || (agents?.backup && (lowerText.includes(agents.backup.toLowerCase()) || lowerText.includes(shortAddress(agents.backup))))
    ? "Backup"
    : "Primary";
  return `Strike #${count} recorded for ${role} Agent`;
}
