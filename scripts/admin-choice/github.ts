/** Files on GitHub: their addresses, and reading them as they were at one commit. */

export interface GitHubFile {
  owner: string
  repo: string
  /** A commit (or, unpinned, a branch). */
  ref: string
  path: string
  /** `#L417` */
  line?: number
}

const COMMIT = /^[0-9a-f]{40}$/

export const isPinned = (file: GitHubFile) => COMMIT.test(file.ref)

/** "https://github.com/<owner>/<repo>/blob/<ref>/<path>#L<line>". Null: not such an address. */
export function parseBlobUrl(url: string): GitHubFile | null {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/blob\/([^/?#]+)\/([^?#]+)(?:#L(\d+))?$/.exec(url)
  if (!match) return null
  const [, owner, repo, ref, path, line] = match
  return {
    owner: owner!,
    repo: repo!,
    ref: ref!,
    path: path!.split('/').map(decodeURIComponent).join('/'),
    ...(line && { line: Number(line) }),
  }
}

/** "https://github.com/<owner>/<repo>" */
export function parseRepoUrl(url: string): Pick<GitHubFile, 'owner' | 'repo'> | null {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)\/?$/.exec(url)
  return match && { owner: match[1]!, repo: match[2]! }
}

const encoded = (path: string) => path.split('/').map(encodeURIComponent).join('/')

export const blobUrl = ({ owner, repo, ref, path, line }: GitHubFile) =>
  `https://github.com/${owner}/${repo}/blob/${ref}/${encoded(path)}${line ? `#L${line}` : ''}`

export const rawUrl = ({ owner, repo, ref, path }: GitHubFile) =>
  `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${encoded(path)}`

/** A file's bytes. Null: there is no such file. */
export type ReadFile = (file: GitHubFile) => Promise<Uint8Array | null>

const ATTEMPTS = 4
const TIMEOUT_MS = 60_000
/** Generic on purpose: requests say nothing about the site or whoever runs this. */
const HEADERS = { 'user-agent': 'Mozilla/5.0 (compatible; content-import/1.0)' }

/** Reads from raw.githubusercontent.com (no account needed), each file once. */
export function githubReader(fetchFn: typeof fetch = fetch): ReadFile {
  const read = new Map<string, Promise<Uint8Array | null>>()
  const load = async (url: string): Promise<Uint8Array | null> => {
    let problem = ''
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        const response = await fetchFn(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) })
        if (response.status === 404) return null
        if (response.ok) return new Uint8Array(await response.arrayBuffer())
        problem = `HTTP ${response.status}`
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error)
      }
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt))
    }
    throw new Error(`Could not read ${url}: ${problem}`)
  }
  return (file) => {
    const url = rawUrl(file)
    const known = read.get(url)
    if (known) return known
    const reading = load(url)
    read.set(url, reading)
    // A failure isn't remembered: the next item that needs the file tries again.
    reading.catch(() => read.delete(url))
    return reading
  }
}
