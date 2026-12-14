import { URL } from 'node:url';

import { TOOL_CATALOG } from '../../src/tools/catalog.ts';
import {
  expect,
  expectedTheme,
  expectVisibleFocus,
  focusWithKeyboard,
  openPage,
  test,
} from './support/website-test.mjs';

test('tool catalog deep links and filters without losing its target @mobile', async ({
  page,
}, testInfo) => {
  const theme = expectedTheme(testInfo);
  await openPage(page, '/reference/tools/?via=docs#alias_create_random', theme);

  const target = page.locator('#alias_create_random');
  await expect(target).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search tools' }).fill('alias_create_random');
  await expect(page.getByRole('status')).toHaveText(/1 of \d+ tools shown/);
  await expect(page.locator('[data-tool-card]:visible')).toHaveCount(1);
  await expect(target).toBeVisible();
  await expect(page).toHaveURL(/\?via=docs&q=alias_create_random#alias_create_random$/);
  await page.reload();
  await expect(target).toBeInViewport();
  await expect(page.getByRole('searchbox')).toHaveValue('alias_create_random');
});

test('search matches purposes and input names and announces no matches @mobile', async ({
  page,
}) => {
  await openPage(page, '/reference/tools/?via=docs', 'light');
  const search = page.getByRole('searchbox', { name: 'Search tools' });
  const shown = page.locator('[data-tool-card]:visible');
  const status = page.getByRole('status');
  await expect(status).toHaveText(`${TOOL_CATALOG.length} of ${TOOL_CATALOG.length} tools shown`);
  await search.fill('Lifetime account counters');
  await expect(shown).toHaveAttribute('id', 'account_get_stats');
  await search.fill('transfer_aliases_to');
  await expect(shown).toHaveAttribute('id', 'mailbox_delete');
  await expect(page.locator('[data-group-count]:visible')).toHaveText('1 tool');
  await search.press('Enter');
  await expect(search).toBeFocused();
  await search.fill('no such tool & extra');
  await expect(shown).toHaveCount(0);
  await expect(page.locator('[data-tool-group]:visible')).toHaveCount(0);
  await expect(status).toHaveText(`0 of ${TOOL_CATALOG.length} tools shown`);
  await expect(page.getByText(/No tools match/)).toBeVisible();
  expect(new URL(page.url()).searchParams.get('q')).toBe('no such tool & extra');
  await page.getByRole('button', { name: 'Reset' }).click();
  await expect(page).toHaveURL(/\/reference\/tools\/\?via=docs$/);
  await expect(search).toHaveValue('');
  await expect(shown).toHaveCount(TOOL_CATALOG.length);
  await expect(page.getByText(/No tools match/)).toBeHidden();
});

test('behavior filters follow the registered hints including destructive writes', async ({
  page,
}) => {
  await openPage(page, '/reference/tools/', 'light');
  const behavior = page.getByRole('combobox', { name: 'Behavior' });
  for (const [value, expected] of [
    ['read', TOOL_CATALOG.filter((tool) => tool.annotations.readOnlyHint)],
    ['write', TOOL_CATALOG.filter((tool) => !tool.annotations.readOnlyHint)],
    ['destructive', TOOL_CATALOG.filter((tool) => tool.annotations.destructiveHint)],
  ]) {
    await behavior.selectOption(value);
    const names = await page
      .locator('[data-tool-card]:visible')
      .evaluateAll((cards) => cards.map((card) => card.id));
    expect(names).toEqual(expected.map((tool) => tool.name));
    expect(new URL(page.url()).searchParams.get('behavior')).toBe(value);
  }
});

test('combined filters survive refresh and meaningful back and forward navigation @mobile', async ({
  page,
}) => {
  await openPage(page, '/reference/tools/?via=docs', 'light');
  const search = page.getByRole('searchbox', { name: 'Search tools' });
  const category = page.getByRole('combobox', { name: 'Category' });
  const behavior = page.getByRole('combobox', { name: 'Behavior' });
  const shown = page.locator('[data-tool-card]:visible');

  await search.pressSequentially(' mailbox_ids');
  await expect(shown).toHaveCount(4);
  await page.goBack();
  await expect(search).toHaveValue('');
  await expect(shown).toHaveCount(TOOL_CATALOG.length);
  await page.goForward();
  await expect(search).toHaveValue('mailbox_ids');
  await category.selectOption('aliases');
  await expect(shown).toHaveCount(2);
  await behavior.selectOption('destructive');
  await expect(shown).toHaveAttribute('id', 'alias_update');
  expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({
    via: 'docs',
    q: 'mailbox_ids',
    category: 'aliases',
    behavior: 'destructive',
  });
  await page.reload();
  await expect(search).toHaveValue('mailbox_ids');
  await expect(category).toHaveValue('aliases');
  await expect(behavior).toHaveValue('destructive');
  await expect(shown).toHaveAttribute('id', 'alias_update');
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    'href',
    'https://simplelogin-mcp.com/reference/tools/',
  );
  await page.goBack();
  await expect(behavior).toHaveValue('all');
  await expect(shown).toHaveCount(2);
  await page.goForward();
  await expect(shown).toHaveAttribute('id', 'alias_update');
  await page.getByRole('button', { name: 'Reset' }).click();
  await expect(page).toHaveURL(/\/reference\/tools\/\?via=docs$/);
  await page.goBack();
  await expect(shown).toHaveAttribute('id', 'alias_update');
});

test('a direct tool or category link can reveal a hidden target', async ({ page }) => {
  await openPage(page, '/reference/tools/?via=docs&behavior=read#alias_delete', 'light');
  await expect(page.locator('#alias_delete')).toBeInViewport();
  await expect(page).toHaveURL(/\?via=docs#alias_delete$/);
  await page.getByRole('combobox', { name: 'Category' }).selectOption('contacts');
  await expect(page).toHaveURL(/\?via=docs&category=contacts$/);
  await page.locator('a[href="#tool-group-mailboxes"]:visible').first().click();
  await expect(page.locator('#tool-group-mailboxes')).toBeInViewport();
  await expect(page).toHaveURL(/\?via=docs#tool-group-mailboxes$/);
});

test('keyboard navigation reaches the filters and input constraints @mobile @theme', async ({
  page,
}, testInfo) => {
  await openPage(
    page,
    '/reference/tools/?category=unknown&behavior=invalid',
    expectedTheme(testInfo),
  );
  const search = page.getByRole('searchbox', { name: 'Search tools' });
  await focusWithKeyboard(page, search);
  await expectVisibleFocus(search);
  await search.fill('custom_domain_update');
  await page.locator('[data-catalog-controls]').screenshot({
    path: testInfo.outputPath('catalog-filters.png'),
  });
  await page.keyboard.press('Tab');
  await expect(page.getByRole('combobox', { name: 'Category' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('combobox', { name: 'Behavior' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Reset' })).toBeFocused();
  const inputs = page.locator('#custom_domain_update summary');
  await focusWithKeyboard(page, inputs);
  await expectVisibleFocus(inputs);
  await page.keyboard.press('Enter');
  await expect(page.getByText('array of integers · 1–20 items', { exact: true })).toBeVisible();
  await expect(page.getByText('string or null', { exact: true })).toBeVisible();
  const fields = page.locator('#custom_domain_update .tool-inputs');
  await fields.evaluate((element) => element.scrollIntoView({ block: 'end', behavior: 'instant' }));
  await fields.screenshot({ path: testInfo.outputPath('catalog-inputs.png') });
});

test('tool anchors and inputs are usable without JavaScript', async ({ browser }) => {
  const page = await browser.newPage({ javaScriptEnabled: false });
  try {
    await page.goto('/reference/tools/#alias_delete');
    await expect(page.locator('[data-catalog-controls]')).toBeHidden();
    await expect(page.locator('[data-tool-card]:visible')).toHaveCount(TOOL_CATALOG.length);
    await page.locator('#alias_delete summary').click();
    await expect(page.locator('#alias_delete [data-input-name="confirm"]')).toContainText(
      'must be true',
    );
  } finally {
    await page.close();
  }
});

test('code blocks copy their complete source and announce success', async ({ context, page }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openPage(page, '/getting-started/', 'light');

  const copyButton = page.locator('main .expressive-code .copy button[data-code]').first();
  const encodedSource = await copyButton.getAttribute('data-code');
  expect(encodedSource, 'Copy control must expose its source code').toBeTruthy();

  const liveRegion = copyButton.locator('xpath=..').locator('[aria-live]');
  await copyButton.click();
  await expect(liveRegion.getByText('Copied!', { exact: true })).toBeVisible();

  const copiedSource = await page.evaluate(() => globalThis.navigator.clipboard.readText());
  const normalize = (value) => value.replaceAll('\r\n', '\n').trimEnd();
  expect(normalize(copiedSource)).toBe(normalize((encodedSource ?? '').replaceAll('\u007f', '\n')));
  await expect(copyButton).not.toHaveAttribute('data-copy-error', 'true');
});

test('clipboard failures are announced once and then cleared', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {
          throw new globalThis.DOMException('Clipboard write rejected', 'NotAllowedError');
        },
      },
    });
    Object.defineProperty(globalThis.Document.prototype, 'execCommand', {
      configurable: true,
      value: () => false,
    });
  });
  await openPage(page, '/getting-started/', 'light');

  const copyButton = page.locator('main .expressive-code .copy button[data-code]').first();
  const liveRegion = copyButton.locator('xpath=..').locator('[aria-live]');
  await copyButton.click();

  const failure = liveRegion.locator('.feedback.copy-error');
  await expect(failure).toHaveCount(1);
  await expect(failure).toHaveText('Copy failed. Select the code and copy it manually.');
  await expect(failure).toBeVisible();
  await expect(copyButton).toHaveAttribute('data-copy-error', 'true');

  await expect(failure).toHaveCount(0, { timeout: 6_000 });
  await expect(copyButton).not.toHaveAttribute('data-copy-error', 'true');
});
