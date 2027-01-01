export const sourceApp = { id:'manifest-web',repository:'ghcr.io/example/web',source:'Example/Web' };
export function manifestFixture(state) {
  const previous = state.provider, commit = 'd'.repeat(40);
  const github = { commit, requests:[], value:{ schemaVersion:1, id:sourceApp.id, repository:sourceApp.repository,
    containerPort:8080,image:'sha256:'+'6'.repeat(64) } };
  state.provider = async (request,context) => {
    if (request.url !== `https://raw.githubusercontent.com/Example/Web/${commit}/.sba/vps.json`) {
      return previous?.(request,context) ?? new Response(null,{status:404});
    }
    github.requests.push(request);
    return new Response(github.text ?? JSON.stringify(github.value));
  };
  return github;
}

export function releaseFixture(state) {
  const previous = state.provider, base = 'https://api.github.com/repos/aiaimimi0920/Gateway/';
  const release = (tag_name, digit) => ({ tag_name, target_commitish:digit.repeat(40), draft:false,
    prerelease:false, published_at:'2026-01-01T00:00:00Z' });
  const github = { rows:[release('V1.2.0','a'),release('V1.10.0','b'),{...release('V2.0.0','c'),prerelease:true}],
    commit:'b'.repeat(40), requests:[] };
  state.provider = async (request,context) => {
    if (!request.url.startsWith(base)) return previous?.(request,context) ?? new Response(null,{status:404});
    github.requests.push(request);
    if (request.url === base+'releases?per_page=20') return Response.json(github.rows);
    if (request.url === base+'commits/refs/tags/V1.10.0') return new Response(github.commit);
    return new Response(null,{status:404});
  };
  return github;
}
