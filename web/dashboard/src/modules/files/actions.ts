import { exec } from "../../api";
import { actionErrorText, actionResult, type ActionResult } from "../../lib/action-result";
import { buildTmpClear, buildTmpDelete, buildTmpPut } from "./model";

/**
 * Run one unified tmp write through the shared action-result rule.
 * Builders validate the name, content size, and space before any pod call.
 */

async function runBuilt(built: ReturnType<typeof buildTmpPut>, emptyText: string): Promise<ActionResult> {
  if (!built.ok) return { text: built.error, bad: true };
  try {
    const raw = await exec(built.tool, built.args);
    return actionResult(raw, { emptyText });
  } catch (err) {
    return { text: actionErrorText(err), bad: true };
  }
}

export async function runTmpPut(space: string, name: string, content: string): Promise<ActionResult> {
  const built = buildTmpPut(space, name, content);
  const label = built.ok ? `${String(built.args.name)} in ${String(built.args.space)}` : "";
  return runBuilt(built, `Saved ${label}.`);
}

export async function runTmpDelete(space: string, name: string): Promise<ActionResult> {
  const built = buildTmpDelete(space, name);
  const label = built.ok ? `${String(built.args.name)} from ${String(built.args.space)}` : "";
  return runBuilt(built, `Deleted ${label}.`);
}

export async function runTmpClear(space: string): Promise<ActionResult> {
  const built = buildTmpClear(space);
  const label = built.ok ? String(built.args.space) : "";
  return runBuilt(built, `Cleared ${label}.`);
}
