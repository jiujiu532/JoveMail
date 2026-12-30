package exportkit

import (
	"archive/zip"
	"bufio"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// MaxXLSXDataRowsPerSheet 为单张 Excel 工作表最多可承载的业务数据行数（1,048,576 扣 1 行表头）。
const MaxXLSXDataRowsPerSheet = 1048575

const (
	xmlHeader          = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
	xlsxStyleHeader    = 1
	xlsxStyleText      = 2
	xlsxStyleMoneyCent = 3
)

// WriteXLSX 使用纯 Go 标准库流式写出合法 OOXML 工作簿，全程 O(1) 内存。
// 文本单元格均采用 inlineStr，绝不生成 <f> 公式标签，不构建 sharedStrings 巨表。
func WriteXLSX(w io.Writer, cols []ColumnDef, totalRows int64, maxDataRowsPerSheet int, nextRow func() ([]Cell, bool, error)) (written int64, sheets int, err error) {
	if w == nil {
		return 0, 0, errors.New("exportkit: nil xlsx writer")
	}
	if len(cols) == 0 {
		return 0, 0, errors.New("exportkit: xlsx columns must not be empty")
	}
	if totalRows < 0 {
		return 0, 0, errors.New("exportkit: xlsx totalRows must not be negative")
	}
	if nextRow == nil {
		return 0, 0, errors.New("exportkit: nil row iterator")
	}
	if maxDataRowsPerSheet <= 0 {
		maxDataRowsPerSheet = MaxXLSXDataRowsPerSheet
	}

	sheetCount := 1
	if totalRows > 0 {
		perSheet := int64(maxDataRowsPerSheet)
		n := (totalRows + perSheet - 1) / perSheet
		if n < 1 || n > 10000 {
			return 0, 0, fmt.Errorf("exportkit: excessive sheet count %d", n)
		}
		sheetCount = int(n)
	}

	zw := zip.NewWriter(w)
	closed := false
	defer func() {
		if !closed {
			_ = zw.Close()
		}
	}()

	if err := writeXLSXContentTypes(zw, sheetCount); err != nil {
		return 0, 0, err
	}
	if err := writeXLSXRootRels(zw); err != nil {
		return 0, 0, err
	}
	if err := writeXLSXWorkbook(zw, sheetCount); err != nil {
		return 0, 0, err
	}
	if err := writeXLSXWorkbookRels(zw, sheetCount); err != nil {
		return 0, 0, err
	}
	if err := writeXLSXStyles(zw); err != nil {
		return 0, 0, err
	}

	colNames := make([]string, len(cols))
	for i := range cols {
		colNames[i] = xlsxColumnName(i)
	}

	eof := false
	var lineBuf []byte
	for sheetIdx := 1; sheetIdx <= sheetCount; sheetIdx++ {
		sheetWritten, reachedEOF, sheetErr := writeXLSXSheet(zw, sheetIdx, cols, colNames, maxDataRowsPerSheet, eof, &lineBuf, nextRow)
		written += sheetWritten
		if sheetErr != nil {
			return written, sheetIdx, sheetErr
		}
		if reachedEOF {
			eof = true
		}
	}

	// 确认迭代器未静默残留超额数据行。
	if !eof {
		_, ok, nextErr := nextRow()
		if nextErr != nil {
			return written, sheetCount, nextErr
		}
		if ok {
			return written, sheetCount, fmt.Errorf("exportkit: row stream exceeded declared capacity (%d sheets x %d rows)", sheetCount, maxDataRowsPerSheet)
		}
	}

	closed = true
	if err := zw.Close(); err != nil {
		return written, sheetCount, fmt.Errorf("exportkit: close xlsx zip: %w", err)
	}
	return written, sheetCount, nil
}

// WriteFormatted 按格式标识（csv|xlsx）统一调度流式编码器。
func WriteFormatted(w io.Writer, format string, cols []ColumnDef, totalRows int64, maxXLSXRowsPerSheet int, nextRow func() ([]Cell, bool, error)) (int64, error) {
	switch strings.ToLower(strings.TrimSpace(format)) {
	case "csv":
		return WriteCSV(w, cols, nextRow)
	case "xlsx":
		written, _, err := WriteXLSX(w, cols, totalRows, maxXLSXRowsPerSheet, nextRow)
		return written, err
	default:
		return 0, fmt.Errorf("exportkit: unsupported export format %q", format)
	}
}

func createDeflateEntry(zw *zip.Writer, name string) (io.Writer, error) {
	return zw.CreateHeader(&zip.FileHeader{
		Name:   name,
		Method: zip.Deflate,
	})
}

func writeXLSXStaticEntry(zw *zip.Writer, name, body string) error {
	ew, err := createDeflateEntry(zw, name)
	if err != nil {
		return fmt.Errorf("exportkit: create xlsx entry %s: %w", name, err)
	}
	if _, err := io.WriteString(ew, body); err != nil {
		return fmt.Errorf("exportkit: write xlsx entry %s: %w", name, err)
	}
	return nil
}

func writeXLSXContentTypes(zw *zip.Writer, sheetCount int) error {
	var b strings.Builder
	b.Grow(512 + sheetCount*128)
	b.WriteString(xmlHeader)
	b.WriteString(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`)
	b.WriteString(`<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`)
	b.WriteString(`<Default Extension="xml" ContentType="application/xml"/>`)
	b.WriteString(`<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`)
	b.WriteString(`<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`)
	for i := 1; i <= sheetCount; i++ {
		b.WriteString(`<Override PartName="/xl/worksheets/sheet`)
		b.WriteString(strconv.Itoa(i))
		b.WriteString(`.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
	}
	b.WriteString(`</Types>`)
	return writeXLSXStaticEntry(zw, "[Content_Types].xml", b.String())
}

func writeXLSXRootRels(zw *zip.Writer) error {
	const body = xmlHeader +
		`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
		`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
		`</Relationships>`
	return writeXLSXStaticEntry(zw, "_rels/.rels", body)
}

func writeXLSXWorkbook(zw *zip.Writer, sheetCount int) error {
	var b strings.Builder
	b.Grow(256 + sheetCount*64)
	b.WriteString(xmlHeader)
	b.WriteString(`<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>`)
	for i := 1; i <= sheetCount; i++ {
		idx := strconv.Itoa(i)
		b.WriteString(`<sheet name="Sheet`)
		b.WriteString(idx)
		b.WriteString(`" sheetId="`)
		b.WriteString(idx)
		b.WriteString(`" r:id="rId`)
		b.WriteString(idx)
		b.WriteString(`"/>`)
	}
	b.WriteString(`</sheets></workbook>`)
	return writeXLSXStaticEntry(zw, "xl/workbook.xml", b.String())
}

func writeXLSXWorkbookRels(zw *zip.Writer, sheetCount int) error {
	var b strings.Builder
	b.Grow(256 + sheetCount*128)
	b.WriteString(xmlHeader)
	b.WriteString(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`)
	for i := 1; i <= sheetCount; i++ {
		idx := strconv.Itoa(i)
		b.WriteString(`<Relationship Id="rId`)
		b.WriteString(idx)
		b.WriteString(`" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet`)
		b.WriteString(idx)
		b.WriteString(`.xml"/>`)
	}
	b.WriteString(`<Relationship Id="rId`)
	b.WriteString(strconv.Itoa(sheetCount + 1))
	b.WriteString(`" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`)
	b.WriteString(`</Relationships>`)
	return writeXLSXStaticEntry(zw, "xl/_rels/workbook.xml.rels", b.String())
}

func writeXLSXStyles(zw *zip.Writer) error {
	const body = xmlHeader +
		`<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
		`<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
		`<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
		`<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
		`<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
		`<cellXfs count="4">` +
		`<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
		`<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
		`<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
		`<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
		`</cellXfs>` +
		`</styleSheet>`
	return writeXLSXStaticEntry(zw, "xl/styles.xml", body)
}

func writeXLSXSheet(
	zw *zip.Writer,
	sheetIdx int,
	cols []ColumnDef,
	colNames []string,
	maxDataRowsPerSheet int,
	alreadyEOF bool,
	lineBuf *[]byte,
	nextRow func() ([]Cell, bool, error),
) (written int64, reachedEOF bool, err error) {
	entryName := "xl/worksheets/sheet" + strconv.Itoa(sheetIdx) + ".xml"
	ew, err := createDeflateEntry(zw, entryName)
	if err != nil {
		return 0, alreadyEOF, fmt.Errorf("exportkit: create %s: %w", entryName, err)
	}
	bw := bufio.NewWriterSize(ew, 64*1024)

	if _, err := bw.WriteString(xmlHeader + `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>`); err != nil {
		return 0, alreadyEOF, fmt.Errorf("exportkit: write %s header: %w", entryName, err)
	}

	// 每张表首行均重复写入表头行（行号 1）。
	buf := (*lineBuf)[:0]
	buf = append(buf, `<row r="1">`...)
	for i, col := range cols {
		buf = appendInlineStrCell(buf, colNames[i], 1, xlsxStyleHeader, col.Header)
	}
	buf = append(buf, `</row>`...)
	if _, err := bw.Write(buf); err != nil {
		*lineBuf = buf
		return 0, alreadyEOF, fmt.Errorf("exportkit: write %s header row: %w", entryName, err)
	}

	reachedEOF = alreadyEOF
	for rowOffset := 0; !reachedEOF && rowOffset < maxDataRowsPerSheet; rowOffset++ {
		cells, ok, iterErr := nextRow()
		if iterErr != nil {
			*lineBuf = buf
			return written, false, iterErr
		}
		if !ok {
			reachedEOF = true
			break
		}
		if len(cells) != len(cols) {
			*lineBuf = buf
			return written, false, fmt.Errorf("exportkit: xlsx row cell count %d != column count %d", len(cells), len(cols))
		}

		excelRowNum := int64(rowOffset) + 2
		buf = buf[:0]
		buf = append(buf, `<row r="`...)
		buf = strconv.AppendInt(buf, excelRowNum, 10)
		buf = append(buf, `">`...)
		for i, cell := range cells {
			buf = appendXLSXCell(buf, colNames[i], excelRowNum, cell)
		}
		buf = append(buf, `</row>`...)
		if _, err := bw.Write(buf); err != nil {
			*lineBuf = buf
			return written, false, fmt.Errorf("exportkit: write %s row %d: %w", entryName, excelRowNum, err)
		}
		written++
	}
	*lineBuf = buf

	if _, err := bw.WriteString(`</sheetData></worksheet>`); err != nil {
		return written, reachedEOF, fmt.Errorf("exportkit: write %s footer: %w", entryName, err)
	}
	if err := bw.Flush(); err != nil {
		return written, reachedEOF, fmt.Errorf("exportkit: flush %s: %w", entryName, err)
	}
	return written, reachedEOF, nil
}

func appendXLSXCell(buf []byte, colName string, rowNum int64, cell Cell) []byte {
	if cell.Null {
		return buf
	}
	switch cell.Kind {
	case CellString:
		return appendInlineStrCell(buf, colName, rowNum, xlsxStyleText, cell.Str)
	case CellInt:
		buf = append(buf, `<c r="`...)
		buf = append(buf, colName...)
		buf = strconv.AppendInt(buf, rowNum, 10)
		buf = append(buf, `" t="n"><v>`...)
		buf = strconv.AppendInt(buf, cell.Int64, 10)
		buf = append(buf, `</v></c>`...)
		return buf
	case CellMoneyCents:
		buf = append(buf, `<c r="`...)
		buf = append(buf, colName...)
		buf = strconv.AppendInt(buf, rowNum, 10)
		buf = append(buf, `" s="`...)
		buf = strconv.AppendInt(buf, xlsxStyleMoneyCent, 10)
		buf = append(buf, `" t="n"><v>`...)
		buf = append(buf, FormatMoneyCents(cell.Int64)...)
		buf = append(buf, `</v></c>`...)
		return buf
	case CellBool:
		buf = append(buf, `<c r="`...)
		buf = append(buf, colName...)
		buf = strconv.AppendInt(buf, rowNum, 10)
		if cell.Bool {
			buf = append(buf, `" t="b"><v>1</v></c>`...)
		} else {
			buf = append(buf, `" t="b"><v>0</v></c>`...)
		}
		return buf
	case CellTime:
		if cell.Time.IsZero() {
			return buf
		}
		return appendInlineStrCell(buf, colName, rowNum, xlsxStyleText, cell.Time.UTC().Format(time.RFC3339))
	default:
		return appendInlineStrCell(buf, colName, rowNum, xlsxStyleText, cell.Str)
	}
}

func appendInlineStrCell(buf []byte, colName string, rowNum int64, styleID int, value string) []byte {
	buf = append(buf, `<c r="`...)
	buf = append(buf, colName...)
	buf = strconv.AppendInt(buf, rowNum, 10)
	if styleID > 0 {
		buf = append(buf, `" s="`...)
		buf = strconv.AppendInt(buf, int64(styleID), 10)
	}
	buf = append(buf, `" t="inlineStr"><is><t xml:space="preserve">`...)
	buf = appendSanitizedXMLText(buf, value)
	buf = append(buf, `</t></is></c>`...)
	return buf
}

// appendSanitizedXMLText 过滤 XML 1.0 非法控制字符并转义 XML 特殊字符。
func appendSanitizedXMLText(buf []byte, s string) []byte {
	for i := 0; i < len(s); {
		b := s[i]
		if b < utf8.RuneSelf {
			switch b {
			case '&':
				buf = append(buf, "&amp;"...)
			case '<':
				buf = append(buf, "&lt;"...)
			case '>':
				buf = append(buf, "&gt;"...)
			case '\r':
				buf = append(buf, "&#xD;"...)
			case '\t', '\n':
				buf = append(buf, b)
			default:
				if b >= 0x20 {
					buf = append(buf, b)
				}
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			i++
			continue
		}
		if isValidXML10Rune(r) {
			buf = append(buf, s[i:i+size]...)
		}
		i += size
	}
	return buf
}

// isValidXML10Rune 按 W3C XML 1.0 规范判断字符是否允许出现在文档文本中。
func isValidXML10Rune(r rune) bool {
	return r == 0x09 ||
		r == 0x0A ||
		r == 0x0D ||
		(r >= 0x20 && r <= 0xD7FF) ||
		(r >= 0xE000 && r <= 0xFFFD) ||
		(r >= 0x10000 && r <= 0x10FFFF)
}

// xlsxColumnName 将 0 起始列序号转换为 Excel 列字母（0->A, 25->Z, 26->AA）。
func xlsxColumnName(index int) string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
	var chars [8]byte
	pos := len(chars)
	n := index + 1
	for n > 0 {
		n--
		pos--
		chars[pos] = alphabet[n%26]
		n /= 26
	}
	return string(chars[pos:])
}
