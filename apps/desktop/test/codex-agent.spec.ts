import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import type { Session } from '@cc-desk-tunnel/protocol';

// A service with Codex: a new session takes Codex before its first message, shows it from then on, offers only the
// modes Codex has, and the account and settings pages tell of Codex's account and CLI versions.
test('a session takes Codex before its first message, and the pages tell of Codex', async ({
  page,
}) => {
  const now = new Date().toISOString();
  const session: Session = {
    id: randomUUID(),
    title: '新会话',
    autoTitle: false,
    projectPath: 'D:\\工作\\codex',
    permissionMode: 'auto',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  const configured: Record<string, unknown>[] = [];
  const asked: string[] = [];
  const queries: Record<string, unknown>[] = [];
  await page.routeWebSocket('ws://127.0.0.1:18931/ws', (route) => {
    const send = (value: unknown) => route.send(JSON.stringify(value));
    route.onMessage((raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === 'device') return;
      asked.push(message.type);
      if (message.type === 'auth') {
        send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          serverDeviceId: '00000000-0000-4000-8000-000000000001',
          version: '0.0.1',
          connectionId: randomUUID(),
          adapter: 'claude-code',
          projects: [],
          sessions: [session],
          agents: ['claude', 'codex'],
        });
        return;
      }
      if (message.type === 'session.subscribe') {
        send({
          type: 'session.snapshot',
          requestId: message.requestId,
          session,
          mode: 'replace',
          firstSequence: 0,
          lastSequence: 0,
          hasEarlier: false,
          events: [],
        });
      } else if (message.type === 'session.configure') {
        configured.push(message);
        if (message.agent) {
          session.agent = message.agent;
          session.permissionMode = 'default';
        } else session.permissionMode = message.permissionMode;
        send({ type: 'session.updated', session });
      } else if (message.type === 'codex.account.read') {
        send({
          type: 'codex.account',
          requestId: message.requestId,
          signedIn: true,
          kind: 'chatgpt',
          email: 'codex@example.invalid',
          plan: 'pro',
          version: '0.179.0',
          limits: {
            primary: { usedPercent: 12, windowMinutes: 300, resetsAt: 1767225600 },
            secondary: { usedPercent: 40, windowMinutes: 10080 },
          },
        });
      } else if (message.type === 'usage.query') {
        queries.push(message);
        send({
          type: 'usage.page',
          requestId: message.requestId,
          rows: [],
          hasMore: false,
          totals: {
            requests: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            costUsd: 0,
            durationMs: 0,
            ttftMs: null,
            outputPerSecond: null,
          },
          models: [],
          byModel: [],
          byDevice: [],
          series: [],
        });
      } else if (message.type === 'codex.versions.get' || message.type === 'claude.versions.get') {
        send({
          type: message.type === 'codex.versions.get' ? 'codex.versions' : 'claude.versions',
          requestId: message.requestId,
          available: true,
          bundled: message.type === 'codex.versions.get' ? '0.179.0' : '2.1.321',
          uses: { chat: 'bundled', terminal: 'bundled' },
          state: 'idle',
        });
      }
      send({ type: 'response', requestId: message.requestId, ok: true });
    });
  });
  await page.goto('/');
  await page.getByLabel('服务地址', { exact: true }).fill('ws://127.0.0.1:18931/ws');
  await page
    .getByLabel('服务凭据', { exact: true })
    .fill('test-only-codex-agent-token-with-enough-length');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.locator('.session-select').filter({ hasText: session.title }).click();

  const agents = page.getByRole('radiogroup', { name: 'Agent', exact: true });
  await expect(agents.getByRole('radio', { name: 'Claude Code' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await agents.getByRole('radio', { name: 'Codex' }).click();
  await expect.poll(() => configured.at(-1)?.agent).toBe('codex');
  await expect(agents.getByRole('radio', { name: 'Codex' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(page.locator('.session-agent').filter({ hasText: 'Codex' })).toBeVisible();

  // Codex has three of the modes: asking about everything, letting edits through, and asking about nothing.
  await page.getByRole('button', { name: '审批模式', exact: true }).click();
  const menu = page.getByRole('menu', { name: '审批模式', exact: true });
  await expect(menu.getByRole('menuitemradio', { name: '手动审批' })).toBeVisible();
  await expect(menu.getByRole('menuitemradio', { name: '接受编辑' })).toBeVisible();
  await expect(menu.getByRole('menuitemradio', { name: '自动审批' })).toHaveCount(0);
  await expect(menu.getByRole('menuitemradio', { name: '计划模式' })).toHaveCount(0);
  await menu.getByRole('menuitemradio', { name: '接受编辑' }).click();
  await expect.poll(() => configured.at(-1)?.permissionMode).toBe('acceptEdits');
  await page.screenshot({ path: resolve('.local/screenshots/codex-agent-session.png') });

  await page.getByRole('button', { name: '设置与账号', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  const sections = page.getByRole('navigation', { name: '设置分类' });
  await sections.getByRole('button', { name: '账号与额度', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Codex 账号' })).toBeVisible();
  await expect(page.getByText('codex@example.invalid')).toBeVisible();
  await expect(page.getByText('5 小时额度')).toBeVisible();
  await expect(page.getByText('7 天额度')).toBeVisible();
  await page.screenshot({ path: resolve('.local/screenshots/codex-agent-account.png') });
  // The usage records are told apart by agent.
  await page.getByRole('button', { name: '调用日志', exact: true }).click();
  await page.getByRole('combobox', { name: 'Agent', exact: true }).selectOption('codex');
  await expect.poll(() => queries.at(-1)?.agent).toBe('codex');
  await sections.getByRole('button', { name: 'CLI 设置', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Codex CLI 版本' })).toBeVisible();
  await expect(page.getByText('PROXY_CODEX_PATH 指定的 Codex CLI')).toBeVisible();
  expect(asked).toContain('codex.versions.get');
});
