// Canonical documentation only. Keep redirects and the 404 out of navigation.
export const SIDEBAR = [
  {
    label: 'Get started',
    items: [
      { label: 'Install and run', slug: 'getting-started' },
      { label: 'SimpleLogin API key', slug: 'getting-started/simplelogin-api-key' },
      { label: 'Set up your MCP client', slug: 'getting-started/clients' },
      { label: 'Compatibility', slug: 'getting-started/compatibility' },
      { label: 'Docker Compose', slug: 'getting-started/docker' },
      { label: 'Streamable HTTP', slug: 'getting-started/http' },
      { label: 'stdio', slug: 'getting-started/stdio' },
    ],
  },
  {
    label: 'Guides',
    items: [
      { label: 'How it works', slug: 'guides/how-it-works' },
      { label: 'Workflows', slug: 'guides/workflows' },
      { label: 'Security & Data', slug: 'guides/security' },
      { label: 'Operations', slug: 'guides/operations' },
      { label: 'Troubleshooting', slug: 'guides/troubleshooting' },
      { label: 'FAQ', slug: 'guides/faq' },
    ],
  },
  {
    label: 'Reference',
    items: [
      { label: 'Overview', slug: 'reference' },
      { label: 'Configuration', slug: 'reference/configuration' },
      { label: 'Tool catalog', slug: 'reference/tools' },
      { label: 'API coverage', slug: 'reference/api-coverage' },
      { label: 'Contributing', slug: 'reference/contributing' },
      { label: 'Reporting issues and support', slug: 'reference/reporting-issues' },
      { label: 'Security policy', slug: 'reference/security-policy' },
    ],
  },
];

export const DOCUMENTATION_PATHS = [
  '/',
  ...SIDEBAR.flatMap(({ items }) => items.map(({ slug }) => `/${slug}/`)),
];
