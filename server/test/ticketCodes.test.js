import { describe, expect, it } from 'vitest';

const { isTicketCode, buildTicketFilter, TICKET_CODE_LENGTH } = await import('../src/services/hotspotService.js');
const { parseAsValuePrintOutput } = await import('../src/mikrotik/rosSsh.js');

describe('ticket codes', () => {
  it('new codes are 8 digits', () => {
    expect(TICKET_CODE_LENGTH).toBe(8);
  });

  it('accepts 6 or 8 characters, numbers or letters', () => {
    for (const ok of ['482193', '48219376', 'AB12CD34', 'abcd1234', 'wifi2024']) {
      expect(isTicketCode(ok)).toBe(true);
    }
    for (const bad of ['', '12', '482 193', 'abc-1234', 'x'.repeat(17)]) {
      expect(isTicketCode(bad)).toBe(false);
    }
  });

  it('ticket search keeps letters and ignores case', () => {
    const codeOf = (q) => buildTicketFilter({ q }).$and.find((c) => c.code).code;
    expect(codeOf('ab12 cd')).toEqual({ $regex: '^ab12cd', $options: 'i' });
    /* User names may have a dot or dash; the dot is escaped so it only matches a dot. */
    expect(codeOf('ama.k-1')).toEqual({ $regex: '^ama\\.k-1', $options: 'i' });
  });

  it('reads router rows whose name is an 8-digit or lettered code', () => {
    const rows = parseAsValuePrintOutput('48219376;profile=day\nAB12CD34;profile=day\n');
    expect(rows.map((r) => r.user)).toEqual(['48219376', 'AB12CD34']);
  });
});
