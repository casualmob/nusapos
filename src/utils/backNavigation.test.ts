import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialBackNavigationState,
  pushNavigationTab,
  resetNavigationStack,
  resolveTabBackAction,
} from './backNavigation';

test('BACK-01: Kasir tab stack pops back to previous tabs and deduplicates consecutive identical tabs', () => {
  let state = createInitialBackNavigationState();
  state = pushNavigationTab(state, 'kasir', 'pos'); // dedup
  assert.deepEqual(state.kasirStack, ['pos']);

  state = pushNavigationTab(state, 'kasir', 'history');
  state = pushNavigationTab(state, 'kasir', 'shift');
  state = pushNavigationTab(state, 'kasir', 'settings');
  assert.deepEqual(state.kasirStack, ['pos', 'history', 'shift', 'settings']);

  const r1 = resolveTabBackAction(state, {
    mode: 'kasir',
    isKasirAuthenticated: true,
    nowMs: 1000,
  });
  assert.equal(r1.action, 'switch_tab');
  if (r1.action === 'switch_tab') {
    assert.equal(r1.mode, 'kasir');
    assert.equal(r1.targetTab, 'shift');
  }

  const r2 = resolveTabBackAction(r1.nextState, {
    mode: 'kasir',
    isKasirAuthenticated: true,
    nowMs: 2000,
  });
  assert.equal(r2.action, 'switch_tab');
  if (r2.action === 'switch_tab') {
    assert.equal(r2.targetTab, 'history');
  }

  const r3 = resolveTabBackAction(r2.nextState, {
    mode: 'kasir',
    isKasirAuthenticated: true,
    nowMs: 3000,
  });
  assert.equal(r3.action, 'switch_tab');
  if (r3.action === 'switch_tab') {
    assert.equal(r3.targetTab, 'pos');
  }
});

test('BACK-02: Admin tab stack pops back through admin tabs then returns to Kasir when authenticated', () => {
  let state = createInitialBackNavigationState();
  state = pushNavigationTab(state, 'admin', 'products');
  state = pushNavigationTab(state, 'admin', 'reports');
  assert.deepEqual(state.adminStack, ['dashboard', 'products', 'reports']);

  const back1 = resolveTabBackAction(state, {
    mode: 'admin',
    isKasirAuthenticated: true,
    nowMs: 1000,
  });
  assert.equal(back1.action, 'switch_tab');
  if (back1.action === 'switch_tab') {
    assert.equal(back1.mode, 'admin');
    assert.equal(back1.targetTab, 'products');
  }

  const back2 = resolveTabBackAction(back1.nextState, {
    mode: 'admin',
    isKasirAuthenticated: true,
    nowMs: 2000,
  });
  assert.equal(back2.action, 'switch_tab');
  if (back2.action === 'switch_tab') {
    assert.equal(back2.targetTab, 'dashboard');
  }

  // At Admin dashboard root with authenticated cashier -> returns to Kasir instead of exiting
  const back3 = resolveTabBackAction(back2.nextState, {
    mode: 'admin',
    isKasirAuthenticated: true,
    nowMs: 3000,
  });
  assert.equal(back3.action, 'return_to_kasir');
});

test('BACK-03: Root screen requires deliberate double-back within 2 seconds to prevent accidental exit', () => {
  const initial = createInitialBackNavigationState();

  const firstAttempt = resolveTabBackAction(initial, {
    mode: 'kasir',
    isKasirAuthenticated: true,
    nowMs: 10000,
  });
  assert.equal(firstAttempt.action, 'warn_exit_again');

  // After 2.5 seconds -> window expired, still warns instead of exiting
  const slowSecondAttempt = resolveTabBackAction(firstAttempt.nextState, {
    mode: 'kasir',
    isKasirAuthenticated: true,
    nowMs: 12500,
  });
  assert.equal(slowSecondAttempt.action, 'warn_exit_again');

  // Within 1.2 seconds -> confirms intentional exit
  const quickSecondAttempt = resolveTabBackAction(slowSecondAttempt.nextState, {
    mode: 'kasir',
    isKasirAuthenticated: true,
    nowMs: 13700,
  });
  assert.equal(quickSecondAttempt.action, 'allow_exit');
});

test('BACK-04: resetNavigationStack clears history cleanly on fresh mode entry', () => {
  let state = createInitialBackNavigationState();
  state = pushNavigationTab(state, 'admin', 'stores');
  state = pushNavigationTab(state, 'admin', 'settings');
  state = resetNavigationStack(state, 'admin', 'dashboard');
  assert.deepEqual(state.adminStack, ['dashboard']);
  assert.equal(state.lastExitAttemptMs, 0);
});
