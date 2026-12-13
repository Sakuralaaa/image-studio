package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/gen2brain/webp"
)

// ---------- 风格库 ----------

const styleSchema = `
CREATE TABLE IF NOT EXISTS styles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  subcategory TEXT NOT NULL DEFAULT '',
  style_prompt TEXT NOT NULL DEFAULT '',
  palette TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT '',
  thumb TEXT NOT NULL DEFAULT '',
  use_count INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS styles_user ON styles(user_id);
`

func addColumn(table, col, def string) {
	var n int
	_ = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info(?) WHERE name=?`, table, col).Scan(&n)
	if n == 0 {
		if _, err := db.Exec(fmt.Sprintf(`ALTER TABLE %s ADD COLUMN %s %s`, table, col, def)); err != nil {
			fmt.Fprintf(os.Stderr, "迁移 %s.%s 失败：%v\n", table, col, err)
		}
	}
}

func migrateStyles() error {
	if _, err := db.Exec(styleSchema); err != nil {
		return fmt.Errorf("styles schema: %w", err)
	}
	addColumn("jobs", "style_id", "INTEGER NOT NULL DEFAULT 0")
	addColumn("jobs", "style_name", "TEXT NOT NULL DEFAULT ''")
	addColumn("jobs", "style_ref", "INTEGER NOT NULL DEFAULT 0")
	migrateV051()
	return nil
}

type Style struct {
	ID          int64          `json:"id"`
	Name        string         `json:"name"`
	Category    string         `json:"category"`
	Subcategory string         `json:"subcategory"`
	StylePrompt string         `json:"style_prompt"`
	Palette     []PaletteColor `json:"palette"`
	Source      string         `json:"source,omitempty"` // 源图地址
	Thumb       string         `json:"thumb,omitempty"`
	UseCount    int            `json:"use_count"`
	Pinned      bool           `json:"pinned"`
	CreatedAt   int64          `json:"created_at"`
	UpdatedAt   int64          `json:"updated_at"`
	UserID      int64          `json:"-"`
	srcFile     string
}

const styleCols = `id,name,category,subcategory,style_prompt,palette,source,thumb,use_count,pinned,created_at,updated_at,user_id`

func scanStyle(sc interface{ Scan(...any) error }) (*Style, error) {
	var s Style
	var pal string
	var pin int
	if err := sc.Scan(&s.ID, &s.Name, &s.Category, &s.Subcategory, &s.StylePrompt, &pal, &s.Source, &s.Thumb, &s.UseCount, &pin, &s.CreatedAt, &s.UpdatedAt, &s.UserID); err != nil {
		return nil, err
	}
	s.Pinned = pin == 1
	_ = json.Unmarshal([]byte(pal), &s.Palette)
	if s.Palette == nil {
		s.Palette = []PaletteColor{}
	}
	s.srcFile = s.Source
	if s.Source != "" {
		s.Source = "/files/styles/" + s.Source
	}
	if s.Thumb != "" {
		s.Thumb = "/files/styles/" + s.Thumb
	} else {
		s.Thumb = s.Source
	}
	return &s, nil
}

// getStyle 只返回属于 uid 的风格
func getStyle(uid, id int64) (*Style, error) {
	return scanStyle(db.QueryRow(`SELECT `+styleCols+` FROM styles WHERE id=? AND user_id=?`, id, uid))
}

func listStyles(uid int64) ([]*Style, error) {
	rows, err := db.Query(`SELECT `+styleCols+` FROM styles WHERE user_id=? ORDER BY pinned DESC, use_count DESC, updated_at DESC`, uid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Style{}
	for rows.Next() {
		s, err := scanStyle(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, nil
}

func handleStyleList(w http.ResponseWriter, r *http.Request) {
	ss, err := listStyles(cur(r).ID)
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, ss)
}

// cleanPalette 规范 hex、去重、限制 12 个，角色不在列表里则清空
func cleanPalette(in []PaletteColor) []PaletteColor {
	out := []PaletteColor{}
	seen := map[string]bool{}
	for _, c := range in {
		h := normHex(c.Hex)
		if h == "" || seen[h] {
			continue
		}
		seen[h] = true
		role := strings.TrimSpace(c.Role)
		if !validRole(role) {
			role = ""
		}
		out = append(out, PaletteColor{Hex: h, Role: role, Name: truncRunes(strings.TrimSpace(c.Name), 12), Share: c.Share})
		if len(out) >= 12 {
			break
		}
	}
	return out
}

func truncRunes(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

type styleIn struct {
	Name        string         `json:"name"`
	Category    string         `json:"category"`
	Subcategory string         `json:"subcategory"`
	StylePrompt string         `json:"style_prompt"`
	Palette     []PaletteColor `json:"palette"`
	Pinned      *bool          `json:"pinned"`
	RefID       int64          `json:"ref_id"` // 新建：来源参考图（提取时得到）
	Thumb       string         `json:"thumb"`  // 导入：data URL
}

func (in *styleIn) clean() {
	in.Name = truncRunes(strings.TrimSpace(in.Name), 24)
	in.Category = truncRunes(strings.TrimSpace(in.Category), 16)
	in.Subcategory = truncRunes(strings.TrimSpace(in.Subcategory), 16)
	in.StylePrompt = truncRunes(strings.TrimSpace(in.StylePrompt), 600)
	in.Palette = cleanPalette(in.Palette)
	if in.Name == "" {
		in.Name = "风格 " + time.Now().Format("0102-1504")
	}
}

// saveStyleImage 保存源图（最长边 1536）和缩略图（最长边 360 webp），返回文件名
func saveStyleImage(data []byte) (src, thumb string, err error) {
	img, _, err := decodeBounded(data)
	if err != nil {
		return "", "", errors.New("图片无法解码")
	}
	name := randName()
	big := downscale(img, 1536)
	var buf bytes.Buffer
	if hasAlpha(img) {
		err = png.Encode(&buf, big)
		src = name + ".png"
	} else {
		err = jpeg.Encode(&buf, big, &jpeg.Options{Quality: 90})
		src = name + ".jpg"
	}
	if err != nil {
		return "", "", err
	}
	dir := filepath.Join(dataDir, "styles")
	if err = os.WriteFile(filepath.Join(dir, src), buf.Bytes(), 0o644); err != nil {
		return "", "", err
	}
	buf.Reset()
	small := downscale(img, 360)
	thumb = name + "-t.webp"
	if e := webp.Encode(&buf, small, webp.Options{Quality: 80}); e != nil {
		buf.Reset()
		thumb = name + "-t.jpg"
		if e2 := jpeg.Encode(&buf, small, &jpeg.Options{Quality: 84}); e2 != nil {
			return src, "", nil
		}
	}
	if os.WriteFile(filepath.Join(dir, thumb), buf.Bytes(), 0o644) != nil {
		thumb = ""
	}
	return src, thumb, nil
}

func ownedRefData(u *User, id int64) ([]byte, error) {
	var file string
	var owner int64
	if err := db.QueryRow(`SELECT file,user_id FROM refs WHERE id=?`, id).Scan(&file, &owner); err != nil || (owner != u.ID && !u.IsAdmin()) {
		return nil, errors.New("源图已失效，请重新提取")
	}
	data, err := os.ReadFile(filepath.Join(dataDir, "refs", file))
	if err != nil {
		return nil, errors.New("源图已失效，请重新提取")
	}
	return data, nil
}

func insertStyle(u *User, in styleIn, src, thumb string) (int64, error) {
	t := now()
	pin := false
	if in.Pinned != nil {
		pin = *in.Pinned
	}
	res, err := db.Exec(`INSERT INTO styles(user_id,name,category,subcategory,style_prompt,palette,source,thumb,pinned,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		u.ID, in.Name, in.Category, in.Subcategory, in.StylePrompt, mustJSON(in.Palette), src, thumb, b2i(pin), t, t)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func handleStyleCreate(w http.ResponseWriter, r *http.Request) {
	var in styleIn
	if err := readJSON(r, &in); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	in.clean()
	u := cur(r)
	src, thumb := "", ""
	if in.RefID > 0 {
		data, err := ownedRefData(u, in.RefID)
		if err != nil {
			httpErr(w, 400, err.Error())
			return
		}
		if src, thumb, err = saveStyleImage(data); err != nil {
			httpErr(w, 400, err.Error())
			return
		}
	}
	id, err := insertStyle(u, in, src, thumb)
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	s, _ := getStyle(u.ID, id)
	writeJSON(w, s)
}

func handleStyleUpdate(w http.ResponseWriter, r *http.Request) {
	u := cur(r)
	old, err := getStyle(u.ID, pathID(r))
	if err != nil {
		httpErr(w, 404, "风格不存在")
		return
	}
	var in styleIn
	if err := readJSON(r, &in); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	in.clean()
	pin := old.Pinned
	if in.Pinned != nil {
		pin = *in.Pinned
	}
	_, err = db.Exec(`UPDATE styles SET name=?,category=?,subcategory=?,style_prompt=?,palette=?,pinned=?,updated_at=? WHERE id=? AND user_id=?`,
		in.Name, in.Category, in.Subcategory, in.StylePrompt, mustJSON(in.Palette), b2i(pin), now(), old.ID, u.ID)
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	s, _ := getStyle(u.ID, old.ID)
	writeJSON(w, s)
}

// PATCH /api/styles/{id} {pinned}
func handleStylePatch(w http.ResponseWriter, r *http.Request) {
	u := cur(r)
	var in struct {
		Pinned *bool `json:"pinned"`
	}
	if err := readJSON(r, &in); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	if in.Pinned != nil {
		_, _ = db.Exec(`UPDATE styles SET pinned=? WHERE id=? AND user_id=?`, b2i(*in.Pinned), pathID(r), u.ID)
	}
	s, err := getStyle(u.ID, pathID(r))
	if err != nil {
		httpErr(w, 404, "风格不存在")
		return
	}
	writeJSON(w, s)
}

func handleStyleDelete(w http.ResponseWriter, r *http.Request) {
	u := cur(r)
	s, err := getStyle(u.ID, pathID(r))
	if err != nil {
		writeJSON(w, map[string]any{"ok": true})
		return
	}
	for _, f := range []string{s.srcFile, strings.TrimPrefix(s.Thumb, "/files/styles/")} {
		if f != "" {
			_ = os.Remove(filepath.Join(dataDir, "styles", filepath.Base(f)))
		}
	}
	_, _ = db.Exec(`DELETE FROM styles WHERE id=? AND user_id=?`, s.ID, u.ID)
	writeJSON(w, map[string]any{"ok": true})
}

// ---------- 导入导出 ----------

func handleStyleExport(w http.ResponseWriter, r *http.Request) {
	ss, err := listStyles(cur(r).ID)
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	type exp struct {
		Name        string         `json:"name"`
		Category    string         `json:"category"`
		Subcategory string         `json:"subcategory"`
		StylePrompt string         `json:"style_prompt"`
		Palette     []PaletteColor `json:"palette"`
		Pinned      bool           `json:"pinned"`
		Thumb       string         `json:"thumb,omitempty"` // 缩略图 data URL
	}
	out := []exp{}
	for _, s := range ss {
		e := exp{Name: s.Name, Category: s.Category, Subcategory: s.Subcategory, StylePrompt: s.StylePrompt, Palette: s.Palette, Pinned: s.Pinned}
		if t := strings.TrimPrefix(s.Thumb, "/files/styles/"); t != "" {
			if data, err := os.ReadFile(filepath.Join(dataDir, "styles", filepath.Base(t))); err == nil {
				_, mime := sniffFormat(data)
				if mime == "" {
					mime = "image/jpeg"
				}
				e.Thumb = "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data)
			}
		}
		out = append(out, e)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="styles-`+time.Now().Format("20060102")+`.json"`)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(map[string]any{"app": "image-studio", "kind": "styles", "version": 1, "styles": out})
}

func handleStyleImport(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Styles []styleIn `json:"styles"`
	}
	if err := readJSON(r, &in); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	u := cur(r)
	existing, _ := listStyles(u.ID)
	have := map[string]bool{}
	key := func(name, prompt string) string { return name + "\x00" + prompt }
	for _, s := range existing {
		have[key(s.Name, s.StylePrompt)] = true
	}
	added := 0
	for _, s := range in.Styles {
		s.RefID = 0
		s.clean()
		if have[key(s.Name, s.StylePrompt)] {
			continue
		}
		src, thumb := "", ""
		if strings.HasPrefix(s.Thumb, "data:") {
			if i := strings.Index(s.Thumb, ","); i > 0 {
				if data, err := decodeB64(s.Thumb[i+1:]); err == nil {
					src, thumb, _ = saveStyleImage(data)
				}
			}
		}
		if _, err := insertStyle(u, s, src, thumb); err == nil {
			added++
			have[key(s.Name, s.StylePrompt)] = true
		}
	}
	writeJSON(w, map[string]any{"added": added, "skipped": len(in.Styles) - added})
}

// ---------- 提取 ----------

// storeRef 把图片存为当前用户的参考图（非常见格式转成 PNG / JPEG）
func storeRef(uid int64, data []byte) (int64, string, error) {
	ext, mime := sniffFormat(data)
	if ext == "" {
		var err error
		data, ext, mime, err = convertRef(data)
		if err != nil {
			return 0, "", errors.New("无法识别这张图片，支持 PNG、JPEG、WEBP、GIF、HEIC、AVIF、BMP、TIFF")
		}
	}
	file := randName() + "." + ext
	if err := os.WriteFile(filepath.Join(dataDir, "refs", file), data, 0o644); err != nil {
		return 0, "", err
	}
	res, err := db.Exec(`INSERT INTO refs(file,mime,created_at,user_id) VALUES(?,?,?,?)`, file, mime, now(), uid)
	if err != nil {
		return 0, "", err
	}
	id, _ := res.LastInsertId()
	return id, "/files/refs/" + file, nil
}

type StyleDraft struct {
	RefID         int64          `json:"ref_id"`
	SourceURL     string         `json:"source_url"`
	Measured      []PaletteColor `json:"measured"`
	Palette       []PaletteColor `json:"palette"`
	Name          string         `json:"name"`
	Category      string         `json:"category"`
	Subcategory   string         `json:"subcategory"`
	StylePrompt   string         `json:"style_prompt"`
	Analyzed      bool           `json:"analyzed"`
	Configured    bool           `json:"configured"`
	AnalysisError string         `json:"analysis_error,omitempty"`
}

// POST /api/styles/extract：multipart file，或 JSON {ref_id} / {image_id}
func handleStyleExtract(w http.ResponseWriter, r *http.Request) {
	u := cur(r)
	var data []byte
	var refID int64
	var refURL string
	var err error
	if strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/") {
		r.Body = http.MaxBytesReader(w, r.Body, 40<<20)
		f, _, ferr := r.FormFile("file")
		if ferr != nil {
			httpErr(w, 400, "请选择图片")
			return
		}
		data, err = io.ReadAll(f)
		f.Close()
		if err != nil {
			httpErr(w, 400, "读取失败，图片可能超过 40MB")
			return
		}
		if refID, refURL, err = storeRef(u.ID, data); err != nil {
			httpErr(w, 400, err.Error())
			return
		}
	} else {
		var in struct {
			RefID   int64 `json:"ref_id"`
			ImageID int64 `json:"image_id"`
		}
		if err := readJSON(r, &in); err != nil {
			httpErr(w, 400, err.Error())
			return
		}
		switch {
		case in.ImageID > 0:
			im, gerr := getImage(in.ImageID)
			if gerr != nil || (!u.IsAdmin() && im.UserID != u.ID) {
				httpErr(w, 404, "图片不存在")
				return
			}
			if data, err = os.ReadFile(filepath.Join(dataDir, "images", filepath.Base(im.URL))); err != nil {
				httpErr(w, 404, "原图已被清理")
				return
			}
			if refID, refURL, err = storeRef(u.ID, data); err != nil {
				httpErr(w, 400, err.Error())
				return
			}
		case in.RefID > 0:
			if data, err = ownedRefData(u, in.RefID); err != nil {
				httpErr(w, 404, err.Error())
				return
			}
			refID = in.RefID
			var file string
			_ = db.QueryRow(`SELECT file FROM refs WHERE id=?`, refID).Scan(&file)
			refURL = "/files/refs/" + file
		default:
			httpErr(w, 400, "缺少图片")
			return
		}
	}
	img, _, err := decodeBounded(data)
	if errors.Is(err, errTooLarge) {
		httpErr(w, 400, "图片尺寸过大（超过 5000 万像素），请缩小后再提取")
		return
	}
	if err != nil {
		httpErr(w, 400, "图片无法解码")
		return
	}
	if refID > 0 {
		touchRefs([]int64{refID}) // 审阅期间源图不能被清理
	}
	measured := extractPalette(img)
	draft := &StyleDraft{RefID: refID, SourceURL: refURL, Measured: measured, Palette: measured}
	ch, model := styleAnalyzer()
	draft.Configured = ch != nil
	if ch != nil {
		ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
		defer cancel()
		res, aerr := analyzeStyle(ctx, ch, model, img, measured)
		if aerr != nil {
			draft.AnalysisError = aerr.Error()
			if !u.IsAdmin() {
				draft.AnalysisError = scrubForUser(draft.AnalysisError)
			}
		} else {
			draft.Analyzed = true
			draft.Name, draft.Category, draft.Subcategory, draft.StylePrompt = res.Name, res.Category, res.Subcategory, res.StylePrompt
			draft.Palette = mergePalette(measured, res.Palette)
		}
	}
	writeJSON(w, draft)
}

// styleAnalyzer 设置里选的风格分析渠道和模型；未配置返回 nil
func styleAnalyzer() (*Channel, string) {
	id, _ := strconv.ParseInt(getSetting("style_channel_id", "0"), 10, 64)
	model := getSetting("style_model", "")
	if id <= 0 || model == "" {
		return nil, ""
	}
	ch, err := getChannel(id)
	if err != nil {
		return nil, ""
	}
	return ch, model
}

type styleAnalysis struct {
	Name        string         `json:"name"`
	Category    string         `json:"category"`
	Subcategory string         `json:"subcategory"`
	StylePrompt string         `json:"style_prompt"`
	Palette     []PaletteColor `json:"palette"`
}

const styleSystemPrompt = `你是资深的视觉风格分析师。你只分析图片的「风格」，不描述画面里的具体内容（人物身份、物体、场景、动作、文字都不要写）。
严格只输出一个 JSON 对象，不要任何解释，不要 Markdown。格式：
{"name":"4–8 个汉字的风格名","category":"大类，如 摄影/插画/3D/动漫/绘画/设计","subcategory":"细分，如 胶片/水彩/赛博朋克","style_prompt":"60–120 字的中文风格提示词，只写画风、渲染方式、光影、材质质感、调色、景深与镜头感、氛围，可直接拼接在任何主体描述之后","palette":[{"hex":"#RRGGBB","role":"主色|辅助色|暗部|高光|肤色|环境反射|点缀","name":"2–4 字颜色名，如 冷银白"}]}
palette 规则：hex 只能从我给出的实测色中选，必须原样照抄，不能修改或新增；可以省略不重要或重复的颜色（视为合并）；按重要性排序；role 只能取上面列出的值之一。`

// analyzeStyle 把图片和实测色卡发给对话模型，要求返回严格 JSON
func analyzeStyle(ctx context.Context, ch *Channel, model string, img image.Image, measured []PaletteColor) (*styleAnalysis, error) {
	small := downscale(img, 768)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, small, &jpeg.Options{Quality: 85}); err != nil {
		return nil, err
	}
	lines := []string{}
	for _, c := range measured {
		lines = append(lines, fmt.Sprintf("%s（面积 %d%%）", c.Hex, int(math.Round(c.Share*100))))
	}
	text := "实测色卡（palette 候选，按面积排序）：\n" + strings.Join(lines, "\n") + "\n\n请分析这张图的风格并按要求输出 JSON。"
	body := map[string]any{
		"model": model,
		"messages": []any{
			map[string]any{"role": "system", "content": styleSystemPrompt},
			map[string]any{"role": "user", "content": []any{
				map[string]any{"type": "text", "text": text},
				map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())}},
			}},
		},
		"temperature": 0.2,
		"stream":      false,
	}
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, "POST", apiURL(ch.BaseURL, "/chat/completions"), bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if ch.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+ch.APIKey)
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
			return nil, errors.New("风格分析超时（90 秒）")
		}
		return nil, errors.New("风格分析请求失败：" + shortErr(err))
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("风格分析失败，上游返回 %d：%s", resp.StatusCode, upstreamMsg(raw))
	}
	content := chatText(raw)
	if strings.TrimSpace(content) == "" {
		return nil, errors.New("风格分析模型没有返回内容")
	}
	return parseStyleJSON(content)
}

// chatText 取对话补全返回的文本内容（字符串或分段数组）
func chatText(raw []byte) string {
	var r struct {
		Choices []struct {
			Message struct {
				Content any `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if json.Unmarshal(raw, &r) != nil || len(r.Choices) == 0 {
		return ""
	}
	switch v := r.Choices[0].Message.Content.(type) {
	case string:
		return v
	case []any:
		s := ""
		for _, p := range v {
			if m, ok := p.(map[string]any); ok {
				if t, ok := m["text"].(string); ok {
					s += t
				}
			}
		}
		return s
	}
	return ""
}

// parseStyleJSON 容错解析：去掉代码围栏、截取第一个 { 到最后一个 }
func parseStyleJSON(s string) (*styleAnalysis, error) {
	s = strings.TrimSpace(s)
	if i := strings.Index(s, "```"); i >= 0 {
		rest := s[i+3:]
		if nl := strings.Index(rest, "\n"); nl >= 0 {
			rest = rest[nl+1:]
		}
		if j := strings.Index(rest, "```"); j >= 0 {
			rest = rest[:j]
		}
		s = rest
	}
	a, b := strings.Index(s, "{"), strings.LastIndex(s, "}")
	if a < 0 || b <= a {
		return nil, errors.New("风格分析模型返回的不是 JSON")
	}
	var out styleAnalysis
	// 角色/名称字段偶尔会是别的类型，先宽松解析 palette
	var loose struct {
		Name        any              `json:"name"`
		Category    any              `json:"category"`
		Subcategory any              `json:"subcategory"`
		StylePrompt any              `json:"style_prompt"`
		Palette     []map[string]any `json:"palette"`
	}
	if err := json.Unmarshal([]byte(s[a:b+1]), &loose); err != nil {
		return nil, errors.New("风格分析模型返回的 JSON 无法解析：" + shortErr(err))
	}
	str := func(v any) string {
		if x, ok := v.(string); ok {
			return strings.TrimSpace(x)
		}
		return ""
	}
	out.Name = truncRunes(str(loose.Name), 24)
	out.Category = truncRunes(str(loose.Category), 16)
	out.Subcategory = truncRunes(str(loose.Subcategory), 16)
	out.StylePrompt = truncRunes(str(loose.StylePrompt), 600)
	for _, p := range loose.Palette {
		out.Palette = append(out.Palette, PaletteColor{Hex: str(p["hex"]), Role: str(p["role"]), Name: str(p["name"])})
	}
	if out.Name == "" && out.StylePrompt == "" && len(out.Palette) == 0 {
		return nil, errors.New("风格分析模型返回的 JSON 缺少字段")
	}
	return &out, nil
}

// mergePalette hex 以实测为准：模型给的颜色吸附到最近的实测色（ΔE<12），只采用其角色与名称；
// 模型没提到的实测色视为被合并；一个都对不上时退回实测色卡与默认角色。
func mergePalette(measured, labeled []PaletteColor) []PaletteColor {
	if len(measured) == 0 {
		return []PaletteColor{}
	}
	ms := make([]lab, len(measured))
	for i, c := range measured {
		r, g, b, _ := hexRGB(c.Hex)
		ms[i] = rgbToLab(r, g, b)
	}
	used := map[int]bool{}
	out := []PaletteColor{}
	for _, l := range labeled {
		r, g, b, ok := hexRGB(l.Hex)
		if !ok {
			continue
		}
		x := rgbToLab(r, g, b)
		best, bd := -1, math.MaxFloat64
		for i := range ms {
			if used[i] {
				continue
			}
			if d := deltaE(x, ms[i]); d < bd {
				best, bd = i, d
			}
		}
		if best < 0 || bd >= 12 {
			continue
		}
		used[best] = true
		c := measured[best]
		if role := strings.TrimSpace(l.Role); validRole(role) {
			c.Role = role
		}
		if n := truncRunes(strings.TrimSpace(l.Name), 12); n != "" {
			c.Name = n
		}
		out = append(out, c)
	}
	if len(out) == 0 {
		return measured
	}
	return out
}

// styleForJob 生成时取风格：返回追加文字、风格名、源图文件
func styleForJob(u *User, id int64) (block, name, srcFile string, err error) {
	s, err := getStyle(u.ID, id)
	if err != nil {
		return "", "", "", errors.New("风格不存在，可能已被删除")
	}
	_, _ = db.Exec(`UPDATE styles SET use_count=use_count+1 WHERE id=?`, s.ID)
	return styleBlock(s.StylePrompt, s.Palette), s.Name, s.srcFile, nil
}
