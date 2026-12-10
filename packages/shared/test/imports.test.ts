import { describe, expect, it } from 'vitest';
import {
  mapImportHeaders,
  parseCsv,
  parseImportDate,
  parseImportGender,
  parsePatientImport,
} from '../src/imports';

describe('parseCsv', () => {
  it('處理 BOM、引號、引號內的逗號與換行、CRLF', () => {
    const text = '﻿姓名,地址\r\n"王小明","台北市, 大安區"\r\n"李""大""華","第一行\n第二行"\r\n\r\n';
    expect(parseCsv(text)).toEqual([
      ['姓名', '地址'],
      ['王小明', '台北市, 大安區'],
      ['李"大"華', '第一行\n第二行'],
    ]);
  });

  it('最後一列沒有換行也能讀到', () => {
    expect(parseCsv('a,b\n1,2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });
});

describe('parseImportDate', () => {
  it.each([
    ['1986-03-02', '1986-03-02'],
    ['1986/3/2', '1986-03-02'],
    ['19860302', '1986-03-02'],
    ['1986年3月2日', '1986-03-02'],
    ['75/03/02', '1986-03-02'],
    ['075.03.02', '1986-03-02'],
    ['0750302', '1986-03-02'],
    ['750302', '1986-03-02'],
    ['民國75年3月2日', '1986-03-02'],
    ['102/1/5', '2013-01-05'],
    [' 1030105 ', '2014-01-05'],
  ])('%s → %s', (raw, expected) => {
    expect(parseImportDate(raw)).toBe(expected);
  });

  it.each(['', '75/13/02', '1986-02-30', '民國', 'abc', '12'])('無法辨識：%s', (raw) => {
    expect(parseImportDate(raw)).toBeNull();
  });
});

describe('parseImportGender', () => {
  it('文字、代碼與身分證第 2 碼', () => {
    expect(parseImportGender('男')).toBe('MALE');
    expect(parseImportGender('F')).toBe('FEMALE');
    expect(parseImportGender('2')).toBe('FEMALE');
    expect(parseImportGender('', 'A123456789')).toBe('MALE');
    expect(parseImportGender('', 'a223456781')).toBe('FEMALE');
    expect(parseImportGender('', null)).toBeNull();
    expect(parseImportGender('?')).toBeNull();
  });
});

describe('mapImportHeaders', () => {
  it('常見欄位名稱；同時有手機與電話時優先用手機', () => {
    const { mapping, unmapped } = mapImportHeaders([
      '病歷號碼',
      '病患姓名',
      '性別',
      '出生日期',
      '住家電話',
      '行動電話',
      '身份證字號',
      '備註',
    ]);
    expect(mapping).toMatchObject({
      chartNo: 0,
      name: 1,
      gender: 2,
      birthDate: 3,
      phone: 5,
      nationalId: 6,
    });
    expect(unmapped).toEqual(['住家電話', '備註']);
  });
});

describe('parsePatientImport', () => {
  it('缺少必要欄位時不逐列解析', () => {
    const r = parsePatientImport('姓名,性別\n王小明,男');
    expect(r.missingColumns).toEqual(['birthDate', 'phone']);
    expect(r.rows).toEqual([]);
  });

  it('逐列驗證：身分證檢查碼、檔案內重複', () => {
    const r = parsePatientImport(
      [
        '病歷號,姓名,生日,電話,身分證字號',
        'A1,甲,75/03/02,0912000001,A123456789',
        'A2,乙,75/03/02,0912000002,A123456780',
        'A1,丙,75/03/02,0912000003,',
        'A3,丁,75/03/02,0912000004,a123456789',
      ].join('\n'),
    );
    expect(r.rows.map((x) => x.errors.length === 0)).toEqual([true, false, false, false]);
    expect(r.rows[0]!.input).toMatchObject({ gender: 'MALE', birthDate: '1986-03-02' });
    expect(r.rows[1]!.errors.join()).toMatch(/檢查碼/);
    expect(r.rows[2]!.errors.join()).toMatch(/病歷號與第 2 列重複/);
    // 小寫字母正規化後與第 2 列相同
    expect(r.rows[3]!.errors.join()).toMatch(/身分證字號與第 2 列重複/);
  });
});
