package main

import (
	"fmt"
	"image"
	"math"
	"math/rand/v2"
	"sort"
	"strings"

	"golang.org/x/image/draw"
)

// PaletteColor 色卡中的一个颜色：hex 来自实测，role / name 可由模型或用户标注
type PaletteColor struct {
	Hex   string  `json:"hex"`
	Role  string  `json:"role"`
	Name  string  `json:"name"`
	Share float64 `json:"share,omitempty"` // 面积占比 0–1，仅实测时有
}

var paletteRoles = []string{"主色", "辅助色", "暗部", "高光", "肤色", "环境反射", "点缀"}

func validRole(r string) bool {
	for _, x := range paletteRoles {
		if x == r {
			return true
		}
	}
	return false
}

type lab struct{ L, A, B float64 }

func srgbToLinear(c float64) float64 {
	if c <= 0.04045 {
		return c / 12.92
	}
	return math.Pow((c+0.055)/1.055, 2.4)
}

func rgbToLab(r, g, b uint8) lab {
	rl, gl, bl := srgbToLinear(float64(r)/255), srgbToLinear(float64(g)/255), srgbToLinear(float64(b)/255)
	x := (0.4124564*rl + 0.3575761*gl + 0.1804375*bl) / 0.95047
	y := 0.2126729*rl + 0.7151522*gl + 0.0721750*bl
	z := (0.0193339*rl + 0.1191920*gl + 0.9503041*bl) / 1.08883
	f := func(t float64) float64 {
		if t > 0.008856 {
			return math.Cbrt(t)
		}
		return 7.787*t + 16.0/116
	}
	fx, fy, fz := f(x), f(y), f(z)
	return lab{116*fy - 16, 500 * (fx - fy), 200 * (fy - fz)}
}

func deltaE(a, b lab) float64 {
	return math.Sqrt((a.L-b.L)*(a.L-b.L) + (a.A-b.A)*(a.A-b.A) + (a.B-b.B)*(a.B-b.B))
}

type cluster struct {
	c       lab
	r, g, b float64 // RGB 累加，用于输出真实平均色
	n       int
}

func (c *cluster) hex() string {
	if c.n == 0 {
		return "#000000"
	}
	return fmt.Sprintf("#%02X%02X%02X", clamp8(c.r/float64(c.n)), clamp8(c.g/float64(c.n)), clamp8(c.b/float64(c.n)))
}

func clamp8(v float64) uint8 {
	v = math.Round(v)
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return uint8(v)
}

// downscale 把图缩到最长边 max 像素
func downscale(src image.Image, max int) *image.RGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if w > max || h > max {
		if w >= h {
			h = max * h / w
			w = max
		} else {
			w = max * w / h
			h = max
		}
	}
	if w < 1 {
		w = 1
	}
	if h < 1 {
		h = 1
	}
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.ApproxBiLinear.Scale(dst, dst.Bounds(), src, b, draw.Src, nil)
	return dst
}

// extractPalette 确定性色卡：缩到 ~128px，在 Lab 空间做 k-means（k-means++ 固定种子），
// 合并相近色，返回 6–8 个颜色（按面积从大到小），图片颜色太少时可能更少。
func extractPalette(src image.Image) []PaletteColor {
	img := downscale(src, 128)
	type px struct {
		l       lab
		r, g, b uint8
	}
	pts := make([]px, 0, img.Bounds().Dx()*img.Bounds().Dy())
	for i := 0; i+3 < len(img.Pix); i += 4 {
		if img.Pix[i+3] < 128 { // 透明像素不计入
			continue
		}
		// RGBA 是预乘的；不透明像素可以直接用
		r, g, b := img.Pix[i], img.Pix[i+1], img.Pix[i+2]
		pts = append(pts, px{rgbToLab(r, g, b), r, g, b})
	}
	if len(pts) == 0 {
		return []PaletteColor{}
	}
	const k = 8
	rng := rand.New(rand.NewPCG(20261214, 7))
	// k-means++ 初始化
	centers := []lab{pts[rng.IntN(len(pts))].l}
	dist := make([]float64, len(pts))
	for len(centers) < k {
		sum := 0.0
		for i, p := range pts {
			d := math.MaxFloat64
			for _, c := range centers {
				if e := deltaE(p.l, c); e < d {
					d = e
				}
			}
			dist[i] = d * d
			sum += dist[i]
		}
		if sum == 0 {
			break // 颜色不够 k 种
		}
		t := rng.Float64() * sum
		idx := len(pts) - 1
		for i, d := range dist {
			t -= d
			if t <= 0 {
				idx = i
				break
			}
		}
		centers = append(centers, pts[idx].l)
	}
	assign := make([]int, len(pts))
	var cl []*cluster
	for iter := 0; iter < 24; iter++ {
		cl = make([]*cluster, len(centers))
		sums := make([]lab, len(centers))
		for i := range cl {
			cl[i] = &cluster{}
		}
		changed := false
		for i, p := range pts {
			best, bd := 0, math.MaxFloat64
			for j, c := range centers {
				if d := deltaE(p.l, c); d < bd {
					best, bd = j, d
				}
			}
			if assign[i] != best {
				changed = true
				assign[i] = best
			}
			c := cl[best]
			c.n++
			c.r += float64(p.r)
			c.g += float64(p.g)
			c.b += float64(p.b)
			sums[best].L += p.l.L
			sums[best].A += p.l.A
			sums[best].B += p.l.B
		}
		for j, c := range cl {
			if c.n > 0 {
				centers[j] = lab{sums[j].L / float64(c.n), sums[j].A / float64(c.n), sums[j].B / float64(c.n)}
			}
			c.c = centers[j]
		}
		if !changed && iter > 0 {
			break
		}
	}
	// 去掉空簇
	live := cl[:0]
	for _, c := range cl {
		if c.n > 0 {
			live = append(live, c)
		}
	}
	cl = live
	// 合并非常接近的颜色（ΔE < 10），但至少保留 6 个
	for len(cl) > 6 {
		bi, bj, bd := -1, -1, math.MaxFloat64
		for i := 0; i < len(cl); i++ {
			for j := i + 1; j < len(cl); j++ {
				if d := deltaE(cl[i].c, cl[j].c); d < bd {
					bi, bj, bd = i, j, d
				}
			}
		}
		if bd >= 10 {
			break
		}
		a, b := cl[bi], cl[bj]
		n := float64(a.n + b.n)
		a.c = lab{(a.c.L*float64(a.n) + b.c.L*float64(b.n)) / n, (a.c.A*float64(a.n) + b.c.A*float64(b.n)) / n, (a.c.B*float64(a.n) + b.c.B*float64(b.n)) / n}
		a.r, a.g, a.b, a.n = a.r+b.r, a.g+b.g, a.b+b.b, a.n+b.n
		cl = append(cl[:bj], cl[bj+1:]...)
	}
	// 面积太小（<0.5%）的点缀在颜色多于 6 个时去掉
	total := float64(len(pts))
	sort.SliceStable(cl, func(i, j int) bool { return cl[i].n > cl[j].n })
	for len(cl) > 6 && float64(cl[len(cl)-1].n)/total < 0.005 {
		cl = cl[:len(cl)-1]
	}
	out := make([]PaletteColor, 0, len(cl))
	for _, c := range cl {
		out = append(out, PaletteColor{Hex: c.hex(), Share: math.Round(float64(c.n)/total*1000) / 1000})
	}
	defaultRoles(out)
	return out
}

func hexRGB(h string) (r, g, b uint8, ok bool) {
	h = strings.TrimPrefix(strings.TrimSpace(h), "#")
	if len(h) == 3 {
		h = string([]byte{h[0], h[0], h[1], h[1], h[2], h[2]})
	}
	if len(h) != 6 {
		return 0, 0, 0, false
	}
	var v uint32
	if _, err := fmt.Sscanf(strings.ToLower(h), "%06x", &v); err != nil {
		return 0, 0, 0, false
	}
	return uint8(v >> 16), uint8(v >> 8), uint8(v), true
}

// normHex 规范为 #RRGGBB，非法返回空
func normHex(h string) string {
	r, g, b, ok := hexRGB(h)
	if !ok {
		return ""
	}
	return fmt.Sprintf("#%02X%02X%02X", r, g, b)
}

// defaultRoles 没有模型时的默认角色与颜色名：面积最大为主色，最暗为暗部，最亮为高光，次大为辅助色，其余点缀
func defaultRoles(p []PaletteColor) {
	if len(p) == 0 {
		return
	}
	ls := make([]float64, len(p))
	for i, c := range p {
		r, g, b, _ := hexRGB(c.Hex)
		ls[i] = rgbToLab(r, g, b).L
		p[i].Role = ""
		if p[i].Name == "" {
			p[i].Name = colorName(c.Hex)
		}
	}
	p[0].Role = "主色"
	dark, light := -1, -1
	for i := 1; i < len(p); i++ {
		if ls[i] < 35 && (dark < 0 || ls[i] < ls[dark]) {
			dark = i
		}
		if ls[i] > 75 && (light < 0 || ls[i] > ls[light]) {
			light = i
		}
	}
	if dark > 0 {
		p[dark].Role = "暗部"
	}
	if light > 0 {
		p[light].Role = "高光"
	}
	for i := 1; i < len(p); i++ {
		if p[i].Role == "" {
			p[i].Role = "辅助色"
			break
		}
	}
	for i := range p {
		if p[i].Role == "" {
			p[i].Role = "点缀"
		}
	}
}

// colorName 粗略的中文颜色名，如「浅蓝灰」「深红」
func colorName(hex string) string {
	r8, g8, b8, ok := hexRGB(hex)
	if !ok {
		return ""
	}
	r, g, b := float64(r8)/255, float64(g8)/255, float64(b8)/255
	mx, mn := math.Max(r, math.Max(g, b)), math.Min(r, math.Min(g, b))
	l := (mx + mn) / 2
	s := 0.0
	if mx != mn {
		d := mx - mn
		if l > 0.5 {
			s = d / (2 - mx - mn)
		} else {
			s = d / (mx + mn)
		}
	}
	if s < 0.12 || mx-mn < 0.05 {
		switch {
		case l > 0.9:
			return "白"
		case l > 0.7:
			return "浅灰"
		case l < 0.12:
			return "黑"
		case l < 0.35:
			return "深灰"
		}
		return "灰"
	}
	h := 0.0
	switch mx {
	case r:
		h = math.Mod((g-b)/(mx-mn), 6)
	case g:
		h = (b-r)/(mx-mn) + 2
	default:
		h = (r-g)/(mx-mn) + 4
	}
	h *= 60
	if h < 0 {
		h += 360
	}
	var hue string
	switch {
	case h < 15 || h >= 335:
		hue = "红"
	case h < 40:
		hue = "橙"
		if l < 0.35 {
			hue = "棕"
		}
	case h < 65:
		hue = "黄"
	case h < 90:
		hue = "黄绿"
	case h < 160:
		hue = "绿"
	case h < 200:
		hue = "青"
	case h < 250:
		hue = "蓝"
	case h < 290:
		hue = "紫"
	default:
		hue = "品红"
	}
	prefix := ""
	if l > 0.75 {
		prefix = "浅"
	} else if l < 0.3 {
		prefix = "深"
	}
	suffix := ""
	if s < 0.35 && hue != "棕" {
		suffix = "灰"
	}
	return prefix + hue + suffix
}

// paletteLine 「色卡：主色·冷银白 #C5D0D2、辅助色·雾蓝灰 #718B99」
func paletteLine(p []PaletteColor) string {
	parts := []string{}
	for _, c := range p {
		hex := normHex(c.Hex)
		if hex == "" {
			continue
		}
		label := strings.TrimSpace(c.Role)
		if n := strings.TrimSpace(c.Name); n != "" {
			if label != "" {
				label += "·" + n
			} else {
				label = n
			}
		}
		if label != "" {
			parts = append(parts, label+" "+hex)
		} else {
			parts = append(parts, hex)
		}
	}
	if len(parts) == 0 {
		return ""
	}
	return "色卡：" + strings.Join(parts, "、")
}

// styleBlock 套用风格时追加到提示词后的文字：风格描述 + 色卡
func styleBlock(stylePrompt string, p []PaletteColor) string {
	sp := strings.TrimSpace(stylePrompt)
	if sp != "" && !strings.HasSuffix(sp, "。") && !strings.HasSuffix(sp, ".") {
		sp += "。"
	}
	line := paletteLine(p)
	switch {
	case sp != "" && line != "":
		return sp + "\n" + line + "。"
	case line != "":
		return line + "。"
	}
	return sp
}

// composeStyled 主体（用户提示词）+ 风格块
func composeStyled(prompt, block string) string {
	prompt = strings.TrimSpace(prompt)
	if strings.TrimSpace(block) == "" {
		return prompt
	}
	if prompt == "" {
		return block
	}
	return strings.TrimRight(prompt, " \n。.，,") + "。\n\n" + block
}
