package main

import (
	"compress/gzip"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSourcemaps(t *testing.T) {
	s := newServer(t)
	folder := t.TempDir()
	write := func(name, text string) {
		t.Helper()
		path := filepath.Join(folder, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	exists := func(name string) bool {
		_, err := os.Stat(filepath.Join(folder, name))
		return err == nil
	}
	send := func(settings []string, args ...string) (outcome, []ping) {
		t.Helper()
		before := len(s.all())
		command := hoofbeat(append([]string{"HOOFBEAT_DEPLOY_DSN=" + s.dsn(), "HOOFBEAT_RELEASE=", "GITHUB_SHA="}, settings...), append([]string{"sourcemaps"}, args...)...)
		command.Dir = folder
		return finish(t, command), s.all()[before:]
	}
	for _, name := range []string{"dist/assets/a b.js", "dist/b.mjs", "web/js/plain.js", "links/l.js", "out/a.js", "out/b.js", "out/c.js", "out/d.js", "out/e.js"} {
		write(name, "")
	}
	write("dist/assets/a b.js.map", `{"version":3,"sources":["a.ts"],"sourcesContent":["my code"],"mappings":"AAAA"}`)
	write("dist/b.mjs.map", `{"version":3,"sections":[{"offset":{},"map":{"sourcesContent":["my code"],"mappings":"AAAA"}}]}`)
	write("dist/site.css.map", `{}`)
	write("dist/office.map", "not a source map")
	write("dist/node_modules/lib/c.js.map", `{}`)

	got, sent := send(nil, "dist", "--release", "1.0/a")
	equal(t, "code", got.code, 0)
	equal(t, "stdout", got.stdout, "hoofbeat: sent 2 of 2 source maps in dist for release 1.0/a\n")
	equal(t, "warnings", got.stderr, "")
	equal(t, "sent", len(sent), 2)
	equal(t, "path", sent[0].path, "/sourcemaps/secretkey/1.0%2Fa")
	equal(t, "file", sent[0].query.Get("file"), "assets/a b.js")
	for _, one := range sent {
		reader, err := gzip.NewReader(strings.NewReader(one.body))
		if err != nil {
			t.Fatal(err)
		}
		text, _ := io.ReadAll(reader)
		contains(t, string(text), `"mappings":"AAAA"`)
		if strings.Contains(string(text), "my code") {
			t.Errorf("sent the code: %s", text)
		}
	}
	equal(t, "still there", exists("dist/b.mjs.map"), true)

	// Without a release nothing is sent, but the maps don't stay on the site.
	got, sent = send(nil, "--delete", "dist")
	equal(t, "code", got.code, 0)
	equal(t, "sent", len(sent), 0)
	contains(t, got.stderr, "the release isn't known")
	for name, want := range map[string]bool{"dist/assets/a b.js.map": false, "dist/b.mjs.map": false, "dist/site.css.map": false, "dist/office.map": true, "dist/node_modules/lib/c.js.map": true} {
		equal(t, name, exists(name), want)
	}

	// Next.js names a script and its map by what is in each.
	write("next/static/0a.js", strings.Repeat("x", 2000)+"\n\n//# sourceMappingURL=1b%20c.js.map")
	write("next/static/1b c.js.map", `{"mappings":""}`)
	_, sent = send([]string{"HOOFBEAT_RELEASE=2"}, "next")
	equal(t, "file", sent[0].query.Get("file"), "static/0a.js")

	// A map can be in another folder, have any name, and belong to two scripts.
	write("web/js/main.js", "x\n//# sourceMappingURL=../maps/m.map")
	write("web/js/copy.js", "x\n//# sourceMappingURL=../maps/m.map\n")
	write("web/js/far.js", "x\n//# sourceMappingURL=https://cdn.example/x/far.js.map")
	write("web/js/root.js", "x\n//# sourceMappingURL=/maps/root.js.map")
	write("web/maps/root.js.map", `{"mappings":""}`)
	write("web/js/plain.map", `{"mappings":""}`)
	write("web/js/world.js", "")
	write("web/js/world.map", `{"level":1}`)
	write("web/maps/alone.js.map", `{"mappings":""}`)
	write("web/js/out.js", "x\n//# sourceMappingURL=../../secret.map")
	write("web/maps/m.map", `{"mappings":""}`)
	write("web/js/main.js.map", `{"mappings":"old"}`)
	write("web/maps/m.map.gz", "")
	write("web/city.map.gz", "")
	write("web/js/only.js.map.br", "")
	write("web/js/far.js.map", `{"mappings":""}`)
	write("secret.map", `{"mappings":""}`)
	got, sent = send([]string{"HOOFBEAT_RELEASE=2"}, "web", "--delete")
	contains(t, got.stderr, "alone.js.map isn't sent")
	contains(t, got.stderr, "city.map.gz is kept")
	names := ""
	for _, one := range sent {
		names += one.query.Get("file") + " "
	}
	equal(t, "files", names, "js/copy.js js/far.js js/main.js js/plain.js js/root.js ")
	for name, want := range map[string]bool{"web/maps/m.map": false, "web/maps/m.map.gz": false, "web/city.map.gz": true, "web/js/world.map": true, "web/js/only.js.map.br": false, "web/js/far.js.map": false, "web/js/main.js.map": false, "web/js/plain.map": false, "web/maps/alone.js.map": false, "web/js/main.js": true, "secret.map": true} {
		equal(t, name, exists(name), want)
	}

	// Links to files count, and links to folders are named.
	write("cache/l.js.map", `{"mappings":""}`)
	write("links/x.js", "")
	for from, to := range map[string]string{"cache/l.js.map": "links/l.js.map", "cache": "links/folder"} {
		if err := os.Symlink(filepath.Join(folder, from), filepath.Join(folder, to)); err != nil {
			t.Fatal(err)
		}
	}
	got, sent = send([]string{"HOOFBEAT_RELEASE=2"}, "links", "--delete")
	equal(t, "sent", len(sent), 1)
	contains(t, got.stderr, "folder is left out")
	equal(t, "link", exists("links/l.js.map"), false)
	equal(t, "target", exists("cache/l.js.map"), true)

	// One bad map doesn't stop the others, but a server with a problem does.
	for _, name := range []string{"a", "b", "c", "d", "e"} {
		write("out/"+name+".js.map", `{"mappings":""}`)
	}
	write("out/b.js.map", "broken")
	got, sent = send([]string{"HOOFBEAT_RELEASE=2"}, "out")
	equal(t, "sent", len(sent), 4)
	contains(t, got.stderr, "b.js.map is not a source map")
	s.mutex.Lock()
	s.answer = func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(401) }
	s.mutex.Unlock()
	got, sent = send([]string{"GITHUB_SHA=abc"}, "out")
	equal(t, "code", got.code, 0)
	equal(t, "sent", len(sent), 3)
	contains(t, got.stdout, "sent 0 of 5 source maps")

	// A map that the server refuses doesn't stop the others, and a warning is no refusal.
	s.mutex.Lock()
	s.answer = func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("file") == "e.js" {
			_, _ = w.Write([]byte(`{"warnings":["had another"]}`))
			return
		}
		w.WriteHeader(413)
	}
	s.mutex.Unlock()
	if err := os.Symlink(filepath.Join(folder, "out"), filepath.Join(folder, "current")); err != nil {
		t.Fatal(err)
	}
	got, sent = send([]string{"HOOFBEAT_RELEASE=2"}, "current")
	equal(t, "sent", len(sent), 4)
	contains(t, got.stdout, "sent 1 of 5 source maps in current")
	contains(t, got.stderr, "a.js.map: the server refused the report (413)")
	contains(t, got.stderr, "had another")
	equal(t, "misuse", finish(t, hoofbeat(nil, "sourcemaps")).code, 2)
	got, _ = send(nil, "nowhere")
	equal(t, "no folder", got.code, 2)
}
