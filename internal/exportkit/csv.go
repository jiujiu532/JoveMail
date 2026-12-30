package exportkit

import (
	"bufio"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"
)

var utf8BOM = []byte{0xEF, 0xBB, 0xBF}

// SanitizeCSVCell 对 CSV 文本单元格执行公式前缀注入防护。
// 若原值首字符或去除前导 ASCII 空格/制表/换行后的首字符为 =、+、-、@、\t、\r 之一，
// 则强制在原值最前面补单引号 '，防止电子表格将其按公式求值。
func SanitizeCSVCell(s string) string {
	if s == "" {
		return s
	}
	if isCSVFormulaPrefix(s[0]) {
		return "'" + s
	}
	trimmed := strings.TrimLeft(s, " \t\n\r")
	if trimmed != "" && isCSVFormulaPrefix(trimmed[0]) {
		return "'" + s
	}
	return s
}

func isCSVFormulaPrefix(b byte) bool {
	switch b {
	case '=', '+', '-', '@', '\t', '\r':
		return true
	default:
		return false
	}
}

// WriteCSV 以流式方式写入带 UTF-8 BOM 的安全 CSV 文件，返回写入的业务数据行数（不含表头）。
func WriteCSV(w io.Writer, cols []ColumnDef, nextRow func() ([]Cell, bool, error)) (int64, error) {
	if w == nil {
		return 0, errors.New("exportkit: nil csv writer")
	}
	if len(cols) == 0 {
		return 0, errors.New("exportkit: csv columns must not be empty")
	}
	if nextRow == nil {
		return 0, errors.New("exportkit: nil row iterator")
	}

	bw := bufio.NewWriterSize(w, 64*1024)
	if _, err := bw.Write(utf8BOM); err != nil {
		return 0, fmt.Errorf("exportkit: write csv bom: %w", err)
	}

	cw := csv.NewWriter(bw)
	record := make([]string, len(cols))
	for i, col := range cols {
		record[i] = SanitizeCSVCell(col.Header)
	}
	if err := cw.Write(record); err != nil {
		return 0, fmt.Errorf("exportkit: write csv header: %w", err)
	}

	var written int64
	for {
		cells, ok, err := nextRow()
		if err != nil {
			return written, err
		}
		if !ok {
			break
		}
		if len(cells) != len(cols) {
			return written, fmt.Errorf("exportkit: csv row cell count %d != column count %d", len(cells), len(cols))
		}
		for i, cell := range cells {
			record[i] = formatCSVCell(cell)
		}
		if err := cw.Write(record); err != nil {
			return written, fmt.Errorf("exportkit: write csv row %d: %w", written+1, err)
		}
		written++
	}

	cw.Flush()
	if err := cw.Error(); err != nil {
		return written, fmt.Errorf("exportkit: flush csv writer: %w", err)
	}
	if err := bw.Flush(); err != nil {
		return written, fmt.Errorf("exportkit: flush csv buffer: %w", err)
	}
	return written, nil
}

func formatCSVCell(cell Cell) string {
	if cell.Null {
		return ""
	}
	switch cell.Kind {
	case CellString:
		return SanitizeCSVCell(cell.Str)
	case CellInt:
		return strconv.FormatInt(cell.Int64, 10)
	case CellMoneyCents:
		return FormatMoneyCents(cell.Int64)
	case CellBool:
		return strconv.FormatBool(cell.Bool)
	case CellTime:
		if cell.Time.IsZero() {
			return ""
		}
		return cell.Time.UTC().Format(time.RFC3339)
	default:
		return SanitizeCSVCell(cell.Str)
	}
}
