// The `notices:` key of a repo's .deckhand.yaml (repo-config.mjs KEYS): what its running
// sessions are told mid-run (notices.mjs). `merges`: a pull request merged into its default
// branch, on by default. A behaviour switch that only turns something off: nothing to grant.
import { isMap } from "../lib/yaml.mjs";

const NOTICE_KEYS = ["merges"];

// Every key is checked, like conflicts': a mistyped one would leave the notices on unnoticed.
function parseNotices(value, { key, settings, fail }) {
  if (!isMap(value)) return fail(key, "expected merges");
  const notices = { ...settings.notices };
  for (const [name, on] of Object.entries(value)) {
    if (!NOTICE_KEYS.includes(name)) fail(`${key}.${name}`, "unknown key (expected merges)");
    else if (typeof on === "boolean") notices[name] = on;
    else if (on !== null) fail(`${key}.${name}`, "expected true or false");
  }
  settings.notices = notices;
}

export const NOTICES_KEY = {
  field: "notices",
  default: () => ({ merges: true }),
  parse: parseNotices,
  display: ({ value, row }) => row(value?.merges === false ? "off" : "merges"),
};
