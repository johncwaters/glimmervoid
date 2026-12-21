export function monogramFor(login: string): string {
  return login.match(/[a-z0-9]/i)?.[0]?.toUpperCase() ?? '?';
}
