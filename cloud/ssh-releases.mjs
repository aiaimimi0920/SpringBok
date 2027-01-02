import gateway from './gateway-ssh.json' with { type: 'json' };
import { exact } from './protocol.mjs';
import { checkVps as need } from './vps-contract.mjs';

const stable = /^V(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const valid = (tag, commit) => typeof tag === 'string' && stable.test(tag) &&
  typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit);

export function checkRelease(release) {
  exact(release, ['tag', 'commit']);
  need(valid(release.tag, release.commit));
}

// Only these fixed GitHub API reads may use the control plane credential. Never
// forward caller headers, follow a redirect or pass the token into an SSH plan.
async function github(read, token, path, limit, accept = 'application/vnd.github+json') {
  const headers = { accept, 'user-agent': 'SpringBok-Gateway-Releases' };
  if (token !== undefined) {
    need(typeof token === 'string' && /^[!-~]+$/.test(token));
    headers.authorization = `Bearer ${token}`;
  }
  const response = await read(`https://api.github.com/repos/${gateway.source}/${path}`, {
    headers,
    redirect: 'manual', signal: AbortSignal.timeout(8000),
  });
  need(response.status === 200 && response.body);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', size = 0;
  for await (const chunk of response.body) {
    size += chunk.length; need(size <= limit);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

// Gateway publishes releases against full commit IDs. Never treat an asset hash as an OCI digest.
export async function gatewayReleases(read = fetch, token) {
  const rows = JSON.parse(await github(read, token, 'releases?per_page=20', 524288));
  need(Array.isArray(rows) && rows.length <= 20);
  const releases = [];
  for (const row of rows) {
    const { tag_name: tag, target_commitish: commit, published_at: published } = row;
    if (row.draft !== false || row.prerelease !== false || typeof published !== 'string' ||
        !Number.isFinite(Date.parse(published)) || !valid(tag, commit)) continue;
    need(!releases.some(r => r.tag === tag));
    releases.push({ tag, commit });
  }
  return releases.sort((a, b) => {
    const x = stable.exec(a.tag), y = stable.exec(b.tag);
    return y[1] - x[1] || y[2] - x[2] || y[3] - x[3];
  });
}

export async function verifyRelease(release, read = fetch, token) {
  checkRelease(release);
  const { tag, commit } = release;
  need((await gatewayReleases(read, token)).some(r => r.tag === tag && r.commit === commit));
  // Resolve the full tag ref to the commit, not an annotated tag object's SHA or a same-named branch.
  need(await github(read, token, `commits/refs/tags/${tag}`, 64, 'application/vnd.github.sha') === commit);
}
