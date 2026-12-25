import { findProgram } from "#platform";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export type InputClassification =
  | { kind: "slash"; name: string; args: string }
  | { kind: "bang"; command: string }
  | { kind: "memory"; text: string }
  | { kind: "prompt"; text: string }
  | { kind: "empty" };

/**
 * Classify a single line of input.
 * - "/name args" → slash command
 * - "!cmd" → shell command
 * - "# note" (hash + space) → memory append
 * - Otherwise → prompt (or empty if whitespace only)
 */
export function classifyInput(line: string): InputClassification {
  const trimmed = line.trim();

  if (!trimmed) {
    return { kind: "empty" };
  }

  if (trimmed.startsWith("/")) {
    const match = /^\/(\S+)\s*(.*?)$/.exec(trimmed);
    if (match) {
      return { kind: "slash", name: match[1], args: match[2] };
    }
    return { kind: "slash", name: trimmed.slice(1), args: "" };
  }

  if (trimmed.startsWith("!")) {
    return { kind: "bang", command: trimmed.slice(1).trim() };
  }

  // "# note" (hash followed by space) is memory; "#" alone or "#tag" (no space) is a prompt
  if (trimmed.startsWith("# ")) {
    return { kind: "memory", text: trimmed.slice(2).trim() };
  }

  return { kind: "prompt", text: line };
}

/**
 * Handle multiline input continuation.
 * - Lines ending with "\" continue to next line
 * - Triple backticks start/end code fence blocks
 * Returns { done: true, buffer: "complete input" } or { done: false, buffer: "incomplete" }
 */
export function continueLine(buffer: string, line: string): { done: boolean; buffer: string } {
  const combined = buffer ? buffer + "\n" + line : line;
  const lines = combined.split("\n");

  // Check for unterminated fences and line continuations
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "```") {
      inFence = !inFence;
    }
  }

  // If in fence, keep reading until closing ```
  if (inFence) {
    return { done: false, buffer: combined };
  }

  // Check all lines (not inside a fence) for backslash continuation
  // We need to track fence state line-by-line to know which lines are inside fences
  inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "```") {
      inFence = !inFence;
    } else if (!inFence && trimmed.endsWith("\\")) {
      // Not in a fence and line ends with backslash -> continuation
      return { done: false, buffer: combined };
    }
  }

  return { done: true, buffer: combined };
}

/**
 * Find path completion candidates.
 * - Git-aware when git ls-files works
 * - Else walk directory skipping node_modules/.git/dist
 * - Fuzzy subsequence match, ranked by tightness then length
 */
export function mentionCandidates(root: string, partial: string, limit = 20): string[] {
  const candidates: { path: string; score: number }[] = [];

  // Try git ls-files first
  try {
    const result = spawnSync(findProgram("git") ?? "git-is-not-installed", ["ls-files"], { cwd: root, encoding: "utf-8", stdio: ["pipe", "pipe", "ignore"] });
    if (result.status === 0 && result.stdout) {
      const files = result.stdout
        .split("\n")
        .filter((f) => f)
        .map((f) => f.replace(/\\/g, "/"));
      rankCandidates(candidates, files, partial, limit);
      return candidates.slice(0, limit).map((c) => c.path);
    }
  } catch {
    // Fall through to walk
  }

  // Walk directory tree
  const files = walkDir(root, "", partial);
  rankCandidates(candidates, files, partial, limit);
  return candidates.slice(0, limit).map((c) => c.path);
}

/**
 * Walk directory tree, skipping node_modules, .git, dist
 */
function walkDir(root: string, prefix: string, _partial: string, maxDepth = 10): string[] {
  if (maxDepth <= 0) return [];

  const skip = { node_modules: true, ".git": true, dist: true, ".infaix": true };
  const results: string[] = [];

  try {
    const entries = fs.readdirSync(path.join(root, prefix), { withFileTypes: true });
    for (const entry of entries) {
      if ((skip as Record<string, boolean>)[entry.name]) continue;
      const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      results.push(fullPath);
      if (entry.isDirectory()) {
        results.push(...walkDir(root, fullPath, _partial, maxDepth - 1));
      }
    }
  } catch {
    // ignore read errors
  }

  return results;
}

/**
 * Rank candidates by fuzzy match score (tightness + length)
 */
function rankCandidates(
  out: Array<{ path: string; score: number }>,
  candidates: string[],
  partial: string,
  limit: number,
): void {
  for (const candidate of candidates) {
    const score = fuzzyScore(candidate, partial);
    if (score > 0) {
      out.push({ path: candidate, score });
      if (out.length > limit * 2) break; // early exit if too many
    }
  }
  // Sort by score (descending) then length (ascending)
  out.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
}

/**
 * Fuzzy subsequence match score.
 * Higher score = tighter match (fewer gaps between chars)
 */
function fuzzyScore(text: string, pattern: string): number {
  // Empty pattern matches everything with low score
  if (!pattern) return 1;

  let textIdx = 0;
  let patIdx = 0;
  let consecutiveMatches = 0;
  let score = 0;

  const lowerText = text.toLowerCase();
  const lowerPattern = pattern.toLowerCase();

  while (textIdx < text.length && patIdx < lowerPattern.length) {
    if (lowerText[textIdx] === lowerPattern[patIdx]) {
      consecutiveMatches++;
      score += 10 + consecutiveMatches;
      patIdx++;
    } else {
      consecutiveMatches = 0;
    }
    textIdx++;
  }

  // Didn't match all pattern chars
  if (patIdx < lowerPattern.length) return 0;

  // Bonus for starting with pattern
  if (lowerText.startsWith(lowerPattern)) score += 100;
  // Penalty for length
  score -= text.length;

  return Math.max(1, score);
}

/**
 * Trim history to last N lines, preserving relative paths
 */
export function trimHistory(content: string, maxLines = 500): string {
  const lines = content.split("\n");
  if (lines.length <= maxLines) return content;
  return lines.slice(-maxLines).join("\n");
}
