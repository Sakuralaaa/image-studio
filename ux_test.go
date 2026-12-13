package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---------- 测试环境：临时数据目录 + 假上游 ----------

type tenv struct {
	srv      *httptest.Server
	upstream *httptest.Server
	admin    int64
	alice    int64
	bob      int64
	ch       int64 // 参考图上限 2
	noRef    int64 // 不支持参考图
}

var envOnce sync.Once
var testEnv *tenv

func smallPNG() []byte {
	img := image.NewRGBA(image.Rect(0, 0, 64, 48))
	for y := 0; y < 48; y++ {
		for x := 0; x < 64; x++ {
			img.Set(x, y, color.RGBA{uint8(x * 4), uint8(y * 5), 120, 255})
		}
	}
	var b bytes.Buffer
	_ = png.Encode(&b, img)
	return b.Bytes()
}

func setupEnv(t *testing.T) *tenv {
	t.Helper()
	envOnce.Do(func() {
		dir, err := os.MkdirTemp("", "studio-test-")
		if err != nil {
			panic(err)
		}
		dataDir = dir
		for _, d := range []string{"images", "thumbs", "refs", "styles", "market"} {
			_ = os.MkdirAll(filepath.Join(dir, d), 0o755)
		}
		adminPass = "admin-pass"
		if err := openDB(dir); err != nil {
			panic(err)
		}
		if err := marketInit(); err != nil {
			panic(err)
		}
		if err := migrateUsers(); err != nil {
			panic(err)
		}
		if err := migrateStyles(); err != nil {
			panic(err)
		}
		secret = []byte("test-secret")
		_ = setSetting("default_quota", "10")
		_ = setSetting("default_concurrent", "5")

		e := &tenv{}
		pngB64 := base64.StdEncoding.EncodeToString(smallPNG())
		e.upstream = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			switch {
			case bytes.Contains(body, []byte("block-model")):
				// 一直不返回，直到请求被取消
				<-r.Context().Done()
				return
			case bytes.Contains(body, []byte("fail-model")):
				w.WriteHeader(500)
				_, _ = w.Write([]byte(`{"error":{"message":"boom"}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, `{"data":[{"b64_json":%q}]}`, pngB64)
		}))
		caps := Caps{N: Cap{Mode: "native", Max: 4}, Refs: Cap{Mode: "multipart", Max: 2}, Size: Cap{Mode: "native", Values: []string{"1024x1024"}}}
		insCh := func(name string, models []string, c Caps) int64 {
			res, err := db.Exec(`INSERT INTO channels(name,base_url,api_key,api_type,models,caps,sort,created_at,hidden) VALUES(?,?,?,?,?,?,?,?,0)`,
				name, e.upstream.URL+"/v1", "", "images", mustJSON(models), mustJSON(c), 0, now())
			if err != nil {
				panic(err)
			}
			id, _ := res.LastInsertId()
			return id
		}
		e.ch = insCh("测试", []string{"ok-model", "block-model", "fail-model"}, caps)
		c2 := caps
		c2.Refs = Cap{Mode: "off"}
		e.noRef = insCh("无参考图", []string{"noref-model"}, c2)
		_ = db.QueryRow(`SELECT id FROM users WHERE role='admin'`).Scan(&e.admin)
		e.alice, _ = createUser("alice", "", "alice-pass", "user", 10, 0)
		e.bob, _ = createUser("bob", "", "bob-pass", "user", 10, 0)
		mux := http.NewServeMux()
		routes(mux)
		e.srv = httptest.NewServer(mux)
		testEnv = e
	})
	return testEnv
}

func (e *tenv) do(t *testing.T, uid int64, method, path string, body any) (int, map[string]any) {
	t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, e.srv.URL+path, rd)
	req.Header.Set("Content-Type", "application/json")
	u, _ := getUser(uid)
	req.AddCookie(&http.Cookie{Name: cookieName, Value: signToken(uid, u.TokenVer, time.Now().Add(time.Hour).Unix())})
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	out := map[string]any{}
	_ = json.Unmarshal(raw, &out)
	return res.StatusCode, out
}

func jobStatus(id int64) string {
	var st string
	_ = db.QueryRow(`SELECT status FROM jobs WHERE id=?`, id).Scan(&st)
	return st
}

func waitStatus(t *testing.T, id int64, want ...string) string {
	t.Helper()
	for i := 0; i < 200; i++ {
		st := jobStatus(id)
		for _, w := range want {
			if st == w {
				return st
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("job %d stuck in %s, want %v", id, jobStatus(id), want)
	return ""
}

func idOf(m map[string]any) int64 {
	f, _ := m["id"].(float64)
	return int64(f)
}

func newRef(t *testing.T, uid int64) int64 {
	id, _, err := storeRef(uid, smallPNG())
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// ---------- 取消任务 ----------

func TestCancelRunningJob(t *testing.T) {
	e := setupEnv(t)
	before := usedToday(e.alice)
	code, j := e.do(t, e.alice, "POST", "/api/jobs", map[string]any{"channel_id": e.ch, "model": "block-model", "prompt": "慢", "params": map[string]any{"n": 2}})
	if code != 200 {
		t.Fatalf("create: %d %v", code, j)
	}
	id := idOf(j)
	waitStatus(t, id, "running")
	if got := usedToday(e.alice); got != before+2 {
		t.Fatalf("quota reserved = %d, want %d", got, before+2)
	}
	// 别人不能取消
	if code, _ := e.do(t, e.bob, "POST", fmt.Sprintf("/api/jobs/%d/cancel", id), nil); code != 404 {
		t.Fatalf("bob cancel = %d, want 404", code)
	}
	code, out := e.do(t, e.alice, "POST", fmt.Sprintf("/api/jobs/%d/cancel", id), nil)
	if code != 200 || out["status"] != "canceled" {
		t.Fatalf("cancel: %d %v", code, out["status"])
	}
	// 张数退回
	for i := 0; i < 40 && usedToday(e.alice) != before; i++ {
		time.Sleep(25 * time.Millisecond)
	}
	if got := usedToday(e.alice); got != before {
		t.Fatalf("quota after cancel = %d, want %d", got, before)
	}
	// 已结束的任务再取消返回 409
	if code, _ := e.do(t, e.alice, "POST", fmt.Sprintf("/api/jobs/%d/cancel", id), nil); code != 409 {
		t.Fatalf("second cancel = %d, want 409", code)
	}
}

func TestCancelQueuedJob(t *testing.T) {
	e := setupEnv(t)
	// 占满并发槽，让新任务停在排队
	for i := 0; i < cap(genSem); i++ {
		genSem <- struct{}{}
	}
	release := func() {
		for i := 0; i < cap(genSem); i++ {
			<-genSem
		}
	}
	code, j := e.do(t, e.admin, "POST", "/api/jobs", map[string]any{"channel_id": e.ch, "model": "ok-model", "prompt": "排队"})
	if code != 200 {
		release()
		t.Fatalf("create: %d %v", code, j)
	}
	id := idOf(j)
	time.Sleep(50 * time.Millisecond)
	if st := jobStatus(id); st != "queued" {
		release()
		t.Fatalf("status = %s, want queued", st)
	}
	code, out := e.do(t, e.admin, "POST", fmt.Sprintf("/api/jobs/%d/cancel", id), nil)
	release()
	if code != 200 || out["status"] != "canceled" {
		t.Fatalf("cancel queued: %d %v", code, out["status"])
	}
}

// ---------- 重试不删除原任务 ----------

func TestRetryKeepsOriginalFailedJob(t *testing.T) {
	e := setupEnv(t)
	ref := newRef(t, e.alice)
	code, j := e.do(t, e.alice, "POST", "/api/jobs", map[string]any{"channel_id": e.ch, "model": "fail-model", "prompt": "会失败", "refs": []int64{ref}})
	if code != 200 {
		t.Fatalf("create: %d %v", code, j)
	}
	orig := idOf(j)
	waitStatus(t, orig, "failed")
	// 别人不能重试
	if code, _ := e.do(t, e.bob, "POST", fmt.Sprintf("/api/jobs/%d/retry", orig), map[string]any{}); code != 404 {
		t.Fatalf("bob retry = %d, want 404", code)
	}
	// 换模型重试
	code, nj := e.do(t, e.alice, "POST", fmt.Sprintf("/api/jobs/%d/retry", orig), map[string]any{"channel_id": e.ch, "model": "ok-model"})
	if code != 200 {
		t.Fatalf("retry: %d %v", code, nj)
	}
	nid := idOf(nj)
	if nid == orig || nj["model"] != "ok-model" || nj["prompt"] != "会失败" {
		t.Fatalf("retry job = %v", nj)
	}
	waitStatus(t, nid, "done")
	if st := jobStatus(orig); st != "failed" {
		t.Fatalf("original job status = %q, want it kept as failed", st)
	}
	var refs string
	_ = db.QueryRow(`SELECT refs FROM jobs WHERE id=?`, nid).Scan(&refs)
	if refs != fmt.Sprintf("[%d]", ref) {
		t.Fatalf("retry refs = %s", refs)
	}
	// 同配方再抽（不带覆盖）也保留原任务
	code, again := e.do(t, e.alice, "POST", fmt.Sprintf("/api/jobs/%d/retry", nid), nil)
	if code != 200 || idOf(again) == nid {
		t.Fatalf("again: %d %v", code, again)
	}
	waitStatus(t, idOf(again), "done")
	var n int
	_ = db.QueryRow(`SELECT COUNT(*) FROM images WHERE job_id=?`, nid).Scan(&n)
	if n != 1 {
		t.Fatalf("first retry lost its image: %d", n)
	}
}

func TestRetryReportsExpiredRefs(t *testing.T) {
	e := setupEnv(t)
	ref := newRef(t, e.alice)
	code, j := e.do(t, e.alice, "POST", "/api/jobs", map[string]any{"channel_id": e.ch, "model": "ok-model", "prompt": "参考图", "refs": []int64{ref}})
	if code != 200 {
		t.Fatalf("create: %d", code)
	}
	waitStatus(t, idOf(j), "done")
	_, _ = db.Exec(`DELETE FROM refs WHERE id=?`, ref)
	code, out := e.do(t, e.alice, "POST", fmt.Sprintf("/api/jobs/%d/retry", idOf(j)), nil)
	if code != 400 || !strings.Contains(fmt.Sprint(out["error"]), "过期") {
		t.Fatalf("expired refs: %d %v", code, out)
	}
}

// ---------- 参考图上限不再静默丢弃 ----------

func TestRefsOverLimitRejected(t *testing.T) {
	e := setupEnv(t)
	r1, r2, r3 := newRef(t, e.alice), newRef(t, e.alice), newRef(t, e.alice)
	code, out := e.do(t, e.alice, "POST", "/api/jobs", map[string]any{"channel_id": e.ch, "model": "ok-model", "prompt": "x", "refs": []int64{r1, r2, r3}})
	if code != 400 || !strings.Contains(fmt.Sprint(out["error"]), "最多 2 张") {
		t.Fatalf("over limit: %d %v", code, out)
	}
	code, out = e.do(t, e.alice, "POST", "/api/jobs", map[string]any{"channel_id": e.noRef, "model": "noref-model", "prompt": "x", "refs": []int64{r1}})
	if code != 400 || !strings.Contains(fmt.Sprint(out["error"]), "不支持参考图") {
		t.Fatalf("no-ref channel: %d %v", code, out)
	}
	// 别人的参考图不能用
	br := newRef(t, e.bob)
	if code, _ := e.do(t, e.alice, "POST", "/api/jobs", map[string]any{"channel_id": e.ch, "model": "ok-model", "prompt": "x", "refs": []int64{br}}); code != 400 {
		t.Fatalf("foreign ref accepted: %d", code)
	}
}

// ---------- 发送预览 ----------

func TestPreviewMatchesSentPrompt(t *testing.T) {
	e := setupEnv(t)
	caps := Caps{Aspect: Cap{Mode: "prompt", Values: []string{"16:9"}}, N: Cap{Mode: "native", Max: 1}, Refs: Cap{Mode: "multipart", Max: 2}}
	res, _ := db.Exec(`INSERT INTO channels(name,base_url,api_key,api_type,models,caps,sort,created_at,hidden) VALUES(?,?,?,?,?,?,?,?,0)`, "写进提示词", e.upstream.URL+"/v1", "", "images", mustJSON([]string{"aspect-model"}), mustJSON(caps), 0, now())
	cid, _ := res.LastInsertId()
	body := map[string]any{"channel_id": cid, "model": "aspect-model", "prompt": "海边的灯塔", "params": map[string]any{"aspect": "16:9"}}
	code, pv := e.do(t, e.alice, "POST", "/api/jobs/preview", body)
	if code != 200 || !strings.Contains(fmt.Sprint(pv["prompt"]), "画面比例 16:9") {
		t.Fatalf("preview: %d %v", code, pv)
	}
	if _, ok := pv["endpoint"]; ok {
		t.Fatal("endpoint leaked to normal user")
	}
	code, j := e.do(t, e.alice, "POST", "/api/jobs", body)
	if code != 200 {
		t.Fatalf("create: %d", code)
	}
	waitStatus(t, idOf(j), "done")
	var sent string
	_ = db.QueryRow(`SELECT sent_prompt FROM jobs WHERE id=?`, idOf(j)).Scan(&sent)
	if sent != pv["prompt"] {
		t.Fatalf("preview %q != sent %q", pv["prompt"], sent)
	}
}

// ---------- 参考图续期与批量删除的权限 ----------

func TestRefTouchAndBulkDeletePermissions(t *testing.T) {
	e := setupEnv(t)
	mine, theirs := newRef(t, e.alice), newRef(t, e.bob)
	_, _ = db.Exec(`UPDATE refs SET created_at=? WHERE id=?`, time.Now().Add(-72*time.Hour).UnixMilli(), mine)
	code, out := e.do(t, e.alice, "POST", "/api/refs/touch", map[string]any{"ids": []int64{mine, theirs, 999999}})
	if code != 200 {
		t.Fatalf("touch: %d", code)
	}
	miss := fmt.Sprint(out["missing"])
	if !strings.Contains(miss, fmt.Sprint(theirs)) || strings.Contains(miss, fmt.Sprintf("%d ", mine)) {
		t.Fatalf("missing = %v", miss)
	}
	var touched int64
	_ = db.QueryRow(`SELECT touched_at FROM refs WHERE id=?`, mine).Scan(&touched)
	if touched == 0 {
		t.Fatal("ref not touched")
	}
	var bt int64
	_ = db.QueryRow(`SELECT touched_at FROM refs WHERE id=?`, theirs).Scan(&bt)
	if bt != 0 {
		t.Fatal("touched another user's ref")
	}
	// 清理：创建 3 天前但刚续期的不删
	_ = setSetting("retention_hours", "24")
	cleanupOnce()
	_ = setSetting("retention_hours", "0")
	var n int
	_ = db.QueryRow(`SELECT COUNT(*) FROM refs WHERE id=?`, mine).Scan(&n)
	if n != 1 {
		t.Fatal("touched ref was cleaned up")
	}

	// 批量删除只删自己的
	code, j := e.do(t, e.bob, "POST", "/api/jobs", map[string]any{"channel_id": e.ch, "model": "ok-model", "prompt": "bob 的图"})
	if code != 200 {
		t.Fatalf("bob create %d", code)
	}
	waitStatus(t, idOf(j), "done")
	var img int64
	_ = db.QueryRow(`SELECT id FROM images WHERE job_id=?`, idOf(j)).Scan(&img)
	code, out = e.do(t, e.alice, "POST", "/api/images/delete", map[string]any{"ids": []int64{img}})
	if code != 200 || out["deleted"].(float64) != 0 {
		t.Fatalf("alice deleted bob's image: %v", out)
	}
	code, out = e.do(t, e.bob, "POST", "/api/images/delete", map[string]any{"ids": []int64{img}})
	if code != 200 || out["deleted"].(float64) != 1 {
		t.Fatalf("bob delete: %v", out)
	}
}

// ---------- 缩略图解码上限 ----------

// hugePNG 只有文件头声明的超大尺寸，没有真实像素：完整解码会尝试分配几十 GB
func hugePNG(w, h uint32) []byte {
	var b bytes.Buffer
	b.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	chunk := func(typ string, data []byte) {
		_ = binary.Write(&b, binary.BigEndian, uint32(len(data)))
		b.WriteString(typ)
		b.Write(data)
		crc := crc32.NewIEEE()
		crc.Write([]byte(typ))
		crc.Write(data)
		_ = binary.Write(&b, binary.BigEndian, crc.Sum32())
	}
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:], w)
	binary.BigEndian.PutUint32(ihdr[4:], h)
	ihdr[8], ihdr[9] = 8, 6 // 8 bit RGBA
	chunk("IHDR", ihdr)
	chunk("IDAT", []byte{0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01})
	chunk("IEND", nil)
	return b.Bytes()
}

func TestThumbnailDecodeCap(t *testing.T) {
	setupEnv(t)
	data := hugePNG(60000, 60000)
	if cfg, _, err := image.DecodeConfig(bytes.NewReader(data)); err != nil || cfg.Width != 60000 {
		t.Fatalf("fixture header broken: %v %v", cfg, err)
	}
	start := time.Now()
	if _, err := makeThumb(data, "huge"); !errors.Is(err, errTooLarge) {
		t.Fatalf("makeThumb err = %v, want errTooLarge", err)
	}
	if _, _, _, err := convertRef(data); !errors.Is(err, errTooLarge) {
		t.Fatalf("convertRef err = %v, want errTooLarge", err)
	}
	if _, _, err := saveStyleImage(data); err == nil {
		t.Fatal("saveStyleImage accepted a huge image")
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("guard too slow: %s", time.Since(start))
	}
	// 正常图片照常出缩略图
	if name, err := makeThumb(smallPNG(), "small"); err != nil || name == "" {
		t.Fatalf("small thumb: %q %v", name, err)
	}
	// 保存超大图：原图照存，只是不生成缩略图
	res, _ := db.Exec(`INSERT INTO jobs(kind,channel_id,model,prompt,status,created_at,user_id) VALUES('single',1,'m','p','done',?,1)`, now())
	jid, _ := res.LastInsertId()
	if err := saveImage(jid, data); err != nil {
		t.Fatalf("saveImage huge: %v", err)
	}
	var thumb string
	_ = db.QueryRow(`SELECT thumb FROM images WHERE job_id=?`, jid).Scan(&thumb)
	if thumb != "" {
		t.Fatalf("thumb generated for huge image: %s", thumb)
	}
}

func TestQuotaResetAt(t *testing.T) {
	r := quotaResetAt()
	d := time.Until(time.UnixMilli(r))
	if d <= 0 || d > 24*time.Hour+time.Minute {
		t.Fatalf("reset in %s", d)
	}
	if tm := time.UnixMilli(r).In(quotaLoc); tm.Hour() != 0 || tm.Minute() != 0 {
		t.Fatalf("reset not at midnight: %s", tm)
	}
}
