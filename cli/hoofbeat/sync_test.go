package main

import (
	"bufio"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// A real Hoofbeat, started from server/, and a file for it.
type realServer struct {
	t        *testing.T
	file     string
	settings []string
	api      api
}

func startServer(t *testing.T) *realServer {
	t.Helper()
	// A free port, which nobody takes in the meantime.
	taken := newServer(t)
	port := taken.URL[strings.LastIndex(taken.URL, ":")+1:]
	taken.Close()
	child := exec.Command("node", "../../server/src/main.ts")
	child.Env = append(os.Environ(), "PORT="+port, "HOOFBEAT_TOKEN=admin-token-of-tests", "HOOFBEAT_DATA="+t.TempDir(), "HOOFBEAT_URL=")
	output, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	child.Stderr = os.Stderr
	if err := child.Start(); err != nil {
		t.Fatalf("These tests need Node 24 and `pnpm install`: %v", err)
	}
	t.Cleanup(func() {
		_ = child.Process.Kill()
		_ = child.Wait()
	})
	s := &realServer{t: t, file: filepath.Join(t.TempDir(), ".hoofbeat.yaml")}
	lines := bufio.NewScanner(output)
	for lines.Scan() {
		if dsn, _, found := strings.Cut(lines.Text(), "  (project:"); found {
			dsn = strings.TrimPrefix(dsn, "HOOFBEAT_DSN=")
			s.settings = []string{"HOOFBEAT_DSN=" + dsn, "HOOFBEAT_TOKEN=admin-token-of-tests"}
			origin, _, _ := parseDSN(dsn)
			s.api = api{origin: origin, token: "admin-token-of-tests"}
			go func() { _, _ = io.Copy(io.Discard, output) }()
			return s
		}
	}
	t.Fatal("The server didn't start. Did you run `pnpm install`?")
	return nil
}

func (s *realServer) write(text string) {
	s.t.Helper()
	if err := os.WriteFile(s.file, []byte(text), 0o600); err != nil {
		s.t.Fatal(err)
	}
}

func (s *realServer) call(method, path string, body map[string]any) *saved {
	s.t.Helper()
	answer := &saved{}
	if _, err := s.api.call(method, path, body, answer); err != nil {
		s.t.Fatal(err)
	}
	return answer
}

// jobs says how each job is, by its name.
func (s *realServer) jobs() map[string]*saved {
	s.t.Helper()
	var list struct{ Jobs []*saved }
	if _, err := s.api.call("GET", "jobs", nil, &list); err != nil {
		s.t.Fatal(err)
	}
	jobs := map[string]*saved{}
	for _, job := range list.Jobs {
		jobs[job.Name] = job
	}
	return jobs
}

// sync runs it for the file that was written, and compares its exit code and all that it prints.
func (s *realServer) sync(code int, prints string, args ...string) {
	s.t.Helper()
	got := finish(s.t, hoofbeat(s.settings, append([]string{"sync", "--file", s.file}, args...)...))
	equal(s.t, "code", got.code, code)
	text := strings.ReplaceAll(got.stdout+got.stderr, s.file, "FILE")
	equal(s.t, "output", strings.TrimSpace(text), strings.TrimSpace(prints))
}

func TestSync(t *testing.T) {
	s := startServer(t)
	s.call("PUT", "jobs", map[string]any{"name": "by hand"})
	s.call("PUT", "jobs", map[string]any{"name": "nightly", "failures": 3})
	s.write(`
source: shop
jobs:
  - name: nightly
    schedule: "0 2 * * *"
    grace: 600
  - name: nightly report # A name is known together with its env.
    env: staging
    schedule: every 5 minutes
checks:
  - name: shop
    url: https://shop.example/health?a=1
    slowest: 2.5
    contains: <ok>
`)
	planned := `
would change the job nightly: this file keeps it from now on, grace 300 → 600, schedule unset → "0 2 * * *"
would add the job nightly report (staging)
would add the check shop
3 to change. Without --check, sync does it.`
	s.sync(1, planned, "--check")
	s.sync(1, planned, "--check")
	s.sync(0, `
changed the job nightly: this file keeps it from now on, grace 300 → 600, schedule unset → "0 2 * * *"
added the job nightly report (staging)
added the check shop
3 changed. The server is as in FILE.`)
	quiet := "0 changed. The server is as in FILE."
	s.sync(0, quiet)
	s.sync(0, quiet, "--check")
	jobs := s.jobs()
	equal(t, "failures, which aren't in the file", jobs["nightly"].setting("failures"), "3")
	equal(t, "what the check looks for", jobs["shop"].setting("contains"), `"<ok>"`)

	// grace leaves the file, somebody changes the check by hand, and a job is taken out.
	s.call("PUT", "checks", map[string]any{"name": "shop", "url": "https://shop.example/", "slowest": 9})
	s.write(`
source: shop
jobs:
  - name: nightly
    schedule: "0 2 * * *"
checks:
  - {name: shop, url: "https://shop.example/health?a=1", slowest: 2.5, contains: <ok>}
`)
	s.sync(0, `
changed the job nightly: grace 600 → 300
changed the check shop: url "https://shop.example/" → "https://shop.example/health?…", slowest 9 → 2.5
paused the job nightly report (staging), which isn't in the file any more
3 changed. The server is as in FILE.`)
	s.sync(0, "0 changed. The server is as in FILE.")
	jobs = s.jobs()
	equal(t, "the one by hand", jobs["by hand"].State.Status, "new")
	gone := jobs["nightly report"]
	equal(t, "the one that is gone", gone.State.Reason, "Paused by hoofbeat sync.")

	// Whoever resumes it, isn't overruled.
	s.call("POST", "jobs/"+gone.id()+"/resume", nil)
	s.sync(0, "0 changed. The server is as in FILE.")
}

func TestSyncRules(t *testing.T) {
	s := startServer(t)
	s.write("source: shop\njobs:\n  - name: import\n    rules: rows > 0, errors < 5\n")
	s.sync(0, "added the job import\n1 changed. The server is as in FILE.")
	s.sync(0, "0 changed. The server is as in FILE.")
	s.write("source: shop\njobs:\n  - name: import\n")
	s.sync(0, "changed the job import: rules \"rows > 0, errors < 5\" → unset\n1 changed. The server is as in FILE.")
}

func (s *saved) id() string {
	id, _ := json.Marshal(s.ID)
	return string(id)
}

func TestSyncPauses(t *testing.T) {
	s := startServer(t)
	three := "source: shop\njobs:\n  - name: a\n  - name: b\n  - name: c\n"
	one := "source: shop\njobs:\n  - name: a\n"
	s.write(three)
	s.sync(0, "added the job a\nadded the job b\nadded the job c\n3 changed. The server is as in FILE.")
	jobs := s.jobs()
	s.call("POST", "jobs/"+jobs["a"].id()+"/pause", map[string]any{"by": "Sam"})
	s.call("POST", "jobs/"+jobs["b"].id()+"/pause", map[string]any{"by": "Sam"})
	until := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	s.call("POST", "jobs/"+jobs["c"].id()+"/pause", map[string]any{"by": "Sam", "until": until})
	s.sync(0, "0 changed. The server is as in FILE.")

	// A pause that ends by itself would bring the job back.
	s.write(one)
	s.sync(0, `
released the job b, which isn't in the file any more and is already paused
paused the job c, which isn't in the file any more
2 changed. The server is as in FILE.`)
	s.write(three)
	s.sync(1, `
would change the job b: this file keeps it from now on
would resume the job c: this file keeps it from now on
2 to change. Without --check, sync does it.`, "--check")
	s.sync(0, `
changed the job b: this file keeps it from now on
resumed the job c: this file keeps it from now on
2 changed. The server is as in FILE.`)
	jobs = s.jobs()
	equal(t, "what a person paused", jobs["b"].State.Reason, "Paused by Sam.")
	equal(t, "what sync paused", jobs["c"].State.Status, "new")

	// What the server makes of it when the token is that of a person. See people.test.ts.
	s.call("POST", "jobs/"+jobs["c"].id()+"/pause", map[string]any{"by": "Kim, with hoofbeat sync"})
	s.sync(0, "resumed the job c\n1 changed. The server is as in FILE.")
}

func TestSyncTwoFiles(t *testing.T) {
	s := startServer(t)
	s.write("source: shop\njobs:\n  - name: a\n  - name: b\n")
	s.sync(0, "added the job a\nadded the job b\n2 changed. The server is as in FILE.")
	blog := "source: blog\njobs:\n  - name: c\n  - name: a\n"
	s.write(blog)
	s.sync(2, `
hoofbeat: FILE:4: job a: The file of the source "shop" keeps this. Take it out there first.
hoofbeat: Nothing was changed.`)
	equal(t, "how many jobs there are", len(s.jobs()), 2)

	// A copy of another repository's file, with its source.
	s.write("source: shop\njobs:\n  - name: c\n")
	for _, args := range [][]string{{}, {"--check"}} {
		s.sync(2, `
hoofbeat: none of the 2 jobs and checks of the source "shop" is in this file. Does another file have that name? If all of them should be paused, use --pause-all
hoofbeat: Nothing was changed.`, args...)
	}
	s.sync(0, `
added the job c
paused the job a, which isn't in the file any more
paused the job b, which isn't in the file any more
3 changed. The server is as in FILE.`, "--pause-all")

	s.write(blog)
	s.sync(2, `
hoofbeat: FILE:3: job c: The file of the source "shop" keeps this. Take it out there first.
hoofbeat: Nothing was changed.`)
	s.write("source: blog\njobs:\n  - name: a\n")
	s.sync(0, "resumed the job a: this file keeps it from now on\n1 changed. The server is as in FILE.")
}

func TestSyncSecrets(t *testing.T) {
	s := startServer(t)
	s.write(`
source: shop
checks:
  - name: shop
    url: https://shop.example/?key=${KEY}&b=1
    method: POST
    headers:
      Authorization: Bearer ${TOKEN}
    body: '{"password": "${TOKEN}", "x": "${TOKEN}${LONGER}"}'
`)
	s.sync(2, `
hoofbeat: FILE:5: ${KEY} is not set in the environment, or it is empty.
hoofbeat: FILE:8: ${TOKEN} is not set in the environment, or it is empty.
hoofbeat: FILE:9: ${TOKEN} is not set in the environment, or it is empty.
hoofbeat: FILE:9: ${TOKEN} is not set in the environment, or it is empty.
hoofbeat: FILE:9: ${LONGER} is not set in the environment, or it is empty.
hoofbeat: Nothing was changed.`)
	plain := s.settings
	s.settings = append(plain, "KEY=a+b/c&d#e", "TOKEN=s3cret", "LONGER=s3cret-too")
	s.sync(0, "added the check shop\n1 changed. The server is as in FILE.")
	quiet := "0 changed. The server is as in FILE."
	s.sync(0, quiet, "--check")
	s.sync(0, quiet)
	equal(t, "address", s.jobs()["shop"].Site["url"], any("https://shop.example/?key=a%2Bb%2Fc%26d%23e&b=1"))

	s.settings = append(plain, "KEY=other", "TOKEN=s3cret2", "LONGER=s3cret-too")
	s.sync(1, `
would change the check shop: url (its value isn't shown), headers (its value isn't shown), body (its value isn't shown)
1 to change. Without --check, sync does it.`, "--check")

	s.settings = append(plain, "KEY=s3cret", "TOKEN=s3cret\nX: y", "LONGER=s3cret-too")
	s.sync(2, `
hoofbeat: FILE:4: check shop: The value of the header Authorization is too long, or can't be sent.
hoofbeat: Nothing was changed.`)
	for _, line := range []string{"name: ${KEY}", "url: https://${KEY}/", "url: x\n    contains: ${KEY}"} {
		s.write("source: shop\nchecks:\n  - " + line)
		got := finish(t, hoofbeat(s.settings, "sync", "--file", s.file))
		equal(t, "code", got.code, 2)
		contains(t, got.stderr, "${…} works only in the values of headers, in a body, and in a url after its ?.")
		if strings.Contains(got.stderr+got.stdout, "s3cret") {
			t.Error("a secret is shown: " + got.stderr)
		}
	}
}

func TestSyncProblems(t *testing.T) {
	s := startServer(t)
	s.write("source: shop\njobs:\n  - name: a\n  - name: b\n")
	s.sync(0, "added the job a\nadded the job b\n2 changed. The server is as in FILE.")
	for text, problem := range map[string]string{
		"":                                                "FILE:1: There are no jobs or checks in this file. If none",
		"# source: shop":                                  "FILE:1: This needs a source: a name for this file",
		"source: shop\njobs:\nchecks:":                    "FILE:1: There are no jobs or checks",
		"source: shop\njobs: []":                          "FILE:1: There are no jobs or checks",
		"jobs:\n  - name: a":                              "FILE:1: This needs a source",
		"source:\njobs:\n  - name: a":                     "FILE:1: This needs a source",
		"source: 12\njobs: [{name: a}]":                   "FILE:1: This needs a source",
		"just text":                                       "FILE:1: There must be lines such as name: value here.",
		"source: shop\njobs: {name: a}":                   "FILE:2: jobs must be a list",
		"source: shop\njobs:\n  - a":                      "FILE:3: There must be lines such as name: value here.",
		"source: shop\nenv: x\njobs: [{name: a}]":         `FILE:2: There is no "env" here, only source, jobs and checks.`,
		"source: shop\njobs:\n  - name: a\n---\njobs: []": "FILE:1: A line with --- starts a second document",
		"source: shop\njobs:\n  - name: a\n    grace: 1\n    grace: 2":                        "FILE:5: grace is there twice.",
		"source: shop\njobs: [{name: a}]\njobs: [{name: b}]":                                  "FILE:3: jobs is there twice.",
		"source: shop\njobs:\n  - name: a\n    schedule: */5 * * * *":                         "line 4: did not find expected alphabetic or numeric character. Put quotes around a value that starts with a sign such as *",
		"source: shop\njobs:\n  - name: a\n    schedule: *x":                                  "unknown anchor 'x' referenced. Put quotes",
		"source: shop\nchecks:\n  - name: a\n    contains: &nbsp x":                           "FILE:4: YAML gives * and & at the start",
		"source: shop\njobs:\n  - &a {name: a}\n  - *a":                                       "FILE:3: There must be lines",
		"source: shop\njobs:\n  - name: 2026-01-31":                                           "FILE:3: YAML can read 2026-01-31 in more than one way.",
		"source: shop\njobs:\n  - name: a\n    grace: 012":                                    "FILE:4: YAML can read 012 in more than one way.",
		"source: shop\njobs:\n  - name: a\n    grace: 1_000":                                  "FILE:4: YAML can read 1_000",
		"source: shop\njobs:\n  - name: true":                                                 "FILE:3: YAML can read true",
		"source: shop\njobs:\n  - name: a\n    1: 2":                                          `FILE:4: "1" can't be the name of a field.`,
		"source: shop\njobs:\n  - name: a\n    <<: {grace: 1}":                                `FILE:4: "<<" can't be the name of a field.`,
		"source: shop\njobs:\n  - name: a\n    source: x":                                     "FILE:4: A job has no source.",
		"source: shop\njobs:\n  - name: a\n    graze: 1":                                      `FILE:3: job a: Unknown field "graze". The known ones are: name,`,
		"source: shop\njobs:\n  - name: a\n    grace: [1]":                                    "FILE:3: job a: grace must be a number",
		"source: shop\njobs:\n  - name: 12":                                                   "FILE:3: job 12: name must be a text that isn't empty. Put quotes around the number",
		"source: shop\njobs:\n  - grace: 12":                                                  "FILE:3: job without a name: This needs a name.",
		"source: shop\njobs:\n  - name: a\n    schedule: 0 2 * *":                             "FILE:3: job a: ",
		"source: shop\nchecks:\n  - name: a\n    url: https://x.example":                      "FILE:3: check a: This name belongs to a job.",
		"source: shop\nchecks:\n  - name: c\n    url: https://x.example\n    headers: {X: 5}": "FILE:3: check c: headers must be an object that holds only text.",
		"source: shop\njobs:\n  - name: n\n  - name: n\n    env: production":                  "FILE:4: the job n is also on line 3.",
		"source: shop\njobs:\n  - name: n\n    project: 77":                                   "FILE:3: job n: There is no such project.",
	} {
		s.write(text)
		for _, args := range [][]string{{}, {"--check"}} {
			got := finish(t, hoofbeat(s.settings, append([]string{"sync", "--file", s.file}, args...)...))
			equal(t, "code of "+text, got.code, 2)
			equal(t, "output of "+text, got.stdout, "")
			contains(t, strings.ReplaceAll(got.stderr, s.file, "FILE"), problem)
			contains(t, got.stderr, "Nothing was changed.")
		}
	}

	// All at once, and what is right waits for the rest.
	s.write("source: shop\njobs:\n  - name: new\n  - name: a\n    grace: 012\n  - name: b\n    limit: 0\n")
	s.sync(2, `
hoofbeat: FILE:5: YAML can read 012 in more than one way. Put quotes around text, and write a number such as 12 or 0.5.
hoofbeat: FILE:6: job b: limit must be a number from 1 to 316224000, without a fraction.
hoofbeat: Nothing was changed.`)
	s.file += "-missing"
	s.sync(2, "hoofbeat: open FILE: no such file or directory\nhoofbeat: Nothing was changed.")
	for name, job := range s.jobs() {
		equal(t, name, job.State.Status, "new")
	}
	equal(t, "how many jobs there are", len(s.jobs()), 2)
}

// What a person writes in YAML 1.1, where on is true, stays the text that it looks like.
func TestSyncText(t *testing.T) {
	s := startServer(t)
	s.write("source: on\njobs:\n  - name: on\n  - name: \"012\"\n  - name: no\n    schedule: 0 2 * * *\n    grace:\n")
	s.sync(0, "added the job on\nadded the job 012\nadded the job no\n3 changed. The server is as in FILE.")
	equal(t, "schedule", s.jobs()["no"].setting("schedule"), `"0 2 * * *"`)
}

func TestSyncServer(t *testing.T) {
	stub := newServer(t)
	s := &realServer{t: t, file: filepath.Join(t.TempDir(), "f.yaml")}
	s.settings = []string{"HOOFBEAT_DSN=" + stub.dsn(), "HOOFBEAT_TOKEN=admin-token-of-tests"}
	s.write("source: shop\njobs:\n  - name: a\n  - name: b\n  - name: c\n")
	puts := 0
	answer := func(with http.HandlerFunc) {
		stub.mutex.Lock()
		defer stub.mutex.Unlock()
		stub.answer = with
	}
	for _, one := range []struct {
		status        int
		body, problem string
	}{
		{401, `{"error": "Send the admin token."}`, "the server refused the token in HOOFBEAT_TOKEN. Send the admin token."},
		{301, "", "the server answered 301, a redirect. Put its final address in HOOFBEAT_DSN"},
		{200, "<html>", "what answered isn't Hoofbeat. Is the address in HOOFBEAT_DSN right?"},
		{502, "<html>", "the server answered 502"},
		{403, `{"error": "No admin-token-of-tests here"}`, "No <token> here"},
	} {
		answer(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(one.status)
			_, _ = w.Write([]byte(one.body))
		})
		s.sync(2, "hoofbeat: "+one.problem+"\nhoofbeat: Nothing was changed.", "--check")
	}
	equal(t, "requests", len(stub.all()), 5)

	// It breaks in the middle of the changes: three dry runs and one change went well.
	answer(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" {
			_, _ = w.Write([]byte(`{"jobs": []}`))
			return
		}
		if puts++; puts > 4 {
			w.WriteHeader(500)
			return
		}
		name := regexp.MustCompile(`"name":"(.)"`).FindStringSubmatch(stub.all()[len(stub.all())-1].body)[1]
		_, _ = w.Write([]byte(`{"id": 1, "env": "production", "name": "` + name + `"}`))
	})
	s.sync(2, `
added the job a
hoofbeat: the server answered 500
hoofbeat: Not done: add the job b
hoofbeat: Not done: add the job c
hoofbeat: 1 of 3 changes were made, and the next one maybe in part. Run it again.`)

	stub.Close()
	got := finish(t, hoofbeat(s.settings, "sync", "--file", s.file))
	equal(t, "code", got.code, 2)
	contains(t, got.stderr, "the server can't be reached: ")
	s.settings[1] = "HOOFBEAT_TOKEN="
	s.sync(2, "hoofbeat: HOOFBEAT_TOKEN is not set. It is the token for the API, not the key in HOOFBEAT_DSN\nhoofbeat: Nothing was changed.")
	s.settings[0] = "HOOFBEAT_DSN="
	s.sync(2, "hoofbeat: HOOFBEAT_DSN is not set, so nothing is sent\nhoofbeat: Nothing was changed.")
}
