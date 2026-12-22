// Notices when the model repeats a call that keeps giving the same result (idea from Hermes' tool guardrails).

const WARN_AT = 3;
const BLOCK_AFTER = 5;
/** A success here may change what other calls return, so their history no longer counts as "no progress". */
const CHANGES_STATE = new Set(["write", "edit", "multi_edit", "notebook_edit", "bash", "task"]);
/** Waiting on something with the same command is legitimate, so shell commands are warned about but never blocked. */
const NEVER_BLOCK = new Set(["bash"]);

export class RepeatGuard {
  private readonly seen = new Map<string, { output: string; count: number }>();

  /** A refusal when this exact call has already returned the same thing too often, else undefined. */
  refuse(name: string, args: Record<string, unknown>): string | undefined {
    const entry = this.seen.get(key(name, args));
    if (!entry || entry.count < BLOCK_AFTER || NEVER_BLOCK.has(name)) return undefined;
    return `not run: this exact ${name} call already returned the same result ${entry.count} times. Try a different approach, or answer with what you know.`;
  }

  /** Record a result. Returns a note for the model once the same call has given the same result three times. */
  observe(name: string, args: Record<string, unknown>, result: { ok: boolean; output: string }): string | undefined {
    const id = key(name, args);
    const previous = this.seen.get(id);
    const count = previous?.output === result.output ? previous.count + 1 : 1;
    if (result.ok && CHANGES_STATE.has(name)) this.seen.clear();
    this.seen.set(id, { output: result.output, count });
    return count >= WARN_AT ? `[note: this same call has now returned the same result ${count} times. Change your approach.]` : undefined;
  }
}

function key(name: string, args: Record<string, unknown>): string {
  return `${name} ${JSON.stringify(args)}`;
}
