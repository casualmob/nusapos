export type AppNavMode = 'login' | 'kasir' | 'admin';

export interface BackNavigationState {
  kasirStack: string[];
  adminStack: string[];
  lastExitAttemptMs: number;
}

export type BackResolution =
  | { action: 'switch_tab'; mode: 'kasir' | 'admin'; targetTab: string; nextState: BackNavigationState }
  | { action: 'return_to_kasir'; nextState: BackNavigationState }
  | { action: 'warn_exit_again'; nextState: BackNavigationState }
  | { action: 'allow_exit'; nextState: BackNavigationState };

const MAX_STACK_DEPTH = 25;

export function createInitialBackNavigationState(): BackNavigationState {
  return {
    kasirStack: ['pos'],
    adminStack: ['dashboard'],
    lastExitAttemptMs: 0,
  };
}

export function pushNavigationTab(
  state: BackNavigationState,
  mode: 'kasir' | 'admin',
  tab: string
): BackNavigationState {
  const cleanTab = String(tab || '').trim();
  if (!cleanTab) return state;

  const key = mode === 'admin' ? 'adminStack' : 'kasirStack';
  const currentStack = state[key];
  if (currentStack[currentStack.length - 1] === cleanTab) {
    return state;
  }

  const nextStack = [...currentStack, cleanTab].slice(-MAX_STACK_DEPTH);
  return {
    ...state,
    [key]: nextStack,
    lastExitAttemptMs: 0,
  };
}

export function resetNavigationStack(
  state: BackNavigationState,
  mode: 'kasir' | 'admin',
  rootTab?: string
): BackNavigationState {
  const fallback = mode === 'admin' ? 'dashboard' : 'pos';
  const key = mode === 'admin' ? 'adminStack' : 'kasirStack';
  return {
    ...state,
    [key]: [rootTab || fallback],
    lastExitAttemptMs: 0,
  };
}

export function resolveTabBackAction(
  state: BackNavigationState,
  params: {
    mode: AppNavMode;
    isKasirAuthenticated: boolean;
    nowMs: number;
    exitWindowMs?: number;
  }
): BackResolution {
  const exitWindowMs = params.exitWindowMs ?? 2000;

  if (params.mode === 'admin') {
    if (state.adminStack.length > 1) {
      const nextAdminStack = state.adminStack.slice(0, -1);
      const targetTab = nextAdminStack[nextAdminStack.length - 1];
      return {
        action: 'switch_tab',
        mode: 'admin',
        targetTab,
        nextState: {
          ...state,
          adminStack: nextAdminStack,
          lastExitAttemptMs: 0,
        },
      };
    }

    const currentAdmin = state.adminStack[0] || 'dashboard';
    if (currentAdmin !== 'dashboard') {
      return {
        action: 'switch_tab',
        mode: 'admin',
        targetTab: 'dashboard',
        nextState: {
          ...state,
          adminStack: ['dashboard'],
          lastExitAttemptMs: 0,
        },
      };
    }

    if (params.isKasirAuthenticated) {
      return {
        action: 'return_to_kasir',
        nextState: {
          ...state,
          adminStack: ['dashboard'],
          lastExitAttemptMs: 0,
        },
      };
    }
  }

  if (params.mode === 'kasir') {
    if (state.kasirStack.length > 1) {
      const nextKasirStack = state.kasirStack.slice(0, -1);
      const targetTab = nextKasirStack[nextKasirStack.length - 1];
      return {
        action: 'switch_tab',
        mode: 'kasir',
        targetTab,
        nextState: {
          ...state,
          kasirStack: nextKasirStack,
          lastExitAttemptMs: 0,
        },
      };
    }

    const currentKasir = state.kasirStack[0] || 'pos';
    if (currentKasir !== 'pos') {
      return {
        action: 'switch_tab',
        mode: 'kasir',
        targetTab: 'pos',
        nextState: {
          ...state,
          kasirStack: ['pos'],
          lastExitAttemptMs: 0,
        },
      };
    }
  }

  // Root of current screen (Kasir 'pos', Login, or unauthenticated Admin dashboard):
  // Require deliberate double-back within exitWindowMs so accidental back never closes the app.
  const elapsed = params.nowMs - state.lastExitAttemptMs;
  if (state.lastExitAttemptMs > 0 && elapsed >= 0 && elapsed <= exitWindowMs) {
    return {
      action: 'allow_exit',
      nextState: {
        ...state,
        lastExitAttemptMs: 0,
      },
    };
  }

  return {
    action: 'warn_exit_again',
    nextState: {
      ...state,
      lastExitAttemptMs: params.nowMs,
    },
  };
}
