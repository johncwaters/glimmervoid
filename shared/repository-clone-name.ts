const NAME_SEPARATORS_RE = /[/:]/;
const GIT_SUFFIX_RE = /\.git$/;

export function cloneJobNameOf(repositoryUrl: string): string {
  return repositoryUrl.replace(GIT_SUFFIX_RE, '').split(NAME_SEPARATORS_RE).filter(Boolean).slice(-2).join('/');
}
