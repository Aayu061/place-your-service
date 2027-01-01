import { inflateRawSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSupabaseClient } from '../src/lib/supabase.js';
import { createXlsxExport } from '../src/services/export.service.js';

vi.mock('../src/lib/supabase.js', () => ({
  getSupabaseClient: vi.fn(),
}));

/**
 * X-05 regression test: the Excel export must stay a valid workbook with the same header, styling, frozen row,
 * filter and values when the ZIP dependencies change. The file is read back here with Node's own zlib (a tiny
 * reader of the ZIP central directory), NOT with ExcelJS/unzipper, so the check never uses the vulnerable path.
 */
function readZip(buf: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  // End of central directory record: signature 0x06054b50, searched from the end.
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip: no end of central directory');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory entry');
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(start, start + compressedSize);
    const data = method === 0 ? raw : method === 8 ? inflateRawSync(raw) : null;
    if (!data) throw new Error(`unsupported compression ${method} in ${name}`);
    files.set(name, data.toString('utf8'));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

/** A Supabase query stand-in: every filter returns itself; range() answers with the rows once. */
function mockQuery(rows: Record<string, unknown>[]) {
  const calls: Array<[string, unknown[]]> = [];
  const query: Record<string, unknown> = {};
  for (const m of ['select', 'order', 'gte', 'lt', 'lte', 'eq', 'ilike']) {
    query[m] = (...args: unknown[]) => {
      calls.push([m, args]);
      return query;
    };
  }
  query.range = async () => ({ data: rows, error: null });
  vi.mocked(getSupabaseClient).mockReturnValue({ from: () => query } as never);
  return calls;
}

const technicians = [
  {
    technician_code: 'TECH-0001',
    name: 'Ravi Kumar',
    phone: '9876543210',
    email: 'ravi@example.com',
    status: 'AVAILABLE',
    specializations: ['Split AC & gas <charging>', 'repair'],
    is_active: true,
    created_at: '2026-12-01T10:00:00+05:30',
  },
  {
    technician_code: 'TECH-0002',
    name: 'Sameer Shaikh',
    phone: '9123456780',
    email: '',
    status: 'ON_DUTY',
    specializations: ['Window AC'],
    is_active: false,
    created_at: '2026-12-02T11:30:00+05:30',
  },
];

describe('createXlsxExport (X-05 regression: valid workbook, read without ExcelJS)', () => {
  beforeEach(() => {
    vi.mocked(getSupabaseClient).mockReset();
  });

  it('writes a real .xlsx with the header, the values, a frozen bold header row and a filter', async () => {
    mockQuery(technicians);
    const buf = await createXlsxExport('technicians', {});

    expect(buf.subarray(0, 2).toString('latin1')).toBe('PK');
    const files = readZip(buf);
    for (const name of files.keys()) expect(name.includes('..') || name.startsWith('/')).toBe(false);
    expect([...files.keys()]).toEqual(
      expect.arrayContaining(['[Content_Types].xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/styles.xml']),
    );

    expect(files.get('xl/workbook.xml')).toContain('name="technicians"');

    const sheet = files.get('xl/worksheets/sheet1.xml')!;
    expect(sheet).toMatch(/<pane[^>]*ySplit="1"[^>]*state="frozen"/);
    expect(sheet).toContain('<autoFilter ref="A1:H1"');
    expect(sheet.match(/<row /g)).toHaveLength(3); // header + 2 rows

    // Text lives in the shared strings (or inline); every header and value must be there, XML-escaped.
    const text = `${files.get('xl/sharedStrings.xml') ?? ''}${sheet}`;
    for (const header of ['Technician Code', 'Technician Name', 'Phone', 'Email', 'Duty Status', 'Specialization', 'Active', 'Created At']) {
      expect(text).toContain(`>${header}<`);
    }
    for (const value of ['TECH-0001', 'Ravi Kumar', '9876543210', 'ravi@example.com', 'AVAILABLE', 'Split AC &amp; gas &lt;charging&gt;, repair', 'TECH-0002', 'ON_DUTY']) {
      expect(text).toContain(value);
    }

    // Header style: bold white font on dark blue fill.
    const styles = files.get('xl/styles.xml')!;
    expect(styles).toMatch(/<font>[\s\S]*?<b\/>[\s\S]*?<color rgb="FFFFFFFF"\/>[\s\S]*?<\/font>/);
    expect(styles).toContain('rgb="FF203B5A"');
  });

  it('still refuses an unknown export kind', async () => {
    mockQuery([]);
    await expect(createXlsxExport('nope' as never, {})).rejects.toThrow('Unsupported export type.');
  });
});
