package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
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

// mapFile finds .js.map, .mjs.map, .cjs.map and .css.map. Another .map file can be something else.
var mapFile = regexp.MustCompile(`\.(?:[cm]?js|css)\.map$`)
var compressed = regexp.MustCompile(`\.(?:gz|br|zst)$`)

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
	var files, scripts []string
	exists, isMap := map[string]bool{}, map[string]bool{}
	err = filepath.WalkDir(folder, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && entry.IsDir() && entry.Name() == "node_modules" {
			return filepath.SkipDir
		}
		isFile := err == nil && entry.Type().IsRegular()
		if err == nil && entry.Type()&fs.ModeSymlink != 0 {
			info, problem := os.Stat(path)
			isFile = problem == nil && info.Mode().IsRegular()
			if problem == nil && info.IsDir() {
				fmt.Fprintln(os.Stderr, "hoofbeat: "+short(path+" is left out, because it is a link to a folder"))
			}
		}
		if isFile {
			if strings.HasSuffix(compressed.ReplaceAllString(path, ""), ".map") {
				files = append(files, path)
				exists[path] = true
			} else if strings.HasSuffix(path, "js") {
				scripts = append(scripts, path)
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
	if *release == "" {
		client.warn("no source maps are sent, because the release isn't known. Name it with --release")
	}
	// A script says at its end where its map is, or has one with its own name. Next.js calls the two
	// differently, and several scripts can share one.
	var pairs [][2]string
	for _, script := range scripts {
		for _, source := range mapsOf(folder, script) {
			// world.map next to world.js can be something else.
			ok := exists[source]
			if ok && !mapFile.MatchString(source) {
				_, err := packed(source)
				ok = err == nil
			}
			if ok {
				isMap[source] = true
				pairs = append(pairs, [2]string{script, source})
				break
			}
		}
	}
	for _, file := range files {
		if strings.HasSuffix(file, "js.map") && !isMap[file] {
			fmt.Fprintln(os.Stderr, "hoofbeat: "+short(file+" isn't sent, because no script in the folder belongs to it"))
		}
	}
	sent, failed := 0, 0
	if *release == "" || client.origin == "" {
		failed = 3
	}
	for _, pair := range pairs {
		body, err := packed(pair[1])
		if err != nil {
			fmt.Fprintln(os.Stderr, "hoofbeat: "+short(pair[1]+" is not a source map: "+err.Error()))
		} else if failed < 3 {
			name, _ := filepath.Rel(folder, pair[0])
			problem, works := client.deliver("sourcemaps", *release, url.Values{"file": {filepath.ToSlash(name)}}, "application/json", body)
			if problem != "" {
				client.print(pair[1] + ": " + problem)
			}
			// A warning is no refusal.
			if problem == "" || strings.HasPrefix(problem, "{") {
				sent++
			}
			// One that fails says little, and several that the server has a problem.
			failed++
			if works {
				failed = 0
			} else if failed < 3 {
				time.Sleep(time.Second)
			}
		}
	}
	// Also when they couldn't be sent: whoever asks for this doesn't want them on the site.
	if *remove {
		for _, file := range files {
			if plain := compressed.ReplaceAllString(file, ""); !isMap[plain] && !mapFile.MatchString(plain) {
				fmt.Fprintln(os.Stderr, "hoofbeat: "+short(file+" is kept, because no script says that it is a source map"))
				continue
			}
			if err := os.Remove(file); err != nil {
				fmt.Fprintln(os.Stderr, "hoofbeat: "+short(err.Error()))
				code = 1
			}
		}
	}
	fmt.Printf("hoofbeat: sent %d of %d source maps in %s for release %s\n", sent, len(pairs), short(words[0]), short(*release))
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
	if parsed["mappings"] == nil && parsed["sections"] == nil {
		return "", errors.New("it has no mappings")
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

// mapsOf returns where the map of a script can be: where its last line says, or next to it.
func mapsOf(folder, script string) []string {
	places := []string{script + ".map", strings.TrimSuffix(script, filepath.Ext(script)) + ".map"}
	file, err := os.Open(script)
	if err != nil {
		return places
	}
	defer file.Close()
	if info, err := file.Stat(); err == nil && info.Size() > 1000 {
		_, _ = file.Seek(-1000, io.SeekEnd)
	}
	end, _ := io.ReadAll(file)
	found := mapComment.FindSubmatch(end)
	if found == nil {
		return places
	}
	name, err := url.PathUnescape(string(found[1]))
	if err != nil {
		return places
	}
	next := filepath.Dir(script)
	said := []string{filepath.Join(next, filepath.FromSlash(name)), filepath.Join(next, filepath.Base(name))}
	if strings.HasPrefix(name, "/") {
		said[0] = filepath.Join(folder, filepath.FromSlash(name))
	}
	return append(said, places...)
}
