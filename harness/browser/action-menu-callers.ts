import type { Page } from 'playwright-core';

const MODULE_URLS = {
  island: '/ui/island.ts',
  sessionMenu: '/session-card/SessionMenu.tsx',
  inspector: '/board-session/Inspector.tsx',
  accountMenu: '/settings/SettingsAccountMenu.tsx',
} as const;

const MENU_TIMEOUT_MS = 2000;

interface CallerMenu {
  name: string;
  trigger: string;
  menu: string;
}

const CALLER_MENUS: readonly CallerMenu[] = [
  { name: 'session-menu', trigger: '#action-menu-callers [data-action="session-menu"]', menu: '#action-menu-callers .session-menu' },
  { name: 'inspector-menu', trigger: '#action-menu-callers [data-action="board-session-agent-menu"]', menu: '#action-menu-callers .bs-inspector-menu' },
  { name: 'account-menu', trigger: '#action-menu-callers [data-action="agent-account-menu"]', menu: '#action-menu-callers .settings-accounts-menu-panel' },
];

async function mountCallerMenus(page: Page): Promise<void> {
  await page.evaluate(async (urls: typeof MODULE_URLS) => {
    const [islandMod, sessionMenuMod, inspectorMod, accountMenuMod] = await Promise.all([
      import(urls.island),
      import(urls.sessionMenu),
      import(urls.inspector),
      import(urls.accountMenu),
    ]);
    const stage = document.createElement('div');
    stage.id = 'action-menu-callers';
    stage.style.cssText = 'position:fixed;inset:0;z-index:1000;background:var(--bg)';
    document.body.append(stage);
    const ignore = () => undefined;

    const sessionHost = document.createElement('div');
    sessionHost.className = 'session-overflow';
    sessionHost.style.cssText = 'position:absolute;top:8px;right:8px';
    stage.append(sessionHost);
    const sessionMenu = sessionMenuMod.mountSessionMenu(sessionHost, {
      readEntries: () => [
        { label: 'Chat view', action: 'session-chat-view', checked: true },
        { label: 'Pull requests', action: 'session-pull-requests' },
        { label: 'Restart', action: 'session-restart' },
        { label: 'Remove session', action: 'session-remove', tone: 'danger', separatorBefore: true },
      ],
      run: ignore,
    });

    const inspectorHost = document.createElement('div');
    inspectorHost.className = 'bs-inspector-host';
    const inspectorStage = document.createElement('div');
    inspectorStage.className = 'board-session-view';
    inspectorStage.style.cssText = 'position:absolute;inset:0;pointer-events:none';
    inspectorStage.append(inspectorHost);
    stage.append(inspectorStage);
    const inspector = inspectorMod.mountInspectorIsland(inspectorHost, inspectorStage, { select: ignore, close: ignore, message: ignore, restart: ignore, switchAccount: ignore, pickAgent: ignore, closeBranch: async () => null, openRepo: ignore, answer: ignore });
    const view = { agentId: 'edge', name: 'edge', state: 'RUNNING', icon: 'working', kind: 'branch', stateText: 'Running', parent: null, children: [], recentPaths: [], messages: [], hasWait: false };
    const facts = { phase: 'working', beat: null, digest: null, misfit: null, failure: null, canPickAgent: false, repos: [] };
    inspector.paint({ view, facts, waitsElement: null });

    const accountHost = document.createElement('div');
    accountHost.className = 'settings-accounts-menu';
    accountHost.style.cssText = 'position:absolute;bottom:8px;left:8px';
    stage.append(accountHost);
    const disposeAccountMenu = islandMod.mountIsland(accountHost, () => accountMenuMod.SettingsAccountMenu({ menuKey: 'edge', label: 'Account actions', onRename: ignore, onSignInAgain: ignore, onRemove: ignore }));

    stage.addEventListener('action-menu-callers-cleanup', () => {
      sessionMenu.unmount();
      disposeAccountMenu();
      stage.remove();
    }, { once: true });
  }, MODULE_URLS);
}

function readMenuFit(page: Page, caller: CallerMenu): Promise<{ isInside: boolean; detail: string }> {
  return page.locator(caller.menu).evaluate((menu) => {
    const rect = menu.getBoundingClientRect();
    const isInside = rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight && rect.width > 0 && rect.height > 0;
    return { isInside, detail: JSON.stringify({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, viewport: [window.innerWidth, window.innerHeight] }) };
  });
}

export async function verifyActionMenuCallers(page: Page, shotPrefix: string): Promise<string> {
  await mountCallerMenus(page);
  try {
    const fits: string[] = [];
    for (const caller of CALLER_MENUS) {
      await page.locator(caller.trigger).click();
      await page.locator(caller.menu).waitFor({ timeout: MENU_TIMEOUT_MS });
      await page.evaluate(() => new Promise(requestAnimationFrame));
      const fit = await readMenuFit(page, caller);
      await page.screenshot({ path: `${shotPrefix}--${caller.name}.png` });
      if (!fit.isInside) throw new Error(`${caller.name} leaves the viewport: ${fit.detail}`);
      fits.push(`${caller.name} ${fit.detail}`);
      await page.keyboard.press('Escape');
      await page.locator(caller.menu).waitFor({ state: 'hidden', timeout: MENU_TIMEOUT_MS });
    }
    return `three caller menus open inside the viewport: ${fits.join('; ')}`;
  } finally {
    await page.locator('#action-menu-callers').dispatchEvent('action-menu-callers-cleanup');
  }
}
