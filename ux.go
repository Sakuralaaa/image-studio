package main

// v0.5.1 操作体验：取消任务、同配方重试、发送预览、参考图续期、批量删除、解码上限

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"net/http"
	"strings"
	"sync"
	"time"
)

// ---------- 取消任务 ----------

var jobCancels sync.Map // job id -> context.CancelFunc

func isActiveStatus(s string) bool { return s == "queued" || s == "running" }

func markCanceled(id int64, durMS int64) {
	_, _ = db.Exec(`UPDATE jobs SET status='canceled', error='已取消', finished_at=?, duration_ms=? WHERE id=? AND status IN ('queued','running')`, now(), durMS, id)
}

// cancelJob 让进行中的任务停下；返回 false 表示任务已结束
func cancelJob(id int64) bool {
	var st string
	if db.QueryRow(`SELECT status FROM jobs WHERE id=?`, id).Scan(&st) != nil || !isActiveStatus(st) {
		return false
	}
	if c, ok := jobCancels.Load(id); ok {
		c.(context.CancelFunc)()
	} else {
		markCanceled(id, 0) // 没有运行中的协程（不应发生），直接标记
	}
	return true
}

// POST /api/jobs/{id}/cancel
func handleJobCancel(w http.ResponseWriter, r *http.Request) {
	j, ok := ownedJob(r)
	if !ok {
		httpErr(w, 404, "任务不存在")
		return
	}
	if !cancelJob(j.ID) {
		httpErr(w, 409, "任务已经结束")
		return
	}
	// 等协程收尾（最多 2 秒），返回最新状态
	for i := 0; i < 40; i++ {
		var st string
		if db.QueryRow(`SELECT status FROM jobs WHERE id=?`, j.ID).Scan(&st) == nil && !isActiveStatus(st) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	j2, _ := loadJob(j.ID)
	sanitizeJob(cur(r), j2)
	writeJSON(w, j2)
}

// ---------- 同配方重试 / 再抽 ----------

type retryIn struct {
	ChannelID int64   `json:"channel_id"`
	Model     string  `json:"model"`
	Params    *Params `json:"params"`
}

// jobInFrom 用任务记录还原生成参数
func jobInFrom(j *JobOut) JobIn {
	in := JobIn{ChannelID: j.ChannelID, Model: j.Model, Prompt: j.Prompt, StyleID: j.StyleID, StyleRef: j.StyleRef}
	_ = json.Unmarshal(j.Params, &in.Params)
	_ = json.Unmarshal(j.Refs, &in.Refs)
	return in
}

// POST /api/jobs/{id}/retry {channel_id?, model?, params?}
// 以同一配方新建一个任务；原任务（包括失败的）保持不动
func handleJobRetry(w http.ResponseWriter, r *http.Request) {
	j, ok := ownedJob(r)
	if !ok {
		httpErr(w, 404, "任务不存在")
		return
	}
	var ov retryIn
	if r.ContentLength != 0 {
		if err := readJSON(r, &ov); err != nil {
			httpErr(w, 400, err.Error())
			return
		}
	}
	in := jobInFrom(j)
	if ov.ChannelID > 0 {
		in.ChannelID = ov.ChannelID
		in.Model = ov.Model
	} else if ov.Model != "" {
		in.Model = ov.Model
	}
	if ov.Params != nil {
		in.Params = *ov.Params
	}
	u := cur(r)
	// 原参考图已过期时说清楚，不偷偷少发
	for _, rid := range in.Refs {
		var x int64
		if db.QueryRow(`SELECT id FROM refs WHERE id=?`, rid).Scan(&x) != nil {
			httpErr(w, 400, "原参考图已过期清理，无法按原配方生成；可以用「拿来改」重新添加参考图")
			return
		}
	}
	id, err := createJob(u, in, "single", "", 0)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	out, _ := loadJob(id)
	sanitizeJob(u, out)
	writeJSON(w, out)
}

// ---------- 发送预览 ----------

// POST /api/jobs/preview：返回按当前渠道能力实际会发送的提示词
func handleJobPreview(w http.ResponseWriter, r *http.Request) {
	var in JobIn
	if err := readJSON(r, &in); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	u := cur(r)
	ch, in, err := prepareJob(u, in)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	nRefs := len(in.Refs)
	if in.styleFile != "" {
		nRefs++
	}
	plan := buildPlan(ch, in, nRefs > 0)
	out := map[string]any{"prompt": plan.Prompt, "refs": nRefs, "calls": plan.Calls, "edit": plan.Edit}
	if u.IsAdmin() {
		out["endpoint"] = plan.Endpoint
	}
	writeJSON(w, out)
}

// ---------- 参考图续期 ----------

func migrateV051() {
	addColumn("refs", "touched_at", "INTEGER NOT NULL DEFAULT 0")
}

func touchRefs(ids []int64) {
	t := now()
	for _, id := range ids {
		_, _ = db.Exec(`UPDATE refs SET touched_at=? WHERE id=?`, t, id)
	}
}

// POST /api/refs/touch {ids} → {missing:[...]}：输入框、风格审阅弹窗里仍在用的参考图续期，并告知哪些已失效
func handleRefTouch(w http.ResponseWriter, r *http.Request) {
	var in struct {
		IDs []int64 `json:"ids"`
	}
	if err := readJSON(r, &in); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	u := cur(r)
	missing := []int64{}
	var ok []int64
	for _, id := range in.IDs {
		var owner int64
		if db.QueryRow(`SELECT user_id FROM refs WHERE id=?`, id).Scan(&owner) != nil || (owner != u.ID && !u.IsAdmin()) {
			missing = append(missing, id)
			continue
		}
		ok = append(ok, id)
	}
	touchRefs(ok)
	writeJSON(w, map[string]any{"missing": missing})
}

type RefItem struct {
	ID  int64  `json:"id"`
	URL string `json:"url"`
}

// refItems 返回仍然存在的参考图（保持原顺序）
func refItems(ids []int64) []RefItem {
	out := []RefItem{}
	if len(ids) == 0 {
		return out
	}
	ph := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	rows, err := db.Query(`SELECT id,file FROM refs WHERE id IN (`+ph+`)`, args...)
	if err != nil {
		return out
	}
	got := map[int64]string{}
	for rows.Next() {
		var id int64
		var f string
		if rows.Scan(&id, &f) == nil {
			got[id] = f
		}
	}
	rows.Close()
	for _, id := range ids {
		if f, ok := got[id]; ok {
			out = append(out, RefItem{ID: id, URL: "/files/refs/" + f})
		}
	}
	return out
}

// ---------- 批量删除图片 ----------

// POST /api/images/delete {ids}
func handleImageBulkDelete(w http.ResponseWriter, r *http.Request) {
	var in struct {
		IDs []int64 `json:"ids"`
	}
	if err := readJSON(r, &in); err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	if len(in.IDs) > 500 {
		httpErr(w, 400, "一次最多删除 500 张")
		return
	}
	u := cur(r)
	n := 0
	for _, id := range in.IDs {
		var owner int64
		if db.QueryRow(`SELECT user_id FROM images WHERE id=?`, id).Scan(&owner) != nil || (owner != u.ID && !u.IsAdmin()) {
			continue
		}
		deleteImage(id)
		n++
	}
	writeJSON(w, map[string]any{"deleted": n})
}

// ---------- 解码上限 ----------

// 超过这个像素数的图片不在服务端解码（缩略图、取色、格式转换），避免一张超大图吃光内存
const maxDecodePixels = 50_000_000

var errTooLarge = errors.New("图片尺寸过大")

// decodeBounded 先读图片头确认尺寸，再完整解码
func decodeBounded(data []byte) (image.Image, string, error) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return nil, "", err
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || int64(cfg.Width)*int64(cfg.Height) > maxDecodePixels {
		return nil, "", errTooLarge
	}
	return image.Decode(bytes.NewReader(data))
}

// ---------- 额度重置时间 ----------

func quotaResetAt() int64 {
	t := time.Now().In(quotaLoc)
	next := time.Date(t.Year(), t.Month(), t.Day()+1, 0, 0, 0, 0, quotaLoc)
	return next.UnixMilli()
}

// refundReservation 任务没建成时退回预扣的额度
func refundReservation(uid int64, r reservation) {
	quotaMu.Lock()
	defer quotaMu.Unlock()
	if r.bonus > 0 {
		_, _ = db.Exec(`UPDATE users SET bonus=bonus+? WHERE id=?`, r.bonus, uid)
	}
	if r.daily > 0 && r.day != "" {
		_, _ = db.Exec(`UPDATE usage_daily SET used=MAX(0,used-?) WHERE user_id=? AND day=?`, r.daily, uid, r.day)
	}
}

func jobRefIDs(j *JobOut) []int64 {
	var ids []int64
	_ = json.Unmarshal(j.Refs, &ids)
	return ids
}
