import { test, expect } from '@playwright/test';
import { assertLocalTest, blockLive, localUsers, openAs, pick, rpc, type LocalUser } from './local';

const ARTIFACT_DIR = 'C:/Users/DELL/.gemini/antigravity/brain/c65419d1-e032-46f1-bde3-97d51e2285b7';

test('Change B Slice 2: Settings Team hierarchy screen', async ({ page, request }) => {
  test.setTimeout(120_000);
  await assertLocalTest(request);
  const liveHits = await blockLive(page);

  const users = await localUsers(request);
  const supervisor = pick(users, 'supervisor');
  const coordinator = pick(users, 'coordinator');
  const fieldStaffList = users.filter((u) => ['field_staff', 'nurse', 'phlebotomist', 'physiotherapist'].includes(u.role));
  const field1 = fieldStaffList[0];
  const field2 = fieldStaffList[1];

  // Set up an initial hierarchy:
  // supervisor -> coordinator -> field1
  // field2 is unassigned
  await rpc(request, supervisor, 'assign_reporting', {
    p_staff: coordinator.id,
    p_manager: supervisor.id,
    p_reason: 'E2E seed coordinator under supervisor',
  });
  if (field1) {
    await rpc(request, supervisor, 'assign_reporting', {
      p_staff: field1.id,
      p_manager: coordinator.id,
      p_reason: 'E2E seed field staff under coordinator',
    });
  }

  // 1. Open Settings > Team as Supervisor
  await page.setViewportSize({ width: 1280, height: 900 });
  await openAs(page, supervisor, '/settings?tab=team');

  // Verify Team tab is active and hierarchy panel is visible
  const teamHeading = page.getByRole('heading', { name: 'Staff hierarchy & reporting' });
  await expect(teamHeading).toBeVisible({ timeout: 15_000 });

  // Verify Supervisor node, Coordinator node, and Field Staff node
  await expect(page.locator('.team-node-header', { hasText: supervisor.full_name })).toBeVisible();
  await expect(page.locator('.team-coord-header', { hasText: coordinator.full_name })).toBeVisible();
  if (field1) {
    await expect(page.locator('.team-member-row', { hasText: field1.full_name })).toBeVisible();
  }

  // Verify Assign staff button is visible for supervisor
  const assignStaffBtn = page.getByRole('button', { name: 'Assign staff', exact: true });
  await expect(assignStaffBtn).toBeVisible();

  // Capture Screenshot 1: Supervisor tree view
  await page.screenshot({ path: `${ARTIFACT_DIR}/screenshot_b2_supervisor_team_tree.png`, fullPage: true });

  // 2. Open Assign Modal
  await assignStaffBtn.click();
  const assignModalHeading = page.getByRole('heading', { name: 'Assign staff reporting' });
  await expect(assignModalHeading).toBeVisible();

  // Capture Screenshot 2: Assign modal
  await page.screenshot({ path: `${ARTIFACT_DIR}/screenshot_b2_assign_modal.png` });

  // Close modal
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(assignModalHeading).not.toBeVisible();

  // 3. Open Settings > Team as Coordinator
  await openAs(page, coordinator, '/settings?tab=team');

  // Verify Coordinator view shows "My team"
  const myTeamHeading = page.getByRole('heading', { name: 'My team' });
  await expect(myTeamHeading).toBeVisible({ timeout: 15_000 });

  // Coordinator should NOT see "Assign staff" button or "Unassigned staff" pool
  await expect(page.getByRole('button', { name: 'Assign staff' })).not.toBeVisible();
  await expect(page.getByText('Unassigned staff pool')).not.toBeVisible();

  // If field1 is assigned to coordinator, field1 should appear in the team table
  if (field1) {
    await expect(page.locator('table.t', { hasText: field1.full_name })).toBeVisible();
  }

  // Capture Screenshot 3: Coordinator view
  await page.screenshot({ path: `${ARTIFACT_DIR}/screenshot_b2_coordinator_team_view.png`, fullPage: true });

  expect(liveHits).toHaveLength(0);
});
