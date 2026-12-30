// Looks whether a release is really live and healthy. Run by .github/workflows/release-check.yml after a push to main.
// It only looks and reports; undoing a release stays a decision of the owner. The same file is in both repositories.
import { pathToFileURL } from 'node:url';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Status and JSON of an address; status 0 when there is no answer. */
async function getJson(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000), cache: 'no-store' });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch {
    return { status: 0, body: null };
  }
}

/**
 * 'OK'            the new commit is live and every address answered 200 three times in a row
 * 'NOT_DEPLOYED'  an older commit still answers after waitMs
 * 'UNREACHABLE'   no usable answer (a sleeping server gives 429 or 502), so nothing is known about the release
 * 'BROKEN'        the new commit is live, but an address failed three times in a row
 *
 * @param {{ url: string, alsoCheck?: string[], commit: string, waitMs: number,
 *   get?: (url: string) => Promise<{ status: number, body: any }>, sleep?: (ms: number) => Promise<void>,
 *   now?: () => number, log?: (line: string) => void }} options
 */
export async function releaseCheck({ url, alsoCheck = [], commit, waitMs, get = getJson, sleep = wait, now = Date.now, log = () => {} }) {
  const deadline = now() + waitMs;
  const wanted = commit.slice(0, 7);
  for (;;) {
    const { status, body } = await get(url);
    const live = body?.data?.commit ?? body?.commit ?? null;
    log(`${url} answered ${status || 'nothing'}, version ${live ?? 'unknown'}`);
    if (status === 200 && live === wanted) break;
    if (now() >= deadline) return status === 200 ? 'NOT_DEPLOYED' : 'UNREACHABLE';
    await sleep(20_000);
  }

  let good = 0;
  let bad = 0;
  while (good < 3 && bad < 3) {
    if (good + bad > 0) await sleep(10_000);
    const answers = await Promise.all([url, ...alsoCheck].map(async (u) => ({ u, status: (await get(u)).status })));
    const failed = answers.filter((a) => a.status !== 200);
    failed.forEach((a) => log(`${a.u} answered ${a.status || 'nothing'}`));
    if (failed.length === 0) [good, bad] = [good + 1, 0];
    else [good, bad] = [0, bad + 1];
  }
  return good === 3 ? 'OK' : 'BROKEN';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { RELEASE_COMMIT, RELEASE_URL, RELEASE_ALSO_CHECK = '', RELEASE_WAIT_MS = '900000', RELEASE_UNDO = '' } = process.env;
  const result = await releaseCheck({
    url: RELEASE_URL,
    alsoCheck: RELEASE_ALSO_CHECK.split(' ').filter(Boolean),
    commit: RELEASE_COMMIT,
    waitMs: Number(RELEASE_WAIT_MS),
    log: console.log,
  });
  console.log(`Release ${RELEASE_COMMIT.slice(0, 7)}: ${result}`);
  if (result !== 'OK') {
    console.log(`::error title=Release ${result}::${RELEASE_UNDO}`);
    process.exitCode = 1;
  }
}
