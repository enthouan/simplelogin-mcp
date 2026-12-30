import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { TOOL_CATALOG } from '../../src/tools/catalog.js';
import { CANONICAL_WEBSITE_URL } from '../../website/src/data/publication.js';
import { REPOSITORY_URL } from '../../website/src/data/repository.js';
import { DOCUMENTATION_PATHS } from '../../website/src/data/routes.js';
import {
  apiKeyHtml,
  fallbackInstallHtml,
  fallbackHomeHtml,
  fallbackOutputRoot,
  githubHeroActionFromHtml,
  homeHtml,
  howItWorksHtml,
  installHtml,
  listFiles,
  outputRoot,
  readOutputFile,
  readRepoFile,
  repositoryNavigationLinksFromHtml,
} from './support.js';

const LEGACY_REDIRECTS = {
  'getting-started/api-key': 'getting-started/simplelogin-api-key',
  'simplelogin-api-key': 'getting-started/simplelogin-api-key',
  'concepts/how-it-works': 'guides/how-it-works',
  'getting-started/configuration': 'reference/configuration',
  'getting-started/troubleshooting': 'guides/troubleshooting',
  tools: 'reference/tools',
  'tools/api-coverage': 'reference/api-coverage',
  'tools/workflows': 'guides/workflows',
  project: 'reference',
  'project/contributing': 'reference/contributing',
  'project/security-policy': 'reference/security-policy',
  security: 'guides/security',
  faq: 'guides/faq',
} as const;

function outputPathForUrl(pathname: string): string {
  const decoded = decodeURIComponent(pathname);
  if (decoded === '/') return 'index.html';
  if (decoded.endsWith('/')) return `${decoded.slice(1)}index.html`;
  return decoded.slice(1);
}

function collectIds(html: string): Set<string> {
  return new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]!));
}

export function registerGeneratedOutputContracts(): void {
  it('builds a genuine multi-page Starlight documentation site', async () => {
    const files = await listFiles(outputRoot);

    expect(homeHtml).toContain('<meta name="generator" content="Starlight v');
    expect(homeHtml).toContain('class="hero');
    expect(homeHtml).toContain('site-search');
    expect(homeHtml).toContain('href="getting-started/">Get started');
    expect(homeHtml).not.toContain('href="#get-started">Get started');
    expect(files).toContain('pagefind/pagefind.js');
    expect(files).toEqual(
      expect.arrayContaining([
        '_headers',
        '_redirects',
        'index.html',
        '404.html',
        'client-icons.css',
        'llms.txt',
        'og-card.png',
        'request-flow.svg',
        'third-party-notices.txt',
      ]),
    );
  });

  it('matches the navigation inventory to all built pages and sitemap entries', async () => {
    const files = await listFiles(outputRoot);
    const htmlFiles = files.filter((path) => path.endsWith('.html'));
    expect(htmlFiles).toEqual(
      [
        '404.html',
        ...Object.keys(LEGACY_REDIRECTS).map((slug) => `${slug}/index.html`),
        ...DOCUMENTATION_PATHS.map(outputPathForUrl),
      ].sort(),
    );

    const urls = DOCUMENTATION_PATHS.map(
      (path) => new URL(path, CANONICAL_WEBSITE_URL).href,
    ).sort();
    const locations = (xml: string) =>
      [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]!);
    const sitemaps = files.filter((path) => /^sitemap-\d+\.xml$/.test(path));
    expect(locations(await readOutputFile('sitemap-index.xml')).sort()).toEqual(
      sitemaps.map((path) => new URL(path, CANONICAL_WEBSITE_URL).href),
    );
    const pages = await Promise.all(
      sitemaps.map(async (path) => locations(await readOutputFile(path))),
    );
    expect(pages.flat().sort()).toEqual(urls);

    for (const url of urls) {
      const html = await readOutputFile(outputPathForUrl(new URL(url).pathname));
      expect(html.match(/<link rel="canonical" [^>]+>/g), url).toEqual([
        `<link rel="canonical" href="${url}"/>`,
      ]);
      expect(html, url).toContain(`<meta property="og:url" content="${url}"/>`);
      expect(html, url).toContain('<meta name="robots" content="index, follow"/>');
    }
  });

  it('keeps client test bookkeeping out of the public guides and generated copy', async () => {
    const sources = [
      await readRepoFile('README.md'),
      await readOutputFile('llms.txt'),
      ...(await Promise.all(
        DOCUMENTATION_PATHS.map((path) => readOutputFile(outputPathForUrl(path))),
      )),
    ];
    for (const source of sources) {
      expect(source).not.toMatch(
        /not retested|client tested|configuration reviewed|protocol implemented|compatibility matrix|named-client matrix|live interoperability|retained (?:test results|evidence)|current evidence|release-candidate audit|evidence required for a tested row/i,
      );
    }
  });

  it('redirects every previous documentation route to its canonical page', async () => {
    for (const [legacyRoute, canonicalRoute] of Object.entries(LEGACY_REDIRECTS)) {
      const redirect = await readOutputFile(`${legacyRoute}/index.html`);

      expect(redirect).toContain(`content="0;url=/${canonicalRoute}/"`);
      expect(redirect).toContain('<meta name="robots" content="noindex">');
      expect(redirect).toContain(`href="${CANONICAL_WEBSITE_URL}${canonicalRoute}/"`);
    }
  });

  it('ships Cloudflare-native redirects and conservative security headers', async () => {
    const [redirects, headers] = await Promise.all([
      readOutputFile('_redirects'),
      readOutputFile('_headers'),
    ]);

    for (const [legacyRoute, canonicalRoute] of Object.entries(LEGACY_REDIRECTS)) {
      expect(redirects).toContain(`/${legacyRoute} /${canonicalRoute}/ 301`);
      expect(redirects).toContain(`/${legacyRoute}/ /${canonicalRoute}/ 301`);
    }

    expect(headers).toContain('X-Content-Type-Options: nosniff');
    expect(headers).toContain('Referrer-Policy: strict-origin-when-cross-origin');
    expect(headers).toContain('X-Frame-Options: DENY');
    expect(headers).toContain(
      'Permissions-Policy: camera=(), geolocation=(), microphone=(), payment=(), usb=()',
    );
    expect(headers).not.toContain('Content-Security-Policy:');
  });

  it('resolves internal links and fragments from the site, README and release notes', async () => {
    const files = new Set(await listFiles(outputRoot));
    const htmlFiles = [...files].filter((path) => path.endsWith('.html'));
    const legacyRedirectPaths = new Set(
      Object.keys(LEGACY_REDIRECTS).map((route) => `${route}/index.html`),
    );
    const htmlByPath = new Map(
      await Promise.all(htmlFiles.map(async (path) => [path, await readOutputFile(path)] as const)),
    );

    const referencesByPath = new Map(
      [...htmlByPath].map(
        ([path, html]) =>
          [
            path,
            [...html.matchAll(/\s(?:href|src)="([^"]+)"/g)].map((match) => match[1]!),
          ] as const,
      ),
    );
    for (const file of ['README.md', 'CHANGELOG.md']) {
      const markdown = await readRepoFile(file);
      referencesByPath.set(
        file,
        [...markdown.matchAll(/\]\((https:\/\/[^)]+)\)/g)].map((match) => match[1]!),
      );
    }
    for (const [htmlPath, references] of referencesByPath) {
      const sourceUrl = new URL(htmlPath, CANONICAL_WEBSITE_URL);
      for (const reference of references) {
        const targetUrl = new URL(reference, sourceUrl);
        if (targetUrl.origin !== sourceUrl.origin) continue;
        const targetPath = outputPathForUrl(targetUrl.pathname);

        if (!legacyRedirectPaths.has(htmlPath)) {
          expect(
            legacyRedirectPaths.has(targetPath),
            `${htmlPath}: canonical content links through legacy route ${reference}`,
          ).toBe(false);
        }

        expect(files.has(targetPath), `${htmlPath}: ${reference}`).toBe(true);

        if (targetUrl.hash && targetPath.endsWith('.html')) {
          const targetHtml = htmlByPath.get(targetPath) ?? (await readOutputFile(targetPath));
          expect(
            collectIds(targetHtml).has(decodeURIComponent(targetUrl.hash.slice(1))),
            `${htmlPath}: missing fragment ${reference}`,
          ).toBe(true);
        }
      }
    }
  });

  it('links the homepage and guides to one 180×180 PNG Home Screen icon', async () => {
    for (const html of [homeHtml, installHtml, howItWorksHtml]) {
      const head = /<head>([\s\S]*?)<\/head>/.exec(html)?.[1];
      expect(head).toContain('<link rel="shortcut icon" href="/favicon.svg"');
      expect(head?.match(/<link\b[^>]*\brel="apple-touch-icon"[^>]*>/g)).toEqual([
        '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"/>',
      ]);
    }

    const icon = await readFile(join(outputRoot, 'apple-touch-icon.png'));
    expect(icon.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(icon.readUInt32BE(16)).toBe(180);
    expect(icon.readUInt32BE(20)).toBe(180);
  });

  it('builds canonical production metadata without a publication environment variable', async () => {
    const robots = await readOutputFile('robots.txt');
    const notFoundHtml = await readOutputFile('404.html');
    const sitemapIndex = await readOutputFile('sitemap-index.xml');
    const sitemap = await readOutputFile('sitemap-0.xml');
    const websiteReadme = await readRepoFile('website/README.md');
    const socialCard = await readRepoFile('website/og-image.html');
    const files = await listFiles(outputRoot);
    const apiKeyCanonical = `${CANONICAL_WEBSITE_URL}getting-started/simplelogin-api-key/`;

    expect(homeHtml.match(/<h1\b/g)).toHaveLength(1);
    expect(homeHtml).toMatch(/<meta\s+name="description"/);
    expect(homeHtml).toContain('<meta property="og:type" content="website"/>');
    expect(homeHtml.match(/<meta property="og:type"/g)).toHaveLength(1);
    expect(installHtml).toContain('<meta property="og:type" content="article"/>');
    expect(installHtml.match(/<meta property="og:type"/g)).toHaveLength(1);
    const structuredData = /<script type="application\/ld\+json">([^<]+)<\/script>/.exec(homeHtml);
    expect(structuredData).not.toBeNull();
    expect(JSON.parse(structuredData![1]!)).toEqual({
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'simplelogin-mcp',
      url: CANONICAL_WEBSITE_URL,
      description:
        'An independent MCP server for existing SimpleLogin users to create aliases, inspect alias activity metadata, manage routing, and use reverse aliases.',
    });
    expect(installHtml).not.toContain('type="application/ld+json"');
    expect(homeHtml).toContain('<meta name="twitter:card" content="summary_large_image"/>');
    expect(homeHtml.match(/<meta name="twitter:card"/g)).toHaveLength(1);
    expect(homeHtml).toContain('<meta property="og:title"');
    expect(homeHtml).toMatch(/<meta\s+property="og:description"/);
    expect(homeHtml).toContain('<meta name="robots" content="index, follow"/>');
    expect(homeHtml).toContain(`<link rel="canonical" href="${CANONICAL_WEBSITE_URL}"/>`);
    expect(homeHtml).toContain(`<meta property="og:url" content="${CANONICAL_WEBSITE_URL}"/>`);
    expect(apiKeyHtml).toContain(`<link rel="canonical" href="${apiKeyCanonical}"/>`);
    expect(apiKeyHtml).toContain(`<meta property="og:url" content="${apiKeyCanonical}"/>`);
    expect(homeHtml).toContain(
      `<meta property="og:image" content="${CANONICAL_WEBSITE_URL}og-card.png"/>`,
    );
    expect(homeHtml).toContain(
      `<meta name="twitter:image" content="${CANONICAL_WEBSITE_URL}og-card.png"/>`,
    );
    expect(homeHtml).toContain('<meta property="og:image:width" content="1200"/>');
    expect(homeHtml).toContain('<meta property="og:image:height" content="630"/>');
    expect(homeHtml).toContain(`href="${REPOSITORY_URL}"`);
    const githubHeroAction = githubHeroActionFromHtml(homeHtml);
    const fallbackGithubHeroAction = githubHeroActionFromHtml(fallbackHomeHtml);
    expect(githubHeroAction).not.toBe('');
    expect(githubHeroAction).toContain('<svg');
    expect(githubHeroAction).toContain('rel="external"');
    expect(githubHeroAction).toContain('referrerpolicy="no-referrer"');
    expect(githubHeroAction).toMatch(/View on GitHub<\/a>$/);
    expect(githubHeroAction).not.toMatch(/\bstars?\b/);
    expect(fallbackGithubHeroAction).not.toBe('');
    expect(fallbackGithubHeroAction).toContain('<svg');
    expect(fallbackGithubHeroAction).toContain('rel="external"');
    expect(fallbackGithubHeroAction).toContain('referrerpolicy="no-referrer"');
    expect(fallbackGithubHeroAction).toMatch(/View on GitHub<\/a>$/);
    expect(fallbackGithubHeroAction).not.toMatch(/\bstars?\b/);
    const populatedNavigationLinks = repositoryNavigationLinksFromHtml(installHtml);
    const fallbackNavigationLinks = repositoryNavigationLinksFromHtml(fallbackInstallHtml);
    expect(populatedNavigationLinks).toHaveLength(2);
    expect(fallbackNavigationLinks).toHaveLength(2);
    for (const navigationLink of populatedNavigationLinks) {
      expect(navigationLink).toContain(`href="${REPOSITORY_URL}"`);
      expect(navigationLink).toContain('rel="me external"');
      expect(navigationLink).toContain('referrerpolicy="no-referrer"');
      expect(navigationLink.match(/<svg/g)).toHaveLength(2);
      expect(navigationLink).toContain(
        'aria-label="simplelogin-mcp source repository, 1.2K stars"',
      );
      expect(navigationLink).toMatch(/<span[^>]*>1\.2K<\/span>/);
    }
    for (const navigationLink of fallbackNavigationLinks) {
      expect(navigationLink).toContain(`href="${REPOSITORY_URL}"`);
      expect(navigationLink).toContain('rel="me external"');
      expect(navigationLink).toContain('referrerpolicy="no-referrer"');
      expect(navigationLink.match(/<svg/g)).toHaveLength(1);
      expect(navigationLink).toContain('aria-label="simplelogin-mcp source repository"');
      expect(navigationLink).not.toMatch(/\bstars?\b/);
    }
    expect(homeHtml).not.toMatch(/>\s*Star on GitHub\s*</);
    expect(homeHtml).not.toContain('>Node 24<');
    expect(notFoundHtml).toContain('<meta name="robots" content="noindex, nofollow"/>');
    expect(notFoundHtml).not.toContain('<meta name="robots" content="index, follow"/>');
    expect(notFoundHtml).not.toContain('rel="canonical"');
    expect(notFoundHtml).not.toContain('property="og:url"');
    expect(robots).toBe(
      `User-agent: *\nAllow: /\n\nSitemap: ${CANONICAL_WEBSITE_URL}sitemap-index.xml\n`,
    );
    expect(sitemapIndex).toContain(`${CANONICAL_WEBSITE_URL}sitemap-0.xml`);
    expect(sitemap).toContain(`<loc>${apiKeyCanonical}</loc>`);
    expect(sitemap).toContain(`<loc>${CANONICAL_WEBSITE_URL}guides/operations/</loc>`);
    expect(sitemap).not.toContain(`<loc>${CANONICAL_WEBSITE_URL}simplelogin-api-key/</loc>`);
    expect(sitemap).not.toContain(`<loc>${CANONICAL_WEBSITE_URL}getting-started/api-key/</loc>`);
    expect(sitemap).not.toContain('/404/');
    expect(files).toContain('sitemap-index.xml');
    expect(files).toContain('sitemap-0.xml');
    expect(websiteReadme).toContain('origin root, so its generated `/robots.txt`');
    expect(websiteReadme).toContain('No website publication or base-URL environment variable');
    expect(socialCard).toContain(`${TOOL_CATALOG.length} tools`);
  });

  it('keeps GitHub metadata requests and credentials out of generated visitor assets', async () => {
    for (const root of [outputRoot, fallbackOutputRoot]) {
      const textFiles = (await listFiles(root)).filter((path) =>
        /\.(?:css|html|js|json|map|svg|txt|xml)$/.test(path),
      );

      for (const path of textFiles) {
        const output = await readOutputFile(path, root);
        expect(output, `${root}:${path}`).not.toMatch(
          /api\.github\.com|stargazers_count|\/stargazers\b|shields\.io|github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9_]+/i,
        );
      }
    }
  });

  it('publishes machine-readable documentation discovery at the canonical origin', async () => {
    const llms = await readOutputFile('llms.txt');
    const llmsSource = await readRepoFile('website/src/pages/llms.txt.ts');
    const docs = llms.split('## Documentation')[1]?.split('## Source')[0] ?? '';
    const urls = [...docs.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]!);
    expect(urls.sort()).toEqual(
      DOCUMENTATION_PATHS.map((path) => new URL(path, CANONICAL_WEBSITE_URL).href).sort(),
    );
    expect(llms).toContain('# simplelogin-mcp');
    expect(llms).toContain('must never be placed in a prompt');
    expect(llms).toContain('## Source');
    expect(llms).toContain(`- [GitHub repository](${REPOSITORY_URL})`);
    expect(llms).toContain('- [SimpleLogin](https://simplelogin.io/)');
    expect(llmsSource).toContain("'Content-Type': 'text/plain; charset=utf-8'");
  });
}
