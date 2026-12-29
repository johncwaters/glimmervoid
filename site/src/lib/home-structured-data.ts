import { FAQ_ENTRIES } from './faq.ts';
import { sitePath } from './site-path.ts';
import { AUTHOR, HOME_DESCRIPTION, PRODUCT_SUMMARY, PRODUCT_VERSION, REPOSITORY_URL } from './product-facts.ts';

export const HOME_TITLE = `Glimmervoid: ${PRODUCT_SUMMARY}`;

export function previewImageUrl(site: URL | undefined): string {
  return new URL(sitePath('capture/og.png?v=linux-board'), site).href;
}

export function homeStructuredData(site: URL | undefined): Record<string, unknown> {
  const homeUrl = new URL('/', site).href;
  const image = previewImageUrl(site);
  const authorId = `${homeUrl}#author`;
  return {
    '@graph': [
      { '@type': 'WebSite', name: 'Glimmervoid', url: homeUrl, image, publisher: { '@id': authorId } },
      { ...AUTHOR, '@id': authorId },
      {
        '@type': 'SoftwareApplication',
        name: 'Glimmervoid',
        url: homeUrl,
        description: HOME_DESCRIPTION,
        image,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Windows, macOS, Linux',
        softwareVersion: PRODUCT_VERSION,
        license: 'https://opensource.org/licenses/MIT',
        sameAs: REPOSITORY_URL,
        author: { '@id': authorId },
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      },
      {
        '@type': 'FAQPage',
        mainEntity: FAQ_ENTRIES.map(({ question, answerParagraphs }) => ({ '@type': 'Question', name: question, acceptedAnswer: { '@type': 'Answer', text: answerParagraphs.join(' ') } })),
      },
    ],
  };
}
