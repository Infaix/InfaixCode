import fs from "node:fs";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";

function realpathLoose(target: string): string {
  let current = path.resolve(target);
  const rest: string[] = [];
  while (!fs.existsSync(current)) {
    // A link whose target does not exist yet: writing through it would create a file wherever it points.
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new ApiError(ErrorCodes.BAD_REQUEST, `path goes through a broken link: ${target}`);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    rest.unshift(path.basename(current));
    current = parent;
  }
  const real = fs.realpathSync(current);
  return rest.length > 0 ? path.join(real, ...rest) : real;
}

/** Resolve a tool path inside the workspace, following symlinks. Escapes throw. */
export function resolveWithin(root: string, candidate: string): string {
  const realRoot = fs.realpathSync(root);
  const absolute = path.isAbsolute(candidate) ? candidate : path.resolve(realRoot, candidate);
  const realTarget = realpathLoose(absolute);
  const relative = path.relative(realRoot, realTarget);
  const inside = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  if (!inside) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, `path escapes workspace: ${candidate}`);
  }
  return realTarget;
}
