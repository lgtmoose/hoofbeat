package main

import (
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
	"testing"
)

func TestDeploy(t *testing.T) {
	s := newServer(t)
	folder := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		command := exec.Command("git", append([]string{"-C", folder, "-c", "user.name=Kim Doe", "-c", "user.email=kim@example.com", "-c", "commit.gpgsign=false"}, args...)...)
		out, err := command.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	deploy := func(settings []string, args ...string) (outcome, []ping) {
		t.Helper()
		before := len(s.all())
		command := hoofbeat(append([]string{"HOOFBEAT_DSN=", "HOOFBEAT_DEPLOY_DSN=" + s.dsn(), "HOOFBEAT_RELEASE=", "GITHUB_SHA=", "GITHUB_REPOSITORY="}, settings...), append([]string{"deploy"}, args...)...)
		command.Dir = folder
		return finish(t, command), s.all()[before:]
	}

	// Without git, the release has to be said.
	got, sent := deploy(nil)
	equal(t, "code", got.code, 0)
	if !strings.Contains(got.stderr, "nothing is sent") {
		t.Errorf("no warning: %q", got.stderr)
	}
	equal(t, "sent", len(sent), 0)
	_, sent = deploy([]string{"GITHUB_SHA=abc"})
	equal(t, "path", sent[0].path, "/deploy/secretkey/abc")
	got, sent = deploy(nil, "1.0/a b", "--env", "staging", "--service", "web")
	equal(t, "path", sent[0].path, "/deploy/secretkey/1.0%2Fa%20b")
	equal(t, "query", sent[0].query.Encode(), "env=staging&service=web")
	equal(t, "body", sent[0].body, `{"commits":null}`)
	if !strings.Contains(got.stderr, "not a git repository") {
		t.Errorf("no reason: %q", got.stderr)
	}

	got, sent = deploy([]string{"HOOFBEAT_DSN=" + s.dsn(), "HOOFBEAT_DEPLOY_DSN="}, "1")
	equal(t, "sent", len(sent), 0)
	if !strings.Contains(got.stderr, "HOOFBEAT_DEPLOY_DSN is not set") {
		t.Errorf("no warning: %q", got.stderr)
	}

	git("init", "-q")
	git("commit", "-q", "--allow-empty", "-m", "First")
	first := git("rev-parse", "HEAD")
	git("commit", "-q", "--allow-empty", "-m", "Second \"one\"\n\nMore")
	second := git("rev-parse", "HEAD")
	commits := func(one ping) (found []commit) {
		var body struct{ Commits []commit }
		if err := json.Unmarshal([]byte(one.body), &body); err != nil {
			t.Fatal(err)
		}
		return body.Commits
	}
	github := []string{"GITHUB_REPOSITORY=a/shop", "GITHUB_SERVER_URL=https://github.com", "GITHUB_RUN_ID=7", "GITHUB_ACTOR=kim"}
	got, sent = deploy(github)
	equal(t, "code", got.code, 0)
	equal(t, "path", sent[0].path, "/deploy/secretkey/"+second)
	equal(t, "query", sent[0].query.Encode(), "by=kim&env=production&repo=https%3A%2F%2Fgithub.com%2Fa%2Fshop&url=https%3A%2F%2Fgithub.com%2Fa%2Fshop%2Factions%2Fruns%2F7")
	all := commits(sent[0])
	equal(t, "commits", len(all), 2)
	equal(t, "newest", fmt.Sprint(all[0]), fmt.Sprint(commit{second, "Kim Doe", `Second "one"`, []string{first}}))
	if strings.Contains(sent[0].body, "example.com") {
		t.Error("an email address was sent")
	}

	// A release that is a commit has its own history, and another name has that of what is checked out.
	_, sent = deploy(nil, first)
	equal(t, "commits", len(commits(sent[0])), 1)
	got, sent = deploy([]string{"HOOFBEAT_RELEASE=2.0"})
	if !strings.Contains(got.stderr, "git has no tag or commit 2.0") || !strings.Contains(got.stderr, second) {
		t.Errorf("no warning: %q", got.stderr)
	}
	equal(t, "path", sent[0].path, "/deploy/secretkey/2.0")
	equal(t, "commits", len(commits(sent[0])), 2)

	// A build number isn't the commit whose ID starts with it, and a tag is what it points to.
	_, sent = deploy(nil, first[:4])
	equal(t, "commits", len(commits(sent[0])), 2)
	git("tag", "1.0", first)
	git("tag", "v1.1", first)
	got, sent = deploy(nil, "1.1~0")
	equal(t, "commits", len(commits(sent[0])), 2)
	if !strings.Contains(got.stderr, "git has no tag or commit 1.1~0") {
		t.Errorf("no warning: %q", got.stderr)
	}
	// A build can have a name that looks like a commit's.
	got, sent = deploy(nil, "20261225a")
	equal(t, "commits", len(commits(sent[0])), 2)
	if !strings.Contains(got.stderr, "git has no tag or commit 20261225a") {
		t.Errorf("no warning: %q", got.stderr)
	}
	_, sent = deploy(nil, "1.1")
	equal(t, "commits", len(commits(sent[0])), 1)
	_, sent = deploy(nil, "1.0")
	equal(t, "commits", len(commits(sent[0])), 1)

	_, sent = deploy(nil, strings.Repeat("ab", 20))
	equal(t, "commits", len(commits(sent[0])), 0)

	// In a shallow checkout, a branch can reach further back than the main line.
	git("checkout", "-q", "-b", "side", first)
	git("commit", "-q", "--allow-empty", "-m", "Side")
	git("checkout", "-q", "-")
	git("merge", "-q", "--no-ff", "-m", "Merge", "side")
	full := folder
	folder = t.TempDir()
	git("clone", "-q", "--depth", "2", "file://"+full, ".")
	_, sent = deploy(nil)
	all = commits(sent[0])
	equal(t, "commits", len(all), 2)
	equal(t, "oldest", strings.Join(all[1].Parents, " "), "unknown")

	s.Close()
	got, _ = deploy(nil)
	equal(t, "code", got.code, 0)
	if !strings.Contains(got.stderr, "can't be reached") {
		t.Errorf("no warning: %q", got.stderr)
	}
}
