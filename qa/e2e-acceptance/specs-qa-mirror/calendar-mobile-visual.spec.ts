import { expect, test, type Page } from '@playwright/test';

/**
 * Visual + geometry regression for the compact (phone) month calendar at 390x844.
 * Reference design: commits edbc45b + 3e49b92 (compact month cells with centered shift pills,
 * day panel below the grid, safe areas). Read-only; QA mirror only.
 *
 *   npm --prefix qa/e2e-acceptance run test:qa-mirror -- specs-qa-mirror/calendar-mobile-visual.spec.ts --project=mobile
 *   (re-baseline on purpose with --update-snapshots)
 *
 * The clock is frozen so "today" (highlighted cell) and the month shown are deterministic. The screenshot
 * uses the pinned QA employee fixture; geometry assertions do not depend on data.
 */
const FIXED_NOW = new Date('2026-12-05T10:00:00+01:00');

test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true });
test.skip(({ viewport }) => (viewport?.width ?? 0) !== 390, 'phone layout only (390x844)');

async function openCalendar(page: Page) {
  await page.clock.setFixedTime(FIXED_NOW);
  await page.goto('/app');
  // Pin the data: the pilot employee (ID 84881) of the QA mirror, a pseudonymised copy of the real org. The clock is
  // fixed in Dec 2026, so the month shown has 1-, 2- and 3+-shift days and LIB days.
  const filter = page.getByTestId('calendar-employee-filter');
  await filter.getByRole('combobox').or(filter.getByRole('button')).first().click();
  await page.getByPlaceholder('Buscar empleado…').fill('84881');
  await page.getByRole('option', { name: /ID 84881/ }).first().click();
  await expect(filter).toContainText('84881');
  await expect(page.getByText(/^[1-9]\d* turnos$/)).toBeVisible({ timeout: 60_000 }); // shifts loaded (not the transient "0 turnos")
  const root = page.locator('.month-grid-root');
  await expect(root).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('.month-day-cell').first()).toBeVisible();
  await expect(page.getByTestId('month-day-agenda')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return root;
}

test.describe('compact month calendar 390x844', () => {
  test('layout invariants: no horizontal overflow, 7 equal columns, tappable cells, agenda inside the viewport', async ({ page }) => {
    await openCalendar(page);
    const g = await page.evaluate(() => {
      const rect = (el: Element) => el.getBoundingClientRect();
      const cells = [...document.querySelectorAll<HTMLElement>('.month-grid-cells .month-day-cell')];
      const firstRow = cells.slice(0, 7).map((c) => rect(c));
      const agenda = document.querySelector('[data-testid="month-day-agenda"]') as HTMLElement;
      const badCells = cells.filter((c) => {
        const cr = rect(c);
        return [...c.querySelectorAll('.month-pill')].some((p) => {
          const pr = rect(p);
          return pr.left < cr.left - 1 || pr.right > cr.right + 1 || pr.bottom > cr.bottom + 1;
        });
      }).length;
      return {
        docOverflowX: document.documentElement.scrollWidth - innerWidth,
        cellCount: cells.length,
        minCellHeight: Math.min(...cells.map((c) => rect(c).height)),
        minCellWidth: Math.min(...cells.map((c) => rect(c).width)),
        widthSpread: Math.max(...firstRow.map((r) => r.width)) - Math.min(...firstRow.map((r) => r.width)),
        agendaTop: rect(agenda).top,
        agendaBottom: rect(agenda).bottom,
        viewport: innerHeight,
        pillsOutsideCell: badCells,
      };
    });
    expect(g.docOverflowX, 'horizontal overflow (px)').toBeLessThanOrEqual(0);
    expect(g.cellCount % 7 === 0 || g.cellCount >= 28).toBe(true);
    expect(g.widthSpread, 'column width spread (px)').toBeLessThanOrEqual(2);
    expect(g.minCellHeight, 'day cell height (px)').toBeGreaterThanOrEqual(40);
    expect(g.minCellWidth, 'day cell width (px)').toBeGreaterThanOrEqual(40);
    expect(g.pillsOutsideCell, 'cells whose pills spill out').toBe(0);
    expect(g.agendaBottom, 'day panel bottom must stay inside the 844px viewport').toBeLessThanOrEqual(g.viewport + 1);
    expect(g.agendaTop, 'day panel sits below the grid').toBeGreaterThan(300);
  });

  test('screenshot baseline of the whole screen (grid + day panel)', async ({ page }) => {
    await openCalendar(page);
    await expect(page).toHaveScreenshot('calendar-mobile-390x844.png', {
      animations: 'disabled',
      caret: 'hide',
      maxDiffPixelRatio: 0.002,
      fullPage: false, // real viewport, never full-page
    });
  });
});
