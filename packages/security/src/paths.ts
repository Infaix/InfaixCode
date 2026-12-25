import fs from "node:fs";
import path from "node:path";
import { ApiError, ErrorCodes } from "#contracts";
import { isSecretPath } from "#platform";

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

/** Resolve a tool path inside the workspace, following symlinks. Escapes throw, and so do saved keys and access tokens. */
export function resolveWithin(root: string, candidate: string): string {
  const realRoot = fs.realpathSync(root);
  const absolute = path.isAbsolute(candidate) ? candidate : path.resolve(realRoot, candidate);
  // Another drive or computer can never be inside. Looking there first would already make Windows sign in to a
  // server that a path such as \\host\share names.
  const drive = (file: string) => path.parse(path.resolve(file)).root.toLowerCase();
  if (drive(absolute) !== drive(realRoot) && drive(absolute) !== drive(root)) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, `path escapes workspace: ${candidate}`);
  }
  const realTarget = realpathLoose(absolute);
  const relative = path.relative(realRoot, realTarget);
  const inside = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  if (!inside) {
    throw new ApiError(ErrorCodes.BAD_REQUEST, `path escapes workspace: ${candidate}`);
  }
  if (isSecretPath(realTarget)) throw new ApiError(ErrorCodes.BAD_REQUEST, "the keys folder and access tokens cannot be opened here");
  return realTarget;
}
