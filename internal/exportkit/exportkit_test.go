package exportkit

import (
	"archive/zip"
	"bytes"
	"encoding/csv"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestCSVFormulaInjectionAndFormatting(t *testing.T) {
	formulaCases := []struct {
		in   string
		want string
	}{
		{in: "", want: ""},
		{in: "normal-text", want: "normal-text"},
		{in: "000012345678901234567890", want: "000012345678901234567890"},
		{in: "=SUM(A1)", want: "'=SUM(A1)"},
		{in: "+1", want: "'+1"},
		{in: "-1", want: "'-1"},
		{in: "@cmd", want: "'@cmd"},
		{in: "  =1", want: "'  =1"},
		{in: "\t=1", want: "'\t=1"},
		{in: "\r=1", want: "'\r=1"},
		{in: "\n=1", want: "'\n=1"},
		{in: " \n\t+cmd", want: "' \n\t+cmd"},
		{in: "  hello", want: "  hello"},
	}
	for _, tc := range formulaCases {
		if got := SanitizeCSVCell(tc.in); got != tc.want {
			t.Fatalf("SanitizeCSVCell(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	moneyCases := []struct {
		cents int64
		want  string
	}{
		{cents: 0, want: "0.00"},
		{cents: 5, want: "0.05"},
		{cents: 1234, want: "12.34"},
		{cents: -5, want: "-0.05"},
		{cents: -100, want: "-1.00"},
		{cents: -123456, want: "-1234.56"},
		{cents: math.MaxInt64, want: "92233720368547758.07"},
		{cents: math.MinInt64, want: "-92233720368547758.08"},
	}
	for _, tc := range moneyCases {
		if got := FormatMoneyCents(tc.cents); got != tc.want {
			t.Fatalf("FormatMoneyCents(%d) = %q, want %q", tc.cents, got, tc.want)
		}
	}

	cols := []ColumnDef{
		{Key: "order_no", Header: "订单号"},
		{Key: "note", Header: "备注"},
		{Key: "amount", Header: "金额"},
		{Key: "count", Header: "数量"},
		{Key: "active", Header: "启用"},
		{Key: "created_at", Header: "创建时间"},
		{Key: "nullable", Header: "空值"},
	}

	loc := time.FixedZone("UTC+8", 8*3600)
	ts := time.Date(2026, 5, 1, 8, 30, 45, 0, loc)
	rows := [][]Cell{
		{
			StringCell("00000123456789012345"),
			StringCell("=SUM(A1)"),
			MoneyCentsCell(1234),
			IntCell(42),
			BoolCell(true),
			TimeCell(ts),
			NullCell(),
		},
		{
			StringCell("00000999"),
			StringCell("包含,逗号\"引号\"\n与换行"),
			MoneyCentsCell(-5),
			IntCell(-99),
			BoolCell(false),
			TimeCell(time.Time{}),
			StringCell("  =1"),
		},
		{
			StringCell("+1"),
			StringCell("-1"),
			MoneyCentsCell(0),
			IntCell(0),
			BoolCell(false),
			TimeCell(ts.UTC()),
			StringCell("\t=1"),
		},
		{
			StringCell("@cmd"),
			StringCell("\r=1"),
			MoneyCentsCell(5),
			IntCell(1),
			BoolCell(true),
			TimeCell(ts.UTC()),
			NullCell(),
		},
	}

	idx := 0
	var out bytes.Buffer
	written, err := WriteCSV(&out, cols, func() ([]Cell, bool, error) {
		if idx >= len(rows) {
			return nil, false, nil
		}
		r := rows[idx]
		idx++
		return r, true, nil
	})
	if err != nil {
		t.Fatalf("WriteCSV failed: %v", err)
	}
	if written != int64(len(rows)) {
		t.Fatalf("written = %d, want %d", written, len(rows))
	}

	raw := out.Bytes()
	if len(raw) < 3 || raw[0] != 0xEF || raw[1] != 0xBB || raw[2] != 0xBF {
		t.Fatalf("expected UTF-8 BOM prefix, got %x", raw[:min(3, len(raw))])
	}

	parsed, err := csv.NewReader(bytes.NewReader(raw[3:])).ReadAll()
	if err != nil {
		t.Fatalf("parse generated csv failed: %v", err)
	}
	if len(parsed) != len(rows)+1 {
		t.Fatalf("csv rows = %d, want %d", len(parsed), len(rows)+1)
	}

	if parsed[0][0] != "订单号" || parsed[0][2] != "金额" {
		t.Fatalf("unexpected header row: %#v", parsed[0])
	}
	// 行 1：长编号前导零 + 公式注入转义 + 正金额 + RFC3339 UTC + Null
	if parsed[1][0] != "00000123456789012345" {
		t.Fatalf("leading zero lost: %q", parsed[1][0])
	}
	if parsed[1][1] != "'=SUM(A1)" {
		t.Fatalf("formula cell = %q, want '=SUM(A1)", parsed[1][1])
	}
	if parsed[1][2] != "12.34" || parsed[1][3] != "42" || parsed[1][4] != "true" || parsed[1][5] != "2026-05-01T00:30:45Z" || parsed[1][6] != "" {
		t.Fatalf("unexpected row 1: %#v", parsed[1])
	}
	// 行 2：引号换行转义 + 负金额 "-0.05" + 零值时间为空 + 前导空格公式防护
	if parsed[2][1] != "包含,逗号\"引号\"\n与换行" {
		t.Fatalf("quoted/multiline cell mismatch: %q", parsed[2][1])
	}
	if parsed[2][2] != "-0.05" || parsed[2][5] != "" || parsed[2][6] != "'  =1" {
		t.Fatalf("unexpected row 2: %#v", parsed[2])
	}
	// 行 3 & 4：+1, -1, @cmd, \t=1, \r=1
	if parsed[3][0] != "'+1" || parsed[3][1] != "'-1" || parsed[3][6] != "'\t=1" {
		t.Fatalf("unexpected row 3: %#v", parsed[3])
	}
	if parsed[4][0] != "'@cmd" || parsed[4][1] != "'\r=1" {
		t.Fatalf("unexpected row 4: %#v", parsed[4])
	}
}

type parsedXLSXWorksheet struct {
	Rows []parsedXLSXRow `xml:"sheetData>row"`
}

type parsedXLSXRow struct {
	R     int              `xml:"r,attr"`
	Cells []parsedXLSXCell `xml:"c"`
}

type parsedXLSXCell struct {
	Ref   string `xml:"r,attr"`
	Type  string `xml:"t,attr"`
	Value string `xml:"v"`
	Text  string `xml:"is>t"`
}

func TestXLSXMultiSheetAndXMLSafety(t *testing.T) {
	cols := []ColumnDef{
		{Key: "order_no", Header: "订单号"},
		{Key: "text", Header: "安全文本"},
		{Key: "amount", Header: "金额"},
		{Key: "seq", Header: "序号"},
		{Key: "flag", Header: "标记"},
		{Key: "at", Header: "时间"},
	}

	baseTime := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)
	const total = 12
	idx := 0
	var out bytes.Buffer
	written, sheets, err := WriteXLSX(&out, cols, total, 5, func() ([]Cell, bool, error) {
		if idx >= total {
			return nil, false, nil
		}
		i := idx
		idx++
		txt := fmt.Sprintf("row-%d", i)
		amount := int64(i)*100 + 5
		switch i {
		case 0:
			txt = "=SUM(A1)&<tag>\"quote\""
			amount = -5
		case 1:
			// 包含 XML 1.0 非法控制字符（0x00, 0x07, 0x0B, 0x0C, 0x1F）与合法字符
			txt = "clean\x00\x07\x0B\x0C\x1F\t中文\n行2"
		}
		flagCell := BoolCell(i%2 == 0)
		if i == 2 {
			flagCell = NullCell()
		}
		return []Cell{
			StringCell(fmt.Sprintf("000000%04d", i)),
			StringCell(txt),
			MoneyCentsCell(amount),
			IntCell(int64(i + 1)),
			flagCell,
			TimeCell(baseTime.Add(time.Duration(i) * time.Minute)),
		}, true, nil
	})
	if err != nil {
		t.Fatalf("WriteXLSX failed: %v", err)
	}
	if written != total || sheets != 3 {
		t.Fatalf("written=%d sheets=%d, want 12 and 3", written, sheets)
	}

	zr, err := zip.NewReader(bytes.NewReader(out.Bytes()), int64(out.Len()))
	if err != nil {
		t.Fatalf("open xlsx zip failed: %v", err)
	}

	expectedFiles := map[string]bool{
		"[Content_Types].xml":        false,
		"_rels/.rels":                false,
		"xl/workbook.xml":            false,
		"xl/_rels/workbook.xml.rels": false,
		"xl/styles.xml":              false,
		"xl/worksheets/sheet1.xml":   false,
		"xl/worksheets/sheet2.xml":   false,
		"xl/worksheets/sheet3.xml":   false,
	}

	sheetRows := map[string]parsedXLSXWorksheet{}
	for _, f := range zr.File {
		if _, known := expectedFiles[f.Name]; known {
			expectedFiles[f.Name] = true
		}
		rc, openErr := f.Open()
		if openErr != nil {
			t.Fatalf("open zip entry %s: %v", f.Name, openErr)
		}
		data, readErr := io.ReadAll(rc)
		_ = rc.Close()
		if readErr != nil {
			t.Fatalf("read zip entry %s: %v", f.Name, readErr)
		}

		// 逐一使用标准 XML 解码器验证严格合法，同时断言不存在 <f> 公式标签。
		dec := xml.NewDecoder(bytes.NewReader(data))
		for {
			tok, tokErr := dec.Token()
			if errors.Is(tokErr, io.EOF) {
				break
			}
			if tokErr != nil {
				t.Fatalf("invalid XML in %s: %v", f.Name, tokErr)
			}
			if se, ok := tok.(xml.StartElement); ok && se.Name.Local == "f" {
				t.Fatalf("forbidden formula <f> element found in %s", f.Name)
			}
		}

		if strings.HasPrefix(f.Name, "xl/worksheets/sheet") {
			var ws parsedXLSXWorksheet
			if err := xml.Unmarshal(data, &ws); err != nil {
				t.Fatalf("unmarshal %s: %v", f.Name, err)
			}
			sheetRows[f.Name] = ws
		}
	}

	for name, seen := range expectedFiles {
		if !seen {
			t.Fatalf("missing required OOXML entry %s", name)
		}
	}

	// 核对 3 张 Sheet：5 + 5 + 2 行业务数据，且每张表首行均带完整表头。
	wantDataRows := map[string]int{
		"xl/worksheets/sheet1.xml": 5,
		"xl/worksheets/sheet2.xml": 5,
		"xl/worksheets/sheet3.xml": 2,
	}
	for name, wantCount := range wantDataRows {
		ws := sheetRows[name]
		if len(ws.Rows) != wantCount+1 {
			t.Fatalf("%s total rows = %d, want %d (1 header + %d data)", name, len(ws.Rows), wantCount+1, wantCount)
		}
		if ws.Rows[0].R != 1 || ws.Rows[0].Cells[0].Text != "订单号" || ws.Rows[0].Cells[2].Text != "金额" {
			t.Fatalf("%s unexpected header row: %+v", name, ws.Rows[0])
		}
	}

	// 核对第 1 张表具体单元格：前导零、inlineStr 公式文本、负金额 "-0.05"、控制字符剔除、空单元格省略。
	s1 := sheetRows["xl/worksheets/sheet1.xml"]
	r0 := s1.Rows[1]
	if r0.Cells[0].Type != "inlineStr" || r0.Cells[0].Text != "0000000000" {
		t.Fatalf("row 0 order_no = %+v", r0.Cells[0])
	}
	if r0.Cells[1].Type != "inlineStr" || r0.Cells[1].Text != "=SUM(A1)&<tag>\"quote\"" {
		t.Fatalf("row 0 formula text = %+v", r0.Cells[1])
	}
	if r0.Cells[2].Type != "n" || r0.Cells[2].Value != "-0.05" {
		t.Fatalf("row 0 amount = %+v", r0.Cells[2])
	}

	r1 := s1.Rows[2]
	if r1.Cells[1].Text != "clean\t中文\n行2" {
		t.Fatalf("row 1 sanitized text = %q, want %q", r1.Cells[1].Text, "clean\t中文\n行2")
	}

	// row index 2 (Excel row 4) 的第 5 列为 NullCell，应被跳过不生成 <c> 元素（共 5 个 <c> 而非 6 个）。
	r2 := s1.Rows[3]
	if len(r2.Cells) != 5 {
		t.Fatalf("row 2 cell count = %d, want 5 (null cell omitted)", len(r2.Cells))
	}

	// 核对第 3 张表最后一行（第 12 条业务数据，index=11）。
	s3 := sheetRows["xl/worksheets/sheet3.xml"]
	last := s3.Rows[2]
	if last.Cells[0].Text != "0000000011" || last.Cells[2].Value != "11.05" || last.Cells[3].Value != "12" {
		t.Fatalf("sheet3 last row = %+v", last)
	}
}

func TestWriteFormattedAndZeroRowsAndOverflowGuard(t *testing.T) {
	cols := []ColumnDef{{Key: "k", Header: "K"}}

	// 0 行 CSV 与 XLSX 均应生成合法带表头文档。
	var csvBuf bytes.Buffer
	n, err := WriteFormatted(&csvBuf, "csv", cols, 0, 0, func() ([]Cell, bool, error) {
		return nil, false, nil
	})
	if err != nil || n != 0 {
		t.Fatalf("zero csv failed: n=%d err=%v", n, err)
	}

	var xlsxBuf bytes.Buffer
	n, err = WriteFormatted(&xlsxBuf, "xlsx", cols, 0, 10, func() ([]Cell, bool, error) {
		return nil, false, nil
	})
	if err != nil || n != 0 {
		t.Fatalf("zero xlsx failed: n=%d err=%v", n, err)
	}
	if _, err := zip.NewReader(bytes.NewReader(xlsxBuf.Bytes()), int64(xlsxBuf.Len())); err != nil {
		t.Fatalf("zero xlsx not a valid zip: %v", err)
	}

	// 未知格式必须报错。
	if _, err := WriteFormatted(&bytes.Buffer{}, "pdf", cols, 0, 0, func() ([]Cell, bool, error) {
		return nil, false, nil
	}); err == nil {
		t.Fatal("expected unsupported format error")
	}

	// 实际行数超过 totalRows 预分配容量时必须报错，绝不静默截断。
	count := 0
	if _, _, err := WriteXLSX(&bytes.Buffer{}, cols, 3, 3, func() ([]Cell, bool, error) {
		if count >= 4 {
			return nil, false, nil
		}
		count++
		return []Cell{IntCell(int64(count))}, true, nil
	}); err == nil {
		t.Fatal("expected overflow error when iterator yields more rows than sheet capacity")
	}
}

func TestChunkedSnapshotRoundTripAndTamperDetection(t *testing.T) {
	cols := []ColumnDef{
		{Key: "id", Header: "ID"},
		{Key: "code", Header: "编号"},
		{Key: "amount", Header: "金额"},
		{Key: "ok", Header: "状态"},
		{Key: "at", Header: "时间"},
		{Key: "extra", Header: "扩展"},
	}

	baseTime := time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC)
	var expected [][]Cell
	for i := 0; i < 25; i++ {
		extra := NullCell()
		if i%3 == 0 {
			extra = StringCell(fmt.Sprintf("=note-%d", i))
		}
		expected = append(expected, []Cell{
			IntCell(int64(i + 1)),
			StringCell(fmt.Sprintf("000%05d", i)),
			MoneyCentsCell(int64(i*10 - 55)),
			BoolCell(i%2 == 0),
			TimeCell(baseTime.Add(time.Duration(i) * time.Second)),
			extra,
		})
	}

	var raw bytes.Buffer
	sw, err := NewChunkedSnapshotWriter(&raw, "admin_orders", cols, 7)
	if err != nil {
		t.Fatalf("NewChunkedSnapshotWriter: %v", err)
	}
	for _, row := range expected {
		if err := sw.WriteRow(row); err != nil {
			t.Fatalf("WriteRow: %v", err)
		}
	}
	manifest, err := sw.Close()
	if err != nil {
		t.Fatalf("Close: %v", err)
	}
	if manifest.Version != SnapshotFormatVersion || manifest.Dataset != "admin_orders" || manifest.TotalRows != 25 || len(manifest.Chunks) != 4 {
		t.Fatalf("unexpected manifest: %+v", manifest)
	}
	if manifest.Chunks[0].Rows != 7 || manifest.Chunks[1].Rows != 7 || manifest.Chunks[2].Rows != 7 || manifest.Chunks[3].Rows != 4 {
		t.Fatalf("unexpected chunk row distribution: %+v", manifest.Chunks)
	}

	// 正常读取并逐格比对。
	var got [][]Cell
	if err := ReadSnapshotChunks(bytes.NewReader(raw.Bytes()), manifest, func(row []Cell) error {
		got = append(got, row)
		return nil
	}); err != nil {
		t.Fatalf("ReadSnapshotChunks failed: %v", err)
	}
	if len(got) != len(expected) {
		t.Fatalf("read rows = %d, want %d", len(got), len(expected))
	}
	for i := range expected {
		for j := range expected[i] {
			a, b := got[i][j], expected[i][j]
			if a.Null != b.Null || a.Kind != b.Kind || a.Str != b.Str || a.Int64 != b.Int64 || a.Bool != b.Bool || !a.Time.Equal(b.Time) {
				t.Fatalf("row %d col %d mismatch: got %+v want %+v", i, j, a, b)
			}
		}
	}

	// 1. 篡改帧头单字节 -> ErrSnapshotCorrupted
	tamperHeader := append([]byte(nil), raw.Bytes()...)
	tamperHeader[3] ^= 0x01
	err = ReadSnapshotChunks(bytes.NewReader(tamperHeader), manifest, func([]Cell) error { return nil })
	if !errors.Is(err, ErrSnapshotCorrupted) {
		t.Fatalf("tampered header error = %v, want ErrSnapshotCorrupted", err)
	}

	// 2. 篡改第 1 块载荷单字节 -> ErrSnapshotCorrupted
	tamperBody := append([]byte(nil), raw.Bytes()...)
	tamperBody[10] ^= 0xFF
	err = ReadSnapshotChunks(bytes.NewReader(tamperBody), manifest, func([]Cell) error { return nil })
	if !errors.Is(err, ErrSnapshotCorrupted) {
		t.Fatalf("tampered chunk 0 body error = %v, want ErrSnapshotCorrupted", err)
	}

	// 3. 篡改最后 1 块末尾单字节 -> ErrSnapshotCorrupted
	tamperLast := append([]byte(nil), raw.Bytes()...)
	tamperLast[len(tamperLast)-1] ^= 0x80
	err = ReadSnapshotChunks(bytes.NewReader(tamperLast), manifest, func([]Cell) error { return nil })
	if !errors.Is(err, ErrSnapshotCorrupted) {
		t.Fatalf("tampered last chunk error = %v, want ErrSnapshotCorrupted", err)
	}

	// 4. 截断 1 字节 -> ErrSnapshotCorrupted
	truncated := raw.Bytes()[:raw.Len()-1]
	err = ReadSnapshotChunks(bytes.NewReader(truncated), manifest, func([]Cell) error { return nil })
	if !errors.Is(err, ErrSnapshotCorrupted) {
		t.Fatalf("truncated snapshot error = %v, want ErrSnapshotCorrupted", err)
	}

	// 5. 追加多余尾部字节 -> ErrSnapshotCorrupted
	withTail := append(append([]byte(nil), raw.Bytes()...), 0x42)
	err = ReadSnapshotChunks(bytes.NewReader(withTail), manifest, func([]Cell) error { return nil })
	if !errors.Is(err, ErrSnapshotCorrupted) {
		t.Fatalf("trailing byte snapshot error = %v, want ErrSnapshotCorrupted", err)
	}

	// 6. 篡改 manifest 总行数 -> ErrSnapshotCorrupted
	badManifest := manifest
	badManifest.TotalRows++
	err = ReadSnapshotChunks(bytes.NewReader(raw.Bytes()), badManifest, func([]Cell) error { return nil })
	if !errors.Is(err, ErrSnapshotCorrupted) {
		t.Fatalf("tampered manifest error = %v, want ErrSnapshotCorrupted", err)
	}

	// 7. 0 行快照写/读
	var emptyBuf bytes.Buffer
	emptyWriter, err := NewChunkedSnapshotWriter(&emptyBuf, "admin_orders", cols, 7)
	if err != nil {
		t.Fatal(err)
	}
	emptyManifest, err := emptyWriter.Close()
	if err != nil {
		t.Fatal(err)
	}
	if emptyManifest.TotalRows != 0 || len(emptyManifest.Chunks) != 0 || emptyBuf.Len() != 0 {
		t.Fatalf("unexpected empty snapshot: manifest=%+v len=%d", emptyManifest, emptyBuf.Len())
	}
	if err := ReadSnapshotChunks(bytes.NewReader(emptyBuf.Bytes()), emptyManifest, func([]Cell) error {
		t.Fatal("should not invoke callback on empty snapshot")
		return nil
	}); err != nil {
		t.Fatalf("read empty snapshot failed: %v", err)
	}
}

func TestExport100kRowsResourceMetrics(t *testing.T) {
	const (
		totalRows          = 100_000
		maxAllowedHeapMiB  = 128
		maxAllowedHeapByte = maxAllowedHeapMiB * 1024 * 1024
	)

	cols := []ColumnDef{
		{Key: "order_no", Header: "订单号"},
		{Key: "email", Header: "用户邮箱"},
		{Key: "status", Header: "状态"},
		{Key: "amount_cents", Header: "金额(元)"},
		{Key: "quantity", Header: "数量"},
		{Key: "paid", Header: "已支付"},
		{Key: "created_at", Header: "创建时间"},
		{Key: "remark", Header: "备注"},
	}

	baseTime := time.Date(2026, 8, 1, 0, 0, 0, 0, time.UTC)
	tmpDir := t.TempDir()

	runFormat := func(format string) {
		t.Helper()

		runtime.GC()
		var before runtime.MemStats
		runtime.ReadMemStats(&before)

		outPath := filepath.Join(tmpDir, "export-100k."+format)
		f, err := os.Create(outPath)
		if err != nil {
			t.Fatalf("create %s output file: %v", format, err)
		}

		peakHeap := before.HeapAlloc
		rowCells := make([]Cell, len(cols))
		var produced int64
		start := time.Now()

		written, writeErr := WriteFormatted(f, format, cols, totalRows, MaxXLSXDataRowsPerSheet, func() ([]Cell, bool, error) {
			if produced >= totalRows {
				return nil, false, nil
			}
			i := produced
			produced++
			if produced%20_000 == 0 {
				var sample runtime.MemStats
				runtime.ReadMemStats(&sample)
				if sample.HeapAlloc > peakHeap {
					peakHeap = sample.HeapAlloc
				}
			}
			rowCells[0] = StringCell(fmt.Sprintf("00020260801%07d", i))
			rowCells[1] = StringCell(fmt.Sprintf("user-%06d@example.com", i))
			rowCells[2] = StringCell("paid")
			rowCells[3] = MoneyCentsCell((i%50000)*100 + (i % 100))
			rowCells[4] = IntCell(i%20 + 1)
			rowCells[5] = BoolCell(i%2 == 0)
			rowCells[6] = TimeCell(baseTime.Add(time.Duration(i) * time.Second))
			if i%5 == 0 {
				rowCells[7] = StringCell("=safe-text")
			} else {
				rowCells[7] = NullCell()
			}
			return rowCells, true, nil
		})
		closeErr := f.Close()
		elapsed := time.Since(start)
		if writeErr != nil {
			t.Fatalf("WriteFormatted(%s) 100k failed: %v", format, writeErr)
		}
		if closeErr != nil {
			t.Fatalf("close %s file failed: %v", format, closeErr)
		}
		if written != totalRows {
			t.Fatalf("%s written = %d, want %d", format, written, totalRows)
		}

		var afterPreGC runtime.MemStats
		runtime.ReadMemStats(&afterPreGC)
		if afterPreGC.HeapAlloc > peakHeap {
			peakHeap = afterPreGC.HeapAlloc
		}

		runtime.GC()
		var afterPostGC runtime.MemStats
		runtime.ReadMemStats(&afterPostGC)

		info, err := os.Stat(outPath)
		if err != nil {
			t.Fatalf("stat %s output: %v", format, err)
		}
		if info.Size() <= 0 {
			t.Fatalf("%s output file is empty", format)
		}

		// 额外抽验文件结构合法性。
		if format == "xlsx" {
			zr, err := zip.OpenReader(outPath)
			if err != nil {
				t.Fatalf("reopen 100k xlsx zip failed: %v", err)
			}
			_ = zr.Close()
		}

		t.Logf(
			"[100k-%s] rows=%d output_bytes=%d elapsed=%s peak_heap_mib=%.2f pre_gc_heap_mib=%.2f post_gc_heap_mib=%.2f total_alloc_mib=%.2f gc_cycles=%d",
			format,
			written,
			info.Size(),
			elapsed.Round(time.Millisecond),
			float64(peakHeap)/(1024*1024),
			float64(afterPreGC.HeapAlloc)/(1024*1024),
			float64(afterPostGC.HeapAlloc)/(1024*1024),
			float64(afterPreGC.TotalAlloc-before.TotalAlloc)/(1024*1024),
			afterPreGC.NumGC-before.NumGC,
		)

		if peakHeap >= maxAllowedHeapByte {
			t.Fatalf("%s peak HeapAlloc %.2f MiB exceeded %d MiB budget", format, float64(peakHeap)/(1024*1024), maxAllowedHeapMiB)
		}
	}

	runFormat("csv")
	runFormat("xlsx")
}
