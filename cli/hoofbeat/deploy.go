package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
)

var commitID = regexp.MustCompile(`^[0-9a-f]{7,64}$`)

type commit struct {
	ID      string   `json:"id"`
	Author  string   `json:"author"`
	Message string   `json:"message"`
	Parents []string `json:"parents"`
}

// runDeploy must never break a deploy: what goes wrong is only a warning.
func runDeploy(args []string) int {
	flags := flag.NewFlagSet("deploy", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	for _, name := range []string{"env", "service", "url"} {
		flags.String(name, "", "")
	}
	words, code, ok := parse(flags, args)
	if !ok {
		return code
	}
	if len(words) > 1 {
		return misuse("Use: hoofbeat deploy [release].")
	}
	commits, problem := latestCommits("HEAD")
	release := strings.TrimSpace(strings.Join(words, ""))
	if release == "" {
		release = strings.TrimSpace(os.Getenv("HOOFBEAT_RELEASE"))
	}
	if release != "" {
		// What is checked out can be something else than a release that is a tag or a commit. A build
		// number can also be the start of a commit's ID.
		var own []commit
		for _, tag := range []string{"refs/tags/v" + release, "refs/tags/" + release} {
			// As a revision, 1.4.2~1 would be the commit before 1.4.2.
			if exec.Command("git", "show-ref", "--verify", "--quiet", tag).Run() == nil {
				own, _ = latestCommits(tag)
			}
		}
		if own == nil && commitID.MatchString(release) && strings.ContainsAny(release, "abcdef") {
			// A branch can have such a name too.
			if own, _ = latestCommits(release); own != nil && !strings.HasPrefix(own[0].ID, release) {
				own = nil
			}
		}
		if own != nil {
			commits = own
		} else if len(release) >= 40 && commitID.MatchString(release) {
			// The server still knows then that this commit was deployed. It isn't what is checked out.
			commits = nil
			if problem == nil {
				problem = errors.New("this commit isn't in the checkout")
			}
		} else if commits != nil {
			fmt.Fprintf(os.Stderr, "hoofbeat: git has no tag or commit %s, so this is taken to be the commit that is checked out: %s\n", short(release), commits[0].ID)
		}
	} else if len(commits) > 0 {
		release = commits[0].ID
	} else if release = os.Getenv("GITHUB_SHA"); release == "" {
		fmt.Fprintln(os.Stderr, "hoofbeat: nothing is sent, because git doesn't say which commit this is. Name what was deployed: hoofbeat deploy <release>")
		return 0
	}
	if problem != nil {
		fmt.Fprintln(os.Stderr, "hoofbeat: the commits aren't known: "+short(problem.Error()))
	}
	fields := given(flags)
	if repo := os.Getenv("GITHUB_REPOSITORY"); repo != "" {
		repo = os.Getenv("GITHUB_SERVER_URL") + "/" + repo
		fields.Set("repo", repo)
		if run := os.Getenv("GITHUB_RUN_ID"); run != "" && !fields.Has("url") {
			fields.Set("url", repo+"/actions/runs/"+run)
		}
		if by := os.Getenv("GITHUB_ACTOR"); by != "" {
			fields.Set("by", by)
		}
	}
	body, _ := json.Marshal(map[string]any{"commits": commits}) // It holds only text.
	// Its key is a secret, unlike that of HOOFBEAT_DSN, which browsers show.
	newClientWith("HOOFBEAT_DEPLOY_DSN", fields.Get("env")).post("deploy", release, fields, "application/json", string(body))
	return 0
}

// latestCommits returns those up to a commit, newest first. The server knows which are new to it.
func latestCommits(until string) (commits []commit, problem error) {
	// A branch or a tag can hold anything but a NUL and a line break, and a name can hold neither.
	out, err := exec.Command("git", "log", "-n", "200", "--date-order", "--format=%H%x00%P%x00%an%x00%s", "--end-of-options", until, "--").Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			err = errors.New(string(exit.Stderr))
		}
		return nil, err
	}
	// At the edge of a shallow checkout, git doesn't know the parents, so what is older proves nothing.
	edge := ""
	if path, err := exec.Command("git", "rev-parse", "--git-path", "shallow").Output(); err == nil {
		text, _ := os.ReadFile(strings.TrimSpace(string(path)))
		edge = string(text)
	}
	for line := range strings.Lines(string(out)) {
		if parts := strings.SplitN(strings.TrimSuffix(line, "\n"), "\x00", 4); len(parts) == 4 {
			commits = append(commits, commit{ID: parts[0], Parents: strings.Fields(parts[1]), Author: parts[2], Message: parts[3]})
			if strings.Contains(edge, parts[0]) {
				commits[len(commits)-1].Parents = []string{"unknown"}
				break
			}
		}
	}
	return commits, nil
}
