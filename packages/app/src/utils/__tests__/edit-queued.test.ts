import { runQueuedEdit, EDIT_QUEUED_BUSY_NOTICE, EDIT_QUEUED_UNAVAILABLE_NOTICE, rememberTextOnlySend, type EditQueuedEffects } from '../edit-queued';

// Handler-level coverage for the #6628 "Edit a queued follow-up" decision logic
// (the review blocker: the naive handler clobbered a non-empty draft and could
// strand a queued entry). Each effect is a spy so we assert exactly which
// side-effects fire on each branch. Mirrors the dashboard's edit-queued.test.ts.
function makeEffects(overrides: Partial<EditQueuedEffects> = {}) {
  const fx = {
    getDraft: jest.fn(() => ''),
    composerHasAttachments: jest.fn(() => false),
    canEditQueued: jest.fn(() => true),
    cancelQueued: jest.fn(() => true),
    reopenComposer: jest.fn(),
    notify: jest.fn(),
    focusComposer: jest.fn(),
    ...overrides,
  };
  return fx;
}

describe('runQueuedEdit (#6628)', () => {
  it('empty draft (happy path): cancels the queued entry and reopens its text', () => {
    const fx = makeEffects({ getDraft: jest.fn(() => '') });
    runQueuedEdit('cmid-1', 'draft body', fx);

    expect(fx.cancelQueued).toHaveBeenCalledWith('cmid-1');
    expect(fx.reopenComposer).toHaveBeenCalledWith('draft body');
    expect(fx.focusComposer).toHaveBeenCalledTimes(1);
    expect(fx.notify).not.toHaveBeenCalled();
  });

  it('treats a whitespace-only draft as empty (still reopens)', () => {
    const fx = makeEffects({ getDraft: jest.fn(() => '   \n  ') });
    runQueuedEdit('cmid-1', 'draft body', fx);

    expect(fx.cancelQueued).toHaveBeenCalledTimes(1);
    expect(fx.reopenComposer).toHaveBeenCalledWith('draft body');
    expect(fx.notify).not.toHaveBeenCalled();
  });

  it('non-empty-draft guard: notifies and preserves BOTH the draft and the queued entry', () => {
    const fx = makeEffects({ getDraft: jest.fn(() => 'a second follow-up mid-type') });
    runQueuedEdit('cmid-1', 'draft body', fx);

    // Notice surfaced...
    expect(fx.notify).toHaveBeenCalledWith(EDIT_QUEUED_BUSY_NOTICE);
    // ...and nothing destructive happened: the queued entry is NOT cancelled
    // (not stranded) and the composer draft is NOT overwritten (not clobbered).
    expect(fx.cancelQueued).not.toHaveBeenCalled();
    expect(fx.reopenComposer).not.toHaveBeenCalled();
    expect(fx.focusComposer).not.toHaveBeenCalled();
  });

  it('fail-closed bail: cancelQueued() === false leaves the composer untouched and no notice', () => {
    const fx = makeEffects({
      getDraft: jest.fn(() => ''),
      cancelQueued: jest.fn(() => false),
    });
    runQueuedEdit('cmid-1', 'draft body', fx);

    expect(fx.cancelQueued).toHaveBeenCalledWith('cmid-1');
    // Closed socket: entry is NOT dropped by sendCancelQueued (retryable), and
    // the handler must not touch the composer.
    expect(fx.reopenComposer).not.toHaveBeenCalled();
    expect(fx.focusComposer).not.toHaveBeenCalled();
    expect(fx.notify).not.toHaveBeenCalled();
  });
});

describe('runQueuedEdit data-loss guard (Refs #6907)', () => {
  it('attachment-only composer: no cancel, no composer change, busy notice', () => {
    const fx = makeEffects({ getDraft: jest.fn(() => ''), composerHasAttachments: jest.fn(() => true) });
    runQueuedEdit('cmid-1', 'A text', fx);

    expect(fx.cancelQueued).not.toHaveBeenCalled();
    expect(fx.reopenComposer).not.toHaveBeenCalled();
    expect(fx.focusComposer).not.toHaveBeenCalled();
    expect(fx.notify).toHaveBeenCalledWith(EDIT_QUEUED_BUSY_NOTICE);
  });

  it('queued entry with files (not known text-only): no cancel, notice, composer untouched', () => {
    const fx = makeEffects({ canEditQueued: jest.fn(() => false) });
    runQueuedEdit('cmid-1', 'A text', fx);

    expect(fx.canEditQueued).toHaveBeenCalledWith('cmid-1');
    expect(fx.cancelQueued).not.toHaveBeenCalled();
    expect(fx.reopenComposer).not.toHaveBeenCalled();
    expect(fx.notify).toHaveBeenCalledWith(EDIT_QUEUED_UNAVAILABLE_NOTICE);
  });

  it('text-only entry with an empty composer still edits (control)', () => {
    const fx = makeEffects();
    runQueuedEdit('cmid-1', 'A text', fx);

    expect(fx.cancelQueued).toHaveBeenCalledWith('cmid-1');
    expect(fx.reopenComposer).toHaveBeenCalledWith('A text');
    expect(fx.notify).not.toHaveBeenCalled();
  });
});

describe('rememberTextOnlySend (Refs #6907)', () => {
  it('an id never recorded is unknown, so not editable', () => {
    const ids = new Set<string>();
    rememberTextOnlySend(ids, 'a');
    expect(ids.has('a')).toBe(true);
    expect(ids.has('replayed-peer-item')).toBe(false);
  });

  it('stays bounded, dropping the oldest', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 300; i++) rememberTextOnlySend(ids, `m${i}`);
    expect(ids.size).toBe(256);
    expect(ids.has('m0')).toBe(false);
    expect(ids.has('m299')).toBe(true);
  });
});
