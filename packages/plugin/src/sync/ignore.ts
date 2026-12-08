// Ignore rules, a small subset of .gitignore syntax:
//
//   # comment
//   Private/                     a folder and everything in it
//   *.tmp                        any file ending in .tmp, in any folder
//   Daily/2020-*.md              "*" matches within one path segment
//   Archive/**/raw               "**" matches any number of folders
//   .obsidian/workspace*.json
//
// A pattern without a slash matches at any depth; a pattern with a slash is
// relative to the vault root. Matching a folder ignores everything inside it.

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compile(pattern: string): RegExp | null {
  let p = pattern.trim();
  if (p === "" || p.startsWith("#")) return null;
  const directoryOnly = p.endsWith("/");
  if (directoryOnly) p = p.replace(/\/+$/, "");
  const anchored = p.includes("/");
  p = p.replace(/^\/+/, "");
  if (p === "") return null;

  let body = "";
  for (let i = 0; i < p.length; i++) {
    const char = p[i]!;
    if (char === "*") {
      if (p[i + 1] === "*") {
        i += 1;
        if (p[i + 1] === "/") {
          i += 1;
          body += "(?:.*/)?";
        } else {
          body += ".*";
        }
      } else {
        body += "[^/]*";
      }
    } else if (char === "?") {
      body += "[^/]";
    } else {
      body += escapeRegExp(char);
    }
  }
  const prefix = anchored ? "^" : "^(?:.*/)?";
  const suffix = directoryOnly ? "/.*$" : "(?:/.*)?$";
  return new RegExp(prefix + body + suffix);
}

export function parseIgnorePatterns(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

/** Builds a predicate that tells whether a vault path is excluded from syncing. */
export function createIgnore(patterns: string[]): (path: string) => boolean {
  const rules = patterns.map(compile).filter((rule): rule is RegExp => rule !== null);
  return (path) => rules.some((rule) => rule.test(path));
}
