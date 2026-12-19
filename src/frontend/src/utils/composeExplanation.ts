import type { ComposeErrorExplanation } from '@/types/compose';

/** The explanation as plain log lines, for the modal that shows only a status and a log. */
export function explanationLines(e: ComposeErrorExplanation): string[] {
  const lines = ['', `What this means: ${e.summary}`];
  if (e.service) lines.push(`Service: ${e.service}`);
  if (e.subject) lines.push(`Value: ${e.subject}`);
  lines.push(e.hint);
  if (e.env_vars.length) {
    lines.push(`Variables this file uses that are already set in the environment compose runs in: ${e.env_vars.join(', ')}`);
  }
  return lines;
}
