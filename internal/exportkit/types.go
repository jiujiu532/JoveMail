package exportkit

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
	"time"
)

// CellKind 标识导出投影单元格的强类型分类。
type CellKind string

const (
	CellString     CellKind = "string"
	CellInt        CellKind = "int"
	CellMoneyCents CellKind = "money_cents"
	CellBool       CellKind = "bool"
	CellTime       CellKind = "time"
)

const (
	// DefaultSnapshotChunkRows 为分块校验快照的默认每块业务行数。
	DefaultSnapshotChunkRows = 2000
	// SnapshotFormatVersion 为当前分块快照协议版本号。
	SnapshotFormatVersion = 1
	// maxSnapshotChunkBytes 限制单个压缩块的最大字节数，防止恶意清单或损坏长度触发超大内存分配。
	maxSnapshotChunkBytes = 64 * 1024 * 1024
)

// ErrSnapshotCorrupted 表示快照文件结构、块摘要、行数、列数或版本校验失败。
var ErrSnapshotCorrupted = errors.New("export snapshot corrupted")

// Cell 表示单个强类型导出单元格，供分块快照、CSV 与 XLSX 共用。
type Cell struct {
	Kind  CellKind  `json:"k,omitempty"`
	Str   string    `json:"s,omitempty"`
	Int64 int64     `json:"i,omitempty"`
	Bool  bool      `json:"b,omitempty"`
	Time  time.Time `json:"t,omitzero"`
	Null  bool      `json:"n,omitempty"`
}

// StringCell 构造文本单元格（保留长编号前导零与原始文本）。
func StringCell(v string) Cell {
	return Cell{Kind: CellString, Str: v}
}

// IntCell 构造有符号 64 位整数单元格。
func IntCell(v int64) Cell {
	return Cell{Kind: CellInt, Int64: v}
}

// MoneyCentsCell 构造以分为单位的精确金额单元格。
func MoneyCentsCell(cents int64) Cell {
	return Cell{Kind: CellMoneyCents, Int64: cents}
}

// BoolCell 构造布尔单元格。
func BoolCell(v bool) Cell {
	return Cell{Kind: CellBool, Bool: v}
}

// TimeCell 构造时间戳单元格；零值时间按空单元格处理。
func TimeCell(t time.Time) Cell {
	if t.IsZero() {
		return Cell{Kind: CellTime, Null: true}
	}
	return Cell{Kind: CellTime, Time: t.UTC()}
}

// NullCell 构造空值单元格。
func NullCell() Cell {
	return Cell{Null: true}
}

// ColumnDef 描述导出表的一列键名与展示表头。
type ColumnDef struct {
	Key    string `json:"key"`
	Header string `json:"header"`
}

// SnapshotChunkMeta 记录单个分块快照的行数、压缩载荷字节数与 SHA-256 摘要。
type SnapshotChunkMeta struct {
	Index     int    `json:"index"`
	Rows      int64  `json:"rows"`
	SizeBytes int64  `json:"size_bytes"`
	SHA256    string `json:"sha256"`
}

// SnapshotManifest 描述完整分块快照的版本、数据集、列定义、总行数及全部块校验元数据。
type SnapshotManifest struct {
	Version   int                 `json:"version"`
	Dataset   string              `json:"dataset"`
	Columns   []ColumnDef         `json:"columns"`
	TotalRows int64               `json:"total_rows"`
	Chunks    []SnapshotChunkMeta `json:"chunks"`
}

// FormatMoneyCents 使用纯整数运算将分转换为精确两位定点小数字符串（如 1234 -> "12.34", -5 -> "-0.05"）。
func FormatMoneyCents(cents int64) string {
	if cents == 0 {
		return "0.00"
	}
	neg := cents < 0
	yuan := cents / 100
	fen := cents % 100
	if neg {
		// 先除以 100 再取负，即使 cents == math.MinInt64 也不会发生 int64 溢出。
		yuan = -yuan
		fen = -fen
	}
	var b strings.Builder
	b.Grow(24)
	if neg {
		b.WriteByte('-')
	}
	b.WriteString(strconv.FormatInt(yuan, 10))
	b.WriteByte('.')
	if fen < 10 {
		b.WriteByte('0')
	}
	b.WriteString(strconv.FormatInt(fen, 10))
	return b.String()
}

// ChunkedSnapshotWriter 将强类型业务行按固定行数分块压缩为 gzip JSONL，
// 并以 [4字节大端块长度][gzip载荷] 帧格式顺序写入单一流，保证 O(1) 内存占用。
type ChunkedSnapshotWriter struct {
	w         io.Writer
	dataset   string
	columns   []ColumnDef
	chunkRows int
	totalRows int64
	chunks    []SnapshotChunkMeta

	buf     bytes.Buffer
	gz      *gzip.Writer
	enc     *json.Encoder
	curRows int64
	closed  bool
	err     error
}

// NewChunkedSnapshotWriter 创建分块校验快照写入器。
// chunkRows <= 0 时默认采用 DefaultSnapshotChunkRows。
func NewChunkedSnapshotWriter(w io.Writer, dataset string, columns []ColumnDef, chunkRows int) (*ChunkedSnapshotWriter, error) {
	if w == nil {
		return nil, errors.New("exportkit: nil snapshot writer")
	}
	if len(columns) == 0 {
		return nil, errors.New("exportkit: snapshot columns must not be empty")
	}
	if chunkRows <= 0 {
		chunkRows = DefaultSnapshotChunkRows
	}
	colsCopy := make([]ColumnDef, len(columns))
	copy(colsCopy, columns)
	return &ChunkedSnapshotWriter{
		w:         w,
		dataset:   dataset,
		columns:   colsCopy,
		chunkRows: chunkRows,
		chunks:    make([]SnapshotChunkMeta, 0),
	}, nil
}

// WriteRow 追加一行强类型单元格到当前快照块，满块时自动封存并落盘。
func (sw *ChunkedSnapshotWriter) WriteRow(cells []Cell) error {
	if sw == nil {
		return errors.New("exportkit: nil snapshot writer")
	}
	if sw.closed {
		return errors.New("exportkit: snapshot writer already closed")
	}
	if sw.err != nil {
		return sw.err
	}
	if len(cells) != len(sw.columns) {
		sw.err = fmt.Errorf("exportkit: row cell count %d does not match column count %d", len(cells), len(sw.columns))
		return sw.err
	}
	if sw.curRows == 0 {
		sw.buf.Reset()
		if sw.gz == nil {
			sw.gz = gzip.NewWriter(&sw.buf)
		} else {
			sw.gz.Reset(&sw.buf)
		}
		sw.enc = json.NewEncoder(sw.gz)
		sw.enc.SetEscapeHTML(false)
	}
	if err := sw.enc.Encode(cells); err != nil {
		sw.err = fmt.Errorf("exportkit: encode snapshot row: %w", err)
		return sw.err
	}
	sw.curRows++
	sw.totalRows++
	if sw.curRows >= int64(sw.chunkRows) {
		if err := sw.flushChunk(); err != nil {
			sw.err = err
			return err
		}
	}
	return nil
}

// Close 刷出剩余未满块并返回完整校验清单。
func (sw *ChunkedSnapshotWriter) Close() (SnapshotManifest, error) {
	if sw == nil {
		return SnapshotManifest{}, errors.New("exportkit: nil snapshot writer")
	}
	if sw.err != nil {
		sw.closed = true
		return SnapshotManifest{}, sw.err
	}
	if !sw.closed {
		if err := sw.flushChunk(); err != nil {
			sw.err = err
			sw.closed = true
			return SnapshotManifest{}, err
		}
		sw.closed = true
	}
	colsCopy := make([]ColumnDef, len(sw.columns))
	copy(colsCopy, sw.columns)
	chunksCopy := make([]SnapshotChunkMeta, len(sw.chunks))
	copy(chunksCopy, sw.chunks)
	return SnapshotManifest{
		Version:   SnapshotFormatVersion,
		Dataset:   sw.dataset,
		Columns:   colsCopy,
		TotalRows: sw.totalRows,
		Chunks:    chunksCopy,
	}, nil
}

func (sw *ChunkedSnapshotWriter) flushChunk() error {
	if sw.curRows == 0 {
		return nil
	}
	if err := sw.gz.Close(); err != nil {
		return fmt.Errorf("exportkit: close snapshot chunk gzip: %w", err)
	}
	payload := sw.buf.Bytes()
	payloadLen := len(payload)
	var hdr [4]byte
	if payloadLen > 0 && payloadLen <= maxSnapshotChunkBytes && payloadLen <= math.MaxUint32 {
		binary.BigEndian.PutUint32(hdr[:], uint32(payloadLen)) //nolint:gosec // G115: payloadLen 已校验处于 (0, maxSnapshotChunkBytes] <= math.MaxUint32
	} else {
		return fmt.Errorf("exportkit: snapshot chunk size %d out of bounds", payloadLen)
	}
	sum := sha256.Sum256(payload)
	if _, err := sw.w.Write(hdr[:]); err != nil {
		return fmt.Errorf("exportkit: write snapshot chunk header: %w", err)
	}
	if _, err := sw.w.Write(payload); err != nil {
		return fmt.Errorf("exportkit: write snapshot chunk payload: %w", err)
	}
	sw.chunks = append(sw.chunks, SnapshotChunkMeta{
		Index:     len(sw.chunks),
		Rows:      sw.curRows,
		SizeBytes: int64(payloadLen),
		SHA256:    hex.EncodeToString(sum[:]),
	})
	sw.curRows = 0
	return nil
}

// SnapshotReader 按块校验并逐行拉取分块快照内容，可直接对接 WriteCSV / WriteXLSX。
type SnapshotReader struct {
	r        io.Reader
	manifest SnapshotManifest

	chunkIdx      int
	curChunkRows  int64
	totalReadRows int64
	gz            *gzip.Reader
	lineReader    *bufio.Reader
	done          bool
	failed        error
}

// NewSnapshotReader 校验清单并创建分块快照流式读取器。
func NewSnapshotReader(r io.Reader, manifest SnapshotManifest) (*SnapshotReader, error) {
	if r == nil {
		return nil, fmt.Errorf("%w: nil reader", ErrSnapshotCorrupted)
	}
	if err := validateSnapshotManifest(manifest); err != nil {
		return nil, err
	}
	return &SnapshotReader{
		r:        r,
		manifest: manifest,
		chunkIdx: -1,
	}, nil
}

// NextRow 返回下一行已校验的强类型单元格；读完返回 (nil, false, nil)。
func (sr *SnapshotReader) NextRow() ([]Cell, bool, error) {
	if sr == nil {
		return nil, false, fmt.Errorf("%w: nil snapshot reader", ErrSnapshotCorrupted)
	}
	if sr.failed != nil {
		return nil, false, sr.failed
	}
	if sr.done {
		return nil, false, nil
	}

	for {
		if sr.lineReader == nil {
			hasNext, err := sr.openNextChunk()
			if err != nil {
				sr.failed = err
				return nil, false, err
			}
			if !hasNext {
				sr.done = true
				return nil, false, nil
			}
		}

		line, err := sr.lineReader.ReadBytes('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			sr.failed = fmt.Errorf("%w: read chunk %d: %v", ErrSnapshotCorrupted, sr.chunkIdx, err)
			return nil, false, sr.failed
		}
		if len(line) == 0 && errors.Is(err, io.EOF) {
			if closeErr := sr.closeCurrentChunk(); closeErr != nil {
				sr.failed = closeErr
				return nil, false, closeErr
			}
			continue
		}

		trimmed := bytes.TrimRight(line, "\r\n")
		var row []Cell
		if uErr := json.Unmarshal(trimmed, &row); uErr != nil {
			sr.failed = fmt.Errorf("%w: unmarshal chunk %d row: %v", ErrSnapshotCorrupted, sr.chunkIdx, uErr)
			return nil, false, sr.failed
		}
		if len(row) != len(sr.manifest.Columns) {
			sr.failed = fmt.Errorf("%w: chunk %d row cell count %d != columns %d", ErrSnapshotCorrupted, sr.chunkIdx, len(row), len(sr.manifest.Columns))
			return nil, false, sr.failed
		}
		sr.curChunkRows++
		sr.totalReadRows++
		expectedChunk := sr.manifest.Chunks[sr.chunkIdx]
		if sr.curChunkRows > expectedChunk.Rows || sr.totalReadRows > sr.manifest.TotalRows {
			sr.failed = fmt.Errorf("%w: chunk %d row count overflow", ErrSnapshotCorrupted, sr.chunkIdx)
			return nil, false, sr.failed
		}
		return row, true, nil
	}
}

// Close 释放当前块的 gzip 解压资源。
func (sr *SnapshotReader) Close() error {
	if sr == nil || sr.gz == nil {
		return nil
	}
	err := sr.gz.Close()
	sr.gz = nil
	sr.lineReader = nil
	return err
}

func (sr *SnapshotReader) openNextChunk() (bool, error) {
	sr.chunkIdx++
	if sr.chunkIdx >= len(sr.manifest.Chunks) {
		var trailing [1]byte
		n, err := sr.r.Read(trailing[:])
		if n > 0 || (err != nil && !errors.Is(err, io.EOF)) {
			return false, fmt.Errorf("%w: unexpected trailing bytes", ErrSnapshotCorrupted)
		}
		if sr.totalReadRows != sr.manifest.TotalRows {
			return false, fmt.Errorf("%w: total rows %d != manifest %d", ErrSnapshotCorrupted, sr.totalReadRows, sr.manifest.TotalRows)
		}
		return false, nil
	}

	meta := sr.manifest.Chunks[sr.chunkIdx]
	var hdr [4]byte
	if _, err := io.ReadFull(sr.r, hdr[:]); err != nil {
		return false, fmt.Errorf("%w: read chunk %d header: %v", ErrSnapshotCorrupted, meta.Index, err)
	}
	frameLen := int64(binary.BigEndian.Uint32(hdr[:]))
	if frameLen != meta.SizeBytes || frameLen <= 0 || frameLen > maxSnapshotChunkBytes {
		return false, fmt.Errorf("%w: chunk %d length %d != manifest %d", ErrSnapshotCorrupted, meta.Index, frameLen, meta.SizeBytes)
	}
	payload := make([]byte, frameLen)
	if _, err := io.ReadFull(sr.r, payload); err != nil {
		return false, fmt.Errorf("%w: read chunk %d payload: %v", ErrSnapshotCorrupted, meta.Index, err)
	}
	sum := sha256.Sum256(payload)
	if !strings.EqualFold(hex.EncodeToString(sum[:]), meta.SHA256) {
		return false, fmt.Errorf("%w: chunk %d sha256 mismatch", ErrSnapshotCorrupted, meta.Index)
	}
	gz, err := gzip.NewReader(bytes.NewReader(payload))
	if err != nil {
		return false, fmt.Errorf("%w: open chunk %d gzip: %v", ErrSnapshotCorrupted, meta.Index, err)
	}
	sr.gz = gz
	sr.lineReader = bufio.NewReaderSize(gz, 32*1024)
	sr.curChunkRows = 0
	return true, nil
}

func (sr *SnapshotReader) closeCurrentChunk() error {
	meta := sr.manifest.Chunks[sr.chunkIdx]
	gz := sr.gz
	sr.gz = nil
	sr.lineReader = nil
	if gz != nil {
		if err := gz.Close(); err != nil {
			return fmt.Errorf("%w: close chunk %d gzip: %v", ErrSnapshotCorrupted, meta.Index, err)
		}
	}
	if sr.curChunkRows != meta.Rows {
		return fmt.Errorf("%w: chunk %d rows %d != manifest %d", ErrSnapshotCorrupted, meta.Index, sr.curChunkRows, meta.Rows)
	}
	return nil
}

func validateSnapshotManifest(manifest SnapshotManifest) error {
	if manifest.Version != SnapshotFormatVersion {
		return fmt.Errorf("%w: unsupported version %d", ErrSnapshotCorrupted, manifest.Version)
	}
	if len(manifest.Columns) == 0 {
		return fmt.Errorf("%w: empty columns", ErrSnapshotCorrupted)
	}
	if manifest.TotalRows < 0 {
		return fmt.Errorf("%w: negative total rows", ErrSnapshotCorrupted)
	}
	var sumRows int64
	for i, chunk := range manifest.Chunks {
		if chunk.Index != i {
			return fmt.Errorf("%w: chunk index %d != expected %d", ErrSnapshotCorrupted, chunk.Index, i)
		}
		if chunk.Rows <= 0 {
			return fmt.Errorf("%w: chunk %d invalid row count %d", ErrSnapshotCorrupted, i, chunk.Rows)
		}
		if chunk.SizeBytes <= 0 || chunk.SizeBytes > maxSnapshotChunkBytes {
			return fmt.Errorf("%w: chunk %d invalid size %d", ErrSnapshotCorrupted, i, chunk.SizeBytes)
		}
		if len(chunk.SHA256) != 64 {
			return fmt.Errorf("%w: chunk %d invalid sha256 length", ErrSnapshotCorrupted, i)
		}
		sumRows += chunk.Rows
	}
	if sumRows != manifest.TotalRows {
		return fmt.Errorf("%w: chunk rows sum %d != total rows %d", ErrSnapshotCorrupted, sumRows, manifest.TotalRows)
	}
	return nil
}

// ReadSnapshotChunks 按清单顺序逐块核验 SHA-256 与总行数并回调每行强类型单元格。
// 任一字节篡改、截断、多余尾部或行数不符均立即返回 ErrSnapshotCorrupted。
func ReadSnapshotChunks(r io.Reader, manifest SnapshotManifest, onRow func(row []Cell) error) error {
	if onRow == nil {
		return errors.New("exportkit: nil snapshot row callback")
	}
	sr, err := NewSnapshotReader(r, manifest)
	if err != nil {
		return err
	}
	defer func() { _ = sr.Close() }()

	for {
		row, ok, err := sr.NextRow()
		if err != nil {
			return err
		}
		if !ok {
			return nil
		}
		if err := onRow(row); err != nil {
			return err
		}
	}
}
