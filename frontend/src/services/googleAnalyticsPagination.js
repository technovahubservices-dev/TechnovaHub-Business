export const MAX_KEYWORD_PAGES = 100;

const pageItems = (page) => Array.isArray(page?.keywords) ? page.keywords : [];

export async function collectKeywordPages(fetchPage, initialPageToken, { maxPages = MAX_KEYWORD_PAGES } = {}) {
  if (!Number.isInteger(maxPages) || maxPages < 1) throw new Error('A positive keyword page limit is required.');

  const pages = [];
  const seenTokens = new Set();
  let pageToken = initialPageToken || undefined;
  let nextPageToken = null;

  for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
    const page = await fetchPage(pageToken);
    pages.push(page ?? {});
    nextPageToken = page?.nextPageToken || null;
    if (!nextPageToken) {
      return {
        ...(pages.at(-1) ?? {}),
        keywords: pages.flatMap(pageItems),
        nextPageToken: null,
        keywordCoverage: { complete: true, pagesFetched: pages.length, reasonCode: 'complete' },
      };
    }
    if (seenTokens.has(nextPageToken)) {
      return {
        ...(pages.at(-1) ?? {}),
        keywords: pages.flatMap(pageItems),
        nextPageToken,
        keywordCoverage: { complete: false, pagesFetched: pages.length, reasonCode: 'repeated_page_token' },
      };
    }
    seenTokens.add(nextPageToken);
    pageToken = nextPageToken;
  }

  return {
    ...(pages.at(-1) ?? {}),
    keywords: pages.flatMap(pageItems),
    nextPageToken,
    keywordCoverage: { complete: false, pagesFetched: pages.length, reasonCode: 'page_limit' },
  };
}
