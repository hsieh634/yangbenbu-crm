import { describe, expect, it } from 'vitest';
import { normalizeDoctorName, parseImportTime, parseRecordImport } from '../src/record-imports';

describe('parseImportTime', () => {
  it.each([
    ['09:30', '09:30'],
    ['9:30', '09:30'],
    ['0930', '09:30'],
    ['930', '09:30'],
    ['14:00:00', '14:00'],
    ['上午10:30', '10:30'],
    ['下午2:00', '14:00'],
    ['下午12:30', '12:30'],
    ['上午12:15', '00:15'],
    ['2:30PM', '14:30'],
    ['14點30分', '14:30'],
    ['9點', '09:00'],
    ['14：30', '14:30'],
  ])('%s → %s', (raw, expected) => expect(parseImportTime(raw)).toBe(expected));

  it.each(['', '25:00', '12:60', 'abc', '1:2'])('拒絕 %s', (raw) =>
    expect(parseImportTime(raw)).toBeNull(),
  );
});

it('normalizeDoctorName 去掉稱謂與空白', () => {
  expect(normalizeDoctorName('陳柏翰 醫師')).toBe('陳柏翰');
  expect(normalizeDoctorName('許心怡院長')).toBe('許心怡');
  expect(normalizeDoctorName('林大明中醫師')).toBe('林大明');
});

describe('parseRecordImport', () => {
  it('只有身分證字號、沒有病歷號也可以', () => {
    const r = parseRecordImport('medications', '身分證字號,領藥日期,天數\na123456789,115/1/5,7');
    expect(r.missingColumns).toEqual([]);
    expect(r.rows[0]).toMatchObject({
      nationalId: 'A123456789',
      chartNo: null,
      data: { dispensedOn: '2026-01-05', days: 7, name: '中藥（HIS 匯入）' },
    });
  });

  it('兩個都沒有時列為缺少欄位', () => {
    const r = parseRecordImport('appointments', '姓名,日期,時間,醫師\n王,115/1/5,9:00,陳');
    expect(r.missingColumns).toEqual(['chartNo']);
  });

  it('日期欄位帶時間時不需要時間欄位', () => {
    const r = parseRecordImport(
      'appointments',
      '病歷號,預約日期,時間,醫師\nP1,2026/01/05 09:30,,陳柏翰',
    );
    expect(r.rows[0]!.data).toMatchObject({ date: '2026-01-05', time: '09:30' });
  });

  it('超過上限時不解析任何列', () => {
    const body = Array.from({ length: 3 }, () => 'P1,115/1/5,7').join('\n');
    expect(parseRecordImport('medications', `病歷號,日期,天數\n${body}`, 2).rows).toEqual([]);
  });
});
