import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const PAGES_ROOT = path.resolve(__dirname, '..');

function readPage(rel: string) {
  return fs.readFileSync(path.join(PAGES_ROOT, rel), 'utf8');
}

describe('S3 Paperclip UI UX Audit 2026-12-04', () => {
  it('AgentListPage surfaces toggleMut errors, scopes per-card isToggling, keeps fallback sorting and Escape/dialog a11y', () => {
    const src = readPage('agents/AgentListPage.tsx');
    expect(src).toContain('toggleError');
    expect(src).toContain('toggleMut.variables?.slug === agent.slug');
    expect(src).toContain('orderedSlugSet');
    expect(src).toContain('aria-label={`Xóa agent ${agent.slug}`}');
    expect(src).toContain('role="dialog"');
    expect(src).toContain('aria-modal="true"');
    expect(src).toContain('e.key === "Escape"');
  });

  it('CustomerDetailPage guards timeAgo & invalid dates, surfaces mutation errors, uses keyboard rename button, AA badges and responsive tabs/tables', () => {
    const src = readPage('crm/CustomerDetailPage.tsx');
    expect(src).toContain('Number.isNaN(parsed)');
    expect(src).toContain('if (ms < 0) return');
    expect(src).toContain('actionError');
    expect(src).toContain('Number.isNaN(parsed.getTime())');
    expect(src).toContain('aria-label={`Sửa tên khách hàng');
    expect(src).toContain('role="tablist"');
    expect(src).toContain('overflow-x-auto');
    expect(src).toContain('scope="col"');
    expect(src).not.toContain('text-blue-600');
    expect(src).not.toContain('text-yellow-700');
    expect(src).not.toContain('text-violet-600');
    expect(src).toContain('Math.min(100, Math.max(0, Number(co.progress) || 0))');
  });
});
