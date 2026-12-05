import { describe, expect, it } from 'vitest';
import { parseEscalationMarker } from '../channels/router.js';
import { escalationReasonOverrides } from '../channels/crm/escalation-handler.js';

// chị Jennie 05/12: khách hỏi hợp tác qua DM (Instagram/Facebook) phải báo chị, nhưng KHÔNG khoá bot.
describe('escalate collab_lead', () => {
  it('giữ nguyên lý do collab_lead (không ép thành customer_hostile)', () => {
    const { escalation, cleanedText } = parseEscalationMarker(
      'Bạn điền giúp mình form nhé. [[ESCALATE: reason="collab_lead", priority="normal", summary="Hỏi hợp tác trầm hương"]]',
    );
    expect(escalation?.reason).toBe('collab_lead');
    expect(escalation?.priority).toBe('normal');
    expect(cleanedText).toBe('Bạn điền giúp mình form nhé.');
  });

  it('collab_lead không khoá bot, lý do khác giữ hành vi cũ', () => {
    expect(escalationReasonOverrides('collab_lead').noPause).toBe(true);
    expect(escalationReasonOverrides('collab_lead').statusLine).toContain('form hợp tác');
    expect(escalationReasonOverrides('customer_hostile')).toEqual({});
  });
});
