import {
  SEMINAR_MVP_ENABLED_FLAG,
  isSeminarMvpEnabled as isSeminarMvpEnabledInEnv,
} from "../../../convex/lib/seminarPolicy";

export { SEMINAR_MVP_ENABLED_FLAG };

/** Exact `"true"` only; unset/blank/false/anything else keeps Seminar MVP off. */
export function isSeminarMvpEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return isSeminarMvpEnabledInEnv(env);
}
