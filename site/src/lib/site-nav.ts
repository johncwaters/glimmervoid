import { REPOSITORY_URL } from './product-facts.ts';

export function siteNavLinks(homePagePath: string): { label: string; href: string }[] {
  return [
    { label: 'Machines', href: `${homePagePath}#machines` },
    { label: 'Display', href: `${homePagePath}#display` },
    { label: 'Features', href: `${homePagePath}features/` },
    { label: 'Changelog', href: `${REPOSITORY_URL}/blob/main/CHANGELOG.md` },
    { label: 'GitHub', href: REPOSITORY_URL },
  ];
}
