package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// mapFile finds .js.map, .mjs.map, .cjs.map and .css.map.
var mapFile = regexp.MustCompile(`\.(?:[cm]?js|css)\.map$`)

// mapComment is //# sourceMappingURL=main.js.map at the end of a script.
var mapComment = regexp.MustCompile(`//# sourceMappingURL=([^\s?#]+\.map)\s*$`)

// runSourcemaps sends the source maps in a folder. Like deploy, it never breaks a build.
func runSourcemaps(args []string) int {
	flags := flag.NewFlagSet("sourcemaps", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	release := flags.String("release", strings.TrimSpace(os.Getenv("HOOFBEAT_RELEASE")), "")
	remove := flags.Bool("delete", false, "")
	words, code, ok := parse(flags, args)
	if !ok {
		return code
	}
	if len(words) != 1 {
		return misuse("Use: hoofbeat sourcemaps <folder>.")
	}
	// It can be a link, which isn't followed otherwise.
	folder, err := filepath.EvalSymlinks(words[0])
	if err != nil {
		return misuse("The folder can't be read: " + short(err.Error()) + ".")
	}
	var maps []string
	// The scripts that name their map themselves. Next.js calls the two differently.
	scripts := map[string]string{}
	err = filepath.WalkDir(folder, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && entry.IsDir() && entry.Name() == "node_modules" {
			return filepath.SkipDir
		}
		if err == nil && entry.Type().IsRegular() && mapFile.MatchString(path) {
			maps = append(maps, path)
		}
		if err == nil && entry.Type().IsRegular() && strings.HasSuffix(path, "js") {
			if name := mapOf(path); name != "" {
				scripts[filepath.Join(filepath.Dir(path), name)] = path
			}
		}
		return err
	})
	if err != nil {
		return misuse("The folder can't be read: " + short(err.Error()) + ".")
	}
	if *release == "" {
		if commits, _ := latestCommits("HEAD"); len(commits) > 0 {
			*release = commits[0].ID
		} else {
			*release = os.Getenv("GITHUB_SHA")
		}
	}
	client := newClientWith("HOOFBEAT_DEPLOY_DSN", "")
	client.http.Timeout = 30 * time.Second
	works := *release != ""
	if !works {
		client.warn("no source maps are sent, because the release isn't known. Name it with --release")
	}
	sent, all := 0, 0
	for _, path := range maps {
		file := strings.TrimSuffix(path, ".map")
		if script := scripts[path]; script != "" {
			file = script
		}
		if !strings.HasSuffix(file, "js") {
			continue
		}
		all++
		body, err := packed(path)
		if err != nil {
			fmt.Fprintln(os.Stderr, "hoofbeat: "+short(path+" is not a source map: "+err.Error()))
		} else if works {
			var taken bool
			name, _ := filepath.Rel(folder, file)
			taken, works = client.post("sourcemaps", *release, url.Values{"file": {filepath.ToSlash(name)}}, "application/json", body)
			if taken {
				sent++
			}
		}
	}
	// Also when they couldn't be sent: whoever asks for this doesn't want them on the site.
	if *remove {
		for _, path := range maps {
			if err := os.Remove(path); err != nil {
				fmt.Fprintln(os.Stderr, "hoofbeat: "+short(err.Error()))
				code = 1
			}
		}
	}
	fmt.Printf("hoofbeat: sent %d of %d source maps in %s for release %s\n", sent, all, short(words[0]), short(*release))
	return code
}

// packed reads a map without the code that it can hold, which stays here.
func packed(path string) (string, error) {
	text, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	var parsed map[string]any
	if err := json.Unmarshal(text, &parsed); err != nil {
		return "", err
	}
	withoutCode(parsed)
	var out bytes.Buffer
	writer := gzip.NewWriter(&out)
	if err := json.NewEncoder(writer).Encode(parsed); err != nil {
		return "", err
	}
	err = writer.Close()
	return out.String(), err
}

func withoutCode(parsed map[string]any) {
	delete(parsed, "sourcesContent")
	sections, _ := parsed["sections"].([]any)
	for _, section := range sections {
		if section, ok := section.(map[string]any); ok {
			if inner, ok := section["map"].(map[string]any); ok {
				withoutCode(inner)
			}
		}
	}
}

// mapOf reads the name of a script's map from its last line.
func mapOf(script string) string {
	file, err := os.Open(script)
	if err != nil {
		return ""
	}
	defer file.Close()
	if info, err := file.Stat(); err == nil && info.Size() > 1000 {
		_, _ = file.Seek(-1000, io.SeekEnd)
	}
	end, _ := io.ReadAll(file)
	found := mapComment.FindSubmatch(end)
	if found == nil {
		return ""
	}
	name, err := url.PathUnescape(string(found[1]))
	if err != nil {
		return ""
	}
	return filepath.Base(name)
}
