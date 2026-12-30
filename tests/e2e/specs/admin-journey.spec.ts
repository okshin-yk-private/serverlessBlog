import { test, expect } from '../fixtures';

test.skip(
  process.env.VITE_ENABLE_MSW_MOCK === 'false',
  'Private journal tests use only local fixtures'
);

test('signed out visitors cannot open the journal', async ({ page }) => {
  await page.goto('journey');
  await expect(page).toHaveURL(/\/login$/);
});

for (const width of [1280, 390]) {
  test(
    'article, private reflection, map and timeline at ' + width + 'px',
    async ({ page, adminLoginPage }) => {
      await page.setViewportSize({ width, height: 880 });
      await adminLoginPage.navigate();
      await adminLoginPage.login('admin@example.com', 'testpassword');
      await page.getByRole('link', { name: /冒険地図を開く/ }).click();
      const map = page.getByRole('region', { name: '冒険地図' });
      await expect(map).toContainText('灯り 4 / 6');
      const article = page.getByRole('combobox', { name: /振り返る記事/ });
      const record = page.getByRole('button', { name: '記録して灯りをともす' });
      await expect(record).toBeDisabled();
      await page.getByLabel('まだ迷う').check();
      const note = page.getByRole('textbox');
      await note.fill('  ');
      await expect(record).toBeDisabled();
      await note.fill('今の私の記録');
      await article.selectOption('post-2');
      await expect(note).toHaveValue('');
      await article.selectOption('post-1');
      await expect(note).toHaveValue('今の私の記録');
      await record.click();
      await expect(map).toContainText('灯り 5 / 6');
      await expect(page.getByRole('status')).toContainText('保存しました');
      await expect(article.locator('option[value="post-1"]')).toHaveCount(0);
      await map.getByRole('button', { name: /灯り5の年表/ }).click();
      const history = page.getByRole('region', { name: '思考の年表' });
      await expect(history.getByRole('listitem')).toHaveCount(2);
      await expect(history).toContainText('今の私の記録');
      await expect(history).toContainText('まだ迷う');
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth
        )
      ).toBe(true);
      await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
      await expect(page.getByTestId('dashboard')).not.toContainText(
        '今の私の記録'
      );
      await page.getByRole('link', { name: 'Journey', exact: true }).click();
      await expect(history).toContainText('今の私の記録');
      for (const count of [6, 7]) {
        await page.getByLabel('今も同じ').check();
        await note.fill('次の記録 ' + count);
        await record.click();
        await expect(history).toContainText('次の記録 ' + count);
      }
      await expect(map).toContainText('第 2 章');
      await map.getByRole('button', { name: /前の章/ }).click();
      await expect(map).toContainText('灯り 6 / 6');
    }
  );
}
