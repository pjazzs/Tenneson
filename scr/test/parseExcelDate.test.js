const parseExcelDate = require("../utils/parseExcelDate");

describe("parseExcelDate", () => {
  test("should return null for empty or unsupported values", () => {
    expect(parseExcelDate(null)).toBeNull();
    expect(parseExcelDate(undefined)).toBeNull();
    expect(parseExcelDate("")).toBeNull();
    expect(parseExcelDate("not-a-date")).toBeNull();
    expect(parseExcelDate({})).toBeNull();
  });

  test("should parse DD/MM/YYYY when the first number exceeds 12", () => {
    const result = parseExcelDate("25/06/2012");

    expect(result).toBeInstanceOf(Date);
    expect(result.getFullYear()).toBe(2012);
    expect(result.getMonth()).toBe(5);
    expect(result.getDate()).toBe(25);
  });

  test("should preserve the existing MM/DD/YYYY interpretation", () => {
    const result = parseExcelDate("05/06/2012");

    expect(result.getFullYear()).toBe(2012);
    expect(result.getMonth()).toBe(4);
    expect(result.getDate()).toBe(6);
  });

  test("should parse YYYY-MM-DD", () => {
    const result = parseExcelDate("2012-06-25");

    expect(result.getFullYear()).toBe(2012);
    expect(result.getMonth()).toBe(5);
    expect(result.getDate()).toBe(25);
  });

  test("should reject invalid calendar dates", () => {
    expect(parseExcelDate("31/02/2012")).toBeNull();
    expect(parseExcelDate("02/30/2012")).toBeNull();
    expect(parseExcelDate("2012-02-30")).toBeNull();
  });

  test("should parse Excel serial date numbers", () => {
    const result = parseExcelDate(41000);
    const expected = new Date(Math.round((41000 - 25569) * 86400 * 1000));

    expect(result).toBeInstanceOf(Date);
    expect(result.getFullYear()).toBe(expected.getUTCFullYear());
    expect(result.getMonth()).toBe(expected.getUTCMonth());
    expect(result.getDate()).toBe(expected.getUTCDate());
    expect(result.getHours()).toBe(0);
  });
});
