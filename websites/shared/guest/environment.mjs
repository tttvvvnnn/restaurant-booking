import { resolve } from "node:path";
export const targets = {
  "beer-bar": "bar",
  restaurant: "italia",
  chooser: "chooser",
};

export function validateConfig(target) {
  const {
    SITE_TARGET,
    CHOOSER_ENABLED,
    BAR_URL,
    ITALIA_URL,
    CHOOSER_URL,
    CONTENT_DIR,
    PORT,
  } = process.env;
  if (SITE_TARGET !== undefined && SITE_TARGET !== target)
    throw Error("SITE_TARGET does not match this site");
  if (
    CHOOSER_ENABLED !== undefined &&
    !["true", "false"].includes(CHOOSER_ENABLED)
  )
    throw Error("Invalid CHOOSER_ENABLED");
  for (const [name, value] of Object.entries({
    BAR_URL,
    ITALIA_URL,
    CHOOSER_URL,
  })) {
    if (value === undefined) continue;
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      throw Error("Invalid " + name);
  }
  if (
    PORT !== undefined &&
    (!/^\d+$/.test(PORT) || Number(PORT) < 1 || Number(PORT) > 65535)
  )
    throw Error("Invalid PORT");
  if (CONTENT_DIR === "") throw Error("Empty CONTENT_DIR");
  return {
    root: resolve(CONTENT_DIR ?? ".local-content"),
    chooser: CHOOSER_ENABLED !== "false",
    BAR_URL,
    ITALIA_URL,
    CHOOSER_URL,
  };
}
