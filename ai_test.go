//go:build ai

package main

import (
	"strings"
	"testing"
)

func TestWholeSentences(t *testing.T) {
	for in, want := range map[string]string{
		"One two thr":                  "",
		"One two three.":               "", // the next word may still belong to it ("3.5")
		"One two three. Fo":            "One two three.",
		"It costs 3.5 euros now":       "",
		"First one here. Second. Thi":  "First one here. Second.",
		"A line without a stop\n\nNex": "A line without a stop",
		"سلام خوبی؟ من خو":             "سلام خوبی؟",
	} {
		if got := wholeSentences(in); got != want {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
}

func TestSplice(t *testing.T) {
	const live = "I write code daily. It is mostly back end work.\n\nI like hard problems. They keep me going."
	for name, c := range map[string]struct {
		final string
		keep  int
		want  string
	}{
		"same":           {live, 4, live},
		"only longer":    {live + " Every day.", 10, live + " Every day."},
		"nothing kept":   {"Other text.", 0, "Other text."},
		"kept part new":  {"I have written code daily. It is mostly back end work.\n\nI like hard problems.", 10, "I write code daily. It is mostly back end work.\n\nI like hard problems."},
		"later part new": {"I write code daily. It is backend work. I enjoy hard ones.", 4, "I write code daily. It is backend work. I enjoy hard ones."},
		"end of it new":  {"I write software. It is mostly back end work.\n\nBye now.", 4, "I write code daily.\nIt is mostly back end work.\n\nBye now."},
		"all new":        {"We build apps. Mainly servers here.\n\nTough tasks please us. Good.", 4, "I write code daily.\nMainly servers here.\nTough tasks please us. Good."},
		"shorter":        {"I write code daily.", 18, live},
	} {
		got := splice(live, c.final, c.keep)
		if got != c.want {
			t.Errorf("%s: got %q, want %q", name, got, c.want)
		}
		if k := strings.Join(strings.Fields(live)[:c.keep], " "); !strings.HasPrefix(strings.Join(strings.Fields(got), " "), k) {
			t.Errorf("%s: the words in use changed: %q", name, got)
		}
	}
}
