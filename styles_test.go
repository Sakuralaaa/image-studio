package main

import (
	"image"
	"image/color"
	"reflect"
	"strings"
	"testing"
)

// 四块纯色：面积 40% / 30% / 20% / 10%
func blocks() image.Image {
	img := image.NewRGBA(image.Rect(0, 0, 100, 100))
	fill := func(x0, x1 int, c color.RGBA) {
		for y := 0; y < 100; y++ {
			for x := x0; x < x1; x++ {
				img.Set(x, y, c)
			}
		}
	}
	fill(0, 40, color.RGBA{0xC5, 0xD0, 0xD2, 255})
	fill(40, 70, color.RGBA{0x71, 0x8B, 0x99, 255})
	fill(70, 90, color.RGBA{0x1A, 0x22, 0x2C, 255})
	fill(90, 100, color.RGBA{0xE0, 0x6A, 0x3B, 255})
	return img
}

func TestExtractPaletteBlocks(t *testing.T) {
	p := extractPalette(blocks())
	if len(p) != 4 {
		t.Fatalf("want 4 colors for 4 flat blocks, got %d: %+v", len(p), p)
	}
	want := []string{"#C5D0D2", "#718B99", "#1A222C", "#E06A3B"}
	for i, w := range want {
		if p[i].Hex != w {
			t.Errorf("color %d = %s, want %s", i, p[i].Hex, w)
		}
	}
	shares := []float64{0.4, 0.3, 0.2, 0.1}
	for i, s := range shares {
		if d := p[i].Share - s; d > 0.02 || d < -0.02 {
			t.Errorf("share %d = %.3f, want ~%.2f", i, p[i].Share, s)
		}
	}
	if p[0].Role != "主色" || p[2].Role != "暗部" {
		t.Errorf("default roles: %+v", p)
	}
	for _, c := range p {
		if c.Name == "" || !validRole(c.Role) {
			t.Errorf("missing default name/role: %+v", c)
		}
	}
}

func TestExtractPaletteDeterministicAndBounded(t *testing.T) {
	// 渐变图：颜色很多，结果应在 6–8 个之间且两次一致
	img := image.NewRGBA(image.Rect(0, 0, 300, 200))
	for y := 0; y < 200; y++ {
		for x := 0; x < 300; x++ {
			img.Set(x, y, color.RGBA{uint8(x * 255 / 300), uint8(y * 255 / 200), uint8((x + y) % 256), 255})
		}
	}
	a, b := extractPalette(img), extractPalette(img)
	if !reflect.DeepEqual(a, b) {
		t.Fatal("palette extraction is not deterministic")
	}
	if len(a) < 6 || len(a) > 8 {
		t.Fatalf("want 6–8 colors, got %d", len(a))
	}
	sum := 0.0
	for i, c := range a {
		sum += c.Share
		if i > 0 && c.Share > a[i-1].Share {
			t.Errorf("not sorted by share")
		}
		if normHex(c.Hex) != c.Hex {
			t.Errorf("bad hex %q", c.Hex)
		}
	}
	if sum < 0.95 || sum > 1.01 {
		t.Errorf("shares sum to %.3f", sum)
	}
}

func TestExtractPaletteIgnoresTransparent(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, 50, 50))
	for y := 0; y < 50; y++ {
		for x := 0; x < 50; x++ {
			if x < 10 {
				img.Set(x, y, color.NRGBA{255, 0, 0, 255})
			} else {
				img.Set(x, y, color.NRGBA{0, 255, 0, 0})
			}
		}
	}
	p := extractPalette(img)
	if len(p) != 1 || p[0].Hex != "#FF0000" {
		t.Fatalf("transparent pixels should be ignored: %+v", p)
	}
}

func TestParseStyleJSON(t *testing.T) {
	cases := map[string]string{
		"fenced":  "好的：\n```json\n{\"name\":\"冷雾胶片感\",\"category\":\"摄影\",\"subcategory\":\"胶片\",\"style_prompt\":\"低饱和冷调\",\"palette\":[{\"hex\":\"#c5d0d2\",\"role\":\"主色\",\"name\":\"冷银白\"}]}\n```\n以上",
		"bare":    "{\"name\":\"冷雾胶片感\",\"category\":\"摄影\",\"subcategory\":\"胶片\",\"style_prompt\":\"低饱和冷调\",\"palette\":[{\"hex\":\"#c5d0d2\",\"role\":\"主色\",\"name\":\"冷银白\"}]}",
		"prefix":  "分析结果如下 {\"name\":\"冷雾胶片感\",\"category\":\"摄影\",\"subcategory\":\"胶片\",\"style_prompt\":\"低饱和冷调\",\"palette\":[{\"hex\":\"#c5d0d2\",\"role\":\"主色\",\"name\":\"冷银白\"}]} 希望有帮助",
		"fenceNL": "```\n{\"name\":\"冷雾胶片感\",\"category\":\"摄影\",\"subcategory\":\"胶片\",\"style_prompt\":\"低饱和冷调\",\"palette\":[{\"hex\":\"#c5d0d2\",\"role\":\"主色\",\"name\":\"冷银白\"}]}\n```",
	}
	for name, in := range cases {
		got, err := parseStyleJSON(in)
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if got.Name != "冷雾胶片感" || got.Category != "摄影" || got.StylePrompt != "低饱和冷调" || len(got.Palette) != 1 || got.Palette[0].Name != "冷银白" {
			t.Errorf("%s: parsed %+v", name, got)
		}
	}
	for _, bad := range []string{"", "不是 JSON", "{bad json}", "{}"} {
		if _, err := parseStyleJSON(bad); err == nil {
			t.Errorf("expected error for %q", bad)
		}
	}
	// 字段类型不对时不应崩溃
	if got, err := parseStyleJSON(`{"name":123,"style_prompt":"x","palette":[{"hex":5,"role":null}]}`); err != nil || got.StylePrompt != "x" {
		t.Errorf("loose types: %+v %v", got, err)
	}
}

func TestMergePalette(t *testing.T) {
	measured := []PaletteColor{
		{Hex: "#C5D0D2", Share: 0.4, Role: "主色", Name: "浅灰"},
		{Hex: "#718B99", Share: 0.3, Role: "辅助色", Name: "蓝灰"},
		{Hex: "#1A222C", Share: 0.2, Role: "暗部", Name: "深蓝灰"},
		{Hex: "#E06A3B", Share: 0.1, Role: "点缀", Name: "橙"},
	}
	labeled := []PaletteColor{
		{Hex: "#718b99", Role: "主色", Name: "雾蓝灰"},
		{Hex: "#C6D1D3", Role: "高光", Name: "冷银白"},  // 近似色吸附到实测
		{Hex: "#00FF00", Role: "点缀", Name: "编造的绿"}, // 不在实测里，丢弃
		{Hex: "#E06A3B", Role: "乱写", Name: "珊瑚橙"},  // 角色非法，保留默认
	}
	got := mergePalette(measured, labeled)
	if len(got) != 3 {
		t.Fatalf("want 3 merged colors, got %+v", got)
	}
	if got[0].Hex != "#718B99" || got[0].Role != "主色" || got[0].Name != "雾蓝灰" {
		t.Errorf("first: %+v", got[0])
	}
	if got[1].Hex != "#C5D0D2" || got[1].Role != "高光" {
		t.Errorf("snap: %+v", got[1])
	}
	if got[2].Hex != "#E06A3B" || got[2].Role != "点缀" || got[2].Name != "珊瑚橙" {
		t.Errorf("invalid role kept default: %+v", got[2])
	}
	// 全部对不上：退回实测
	if got := mergePalette(measured, []PaletteColor{{Hex: "#00FF00"}}); !reflect.DeepEqual(got, measured) {
		t.Errorf("fallback: %+v", got)
	}
}

func TestPromptComposition(t *testing.T) {
	p := []PaletteColor{{Hex: "#c5d0d2", Role: "主色", Name: "冷银白"}, {Hex: "#718B99", Role: "辅助色", Name: "雾蓝灰"}, {Hex: "#E06A3B"}, {Hex: "zz"}}
	line := paletteLine(p)
	if line != "色卡：主色·冷银白 #C5D0D2、辅助色·雾蓝灰 #718B99、#E06A3B" {
		t.Errorf("palette line: %q", line)
	}
	block := styleBlock("低饱和冷调胶片摄影质感", p)
	if block != "低饱和冷调胶片摄影质感。\n"+line+"。" {
		t.Errorf("block: %q", block)
	}
	got := composeStyled("一个女孩站在海边，", block)
	if got != "一个女孩站在海边。\n\n"+block {
		t.Errorf("compose: %q", got)
	}
	if composeStyled("主体", "") != "主体" {
		t.Error("empty style should not change prompt")
	}
	if styleBlock("", nil) != "" || styleBlock("", p[:1]) != "色卡：主色·冷银白 #C5D0D2。" {
		t.Error("partial style block")
	}
}

func TestBuildPlanWithStyle(t *testing.T) {
	ch := &Channel{APIType: "images", Caps: Caps{Aspect: Cap{Mode: "prompt"}, N: Cap{Mode: "native", Max: 4}, Refs: Cap{Mode: "multipart", Max: 4}}}
	in := JobIn{Model: "m", Prompt: "一只猫", Params: Params{Aspect: "16:9", N: 1}, styleBlock: styleBlock("冷调胶片", []PaletteColor{{Hex: "#112233", Role: "主色"}})}
	plan := buildPlan(ch, in, false)
	want := "一只猫。\n\n冷调胶片。\n色卡：主色 #112233。\n\n画面比例 16:9，横构图。"
	if plan.Prompt != want {
		t.Errorf("plan prompt:\n%q\nwant\n%q", plan.Prompt, want)
	}
	if plan.Body["prompt"] != want {
		t.Error("body prompt mismatch")
	}
	// 有参考图（风格源图）走编辑接口
	if p2 := buildPlan(ch, in, true); p2.Endpoint != "/images/edits" {
		t.Errorf("endpoint %s", p2.Endpoint)
	}
	if !strings.HasPrefix(buildPlan(ch, JobIn{Model: "m", Prompt: "一只猫"}, false).Prompt, "一只猫") {
		t.Error("no style")
	}
}

func TestColorName(t *testing.T) {
	for hex, want := range map[string]string{"#FFFFFF": "白", "#000000": "黑", "#FF0000": "红", "#0B1A40": "深蓝", "#C5D0D2": "浅青灰", "#808080": "灰"} {
		if got := colorName(hex); got != want {
			t.Errorf("colorName(%s) = %s, want %s", hex, got, want)
		}
	}
}
