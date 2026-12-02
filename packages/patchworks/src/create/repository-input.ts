import path from "node:path";

export function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
  });
}

export function inferRepositoryName(repoUrl: string): string {
  validateRepository(repoUrl);

  let candidate = repoUrl.replace(/[\\/]+$/, "");
  const scpSeparator = candidate.match(/^[^/]+@[^/:]+:(.+)$/)?.[1];
  if (scpSeparator) {
    candidate = scpSeparator;
  } else if (/^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(candidate)) {
    candidate = new URL(candidate).pathname.replace(/\/+$/, "");
  }

  const name = candidate
    .split(/[\\/]/)
    .at(-1)
    ?.replace(/\.git$/, "");
  if (!name || name === "." || name === "..") {
    throw new Error(`Unable to determine a destination from '${repoUrl}'.`);
  }
  return name;
}

export function validateRepository(repoUrl: string): void {
  if (repoUrl.length === 0 || repoUrl.trim() !== repoUrl) {
    throw new Error("Template repository must be a non-empty URL or path.");
  }
  if (/^[\s-]/.test(repoUrl) || hasControlCharacters(repoUrl)) {
    throw new Error(`Invalid template repository '${repoUrl}'.`);
  }

  if (/^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(repoUrl)) {
    let parsed: URL;
    try {
      parsed = new URL(repoUrl);
    } catch {
      throw new Error(`Invalid template repository URL '${repoUrl}'.`);
    }
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.username.length > 0 || parsed.password.length > 0)
    ) {
      throw new Error("Template repository URLs must not contain embedded credentials.");
    }
    if (parsed.password.length > 0) {
      throw new Error("Template repository URLs must not contain embedded credentials.");
    }
    if (parsed.search.length > 0 || parsed.hash.length > 0) {
      throw new Error("Template repository URLs must not contain a query string or fragment.");
    }
  }
}

export function resolveRepositoryLocation(repoUrl: string, cwd: string): string {
  const isUrl = /^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(repoUrl);
  const isScpLike = /^[^/\\:]+@?[^/\\:]*:.+/.test(repoUrl);
  const isWindowsPath = path.win32.isAbsolute(repoUrl);
  return isUrl || (isScpLike && !isWindowsPath) ? repoUrl : path.resolve(cwd, repoUrl);
}
