import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockInsert = vi.fn();
const mockUpdateEq = vi.fn();
const mockMaybeSingle = vi.fn();

vi.mock('../channels/zalo-personal/supabase.js', () => ({
  supabase: {
    from: vi.fn((table: string) => {
      if (table === 'cron_registry_events') {
        return { insert: (...args: any[]) => mockInsert(...args) };
      }
      if (table === 'cron_registry') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: (...args: any[]) => mockMaybeSingle(...args),
            }),
          }),
          update: () => ({
            eq: (...args: any[]) => mockUpdateEq(...args),
          }),
        };
      }
      return {};
    }),
  },
}));

import {
  CRON_REGISTRY_EVENT_TYPES,
  logEvent,
  recordCronRun,
} from '../services/cron-registry.js';

describe('cron-registry-events (GEM-3323)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMaybeSingle.mockResolvedValue({ data: { run_count: 10, fail_count: 0 }, error: null });
    mockUpdateEq.mockResolvedValue({ error: null });
    mockInsert.mockResolvedValue({ error: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('recordCronRun records execute_complete for success and execute_failed for failed', async () => {
    await recordCronRun('node-follow-up-cron', { status: 'success', durationMs: 120, output: 'ok' });
    expect(mockInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        cron_id: 'node-follow-up-cron',
        event_type: 'execute_complete',
        actor: 'node_timer',
      }),
    );

    await recordCronRun('node-follow-up-cron', { status: 'failed', durationMs: 80, output: 'boom' });
    expect(mockInsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cron_id: 'node-follow-up-cron',
        event_type: 'execute_failed',
        actor: 'node_timer',
      }),
    );
  });

  it('logEvent reads { error } from supabase.insert and warns without swallowing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockInsert.mockResolvedValueOnce({
      error: { code: '23514', message: 'violates check constraint "cron_registry_events_event_type_check"' },
    });

    const ok = await logEvent('node-follow-up-cron', 'execute_complete', 'node_timer', {});
    expect(ok).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[cron-registry] logEvent insert failed'),
      '23514',
      expect.stringContaining('cron_registry_events_event_type_check'),
    );
  });

  it('recordCronRun warns when cron_registry update returns { error }', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockUpdateEq.mockResolvedValueOnce({ error: { code: '42501', message: 'permission denied' } });

    await recordCronRun('node-follow-up-cron', { status: 'success', durationMs: 50, output: 'ok' });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[cron-registry] recordCronRun update failed'),
      '42501',
      'permission denied',
    );
  });

  it('static source check: every logEvent literal in cron-registry.ts belongs to CRON_REGISTRY_EVENT_TYPES', () => {
    const src = fs.readFileSync(
      path.resolve(import.meta.dirname, '../services/cron-registry.ts'),
      'utf8',
    );
    const allowed = new Set<string>(CRON_REGISTRY_EVENT_TYPES);
    const matches = [...src.matchAll(/logEvent\([^,]+,\s*'([^']+)'/g)];
    expect(matches.length).toBeGreaterThan(0);
    for (const m of matches) {
      expect(allowed.has(m[1])).toBe(true);
    }
    expect(src).not.toContain("'run_complete'");
    expect(src).not.toContain("'run_failed'");
  });
});
