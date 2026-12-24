package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// syncer is who pauses what left a file. Only such a pause is ended when it comes back. With the
// token of a person, the server puts their name before it.
const syncer = "hoofbeat sync"

// saved is a job or a check as the API shows it.
type saved struct {
	ID, Project  int
	Name, Env    string
	Config, Site map[string]any
	Public       any
	Source       *struct{ Name string }
	State        struct {
		Status, Reason string
		Until          int64
	}
	Changed []string // Only in the answer to a dry run.
}

func (s *saved) kind() string {
	if s.Site != nil {
		return "check"
	}
	return "job"
}

func (s *saved) String() string {
	text := "the " + s.kind() + " " + s.Name
	if s.Env != "production" {
		text += " (" + s.Env + ")"
	}
	return text
}

// setting is how a setting is shown. The query of an address can hold a secret.
func (s *saved) setting(name string) string {
	value := s.Config[name]
	if name == "public" {
		value = s.Public
	} else if value == nil {
		value = s.Site[name]
	}
	text, isText := value.(string)
	if start, _, found := strings.Cut(text, "?"); found && name == "url" {
		text = start + "?…"
	}
	switch {
	case value == nil:
		return "unset"
	case isText:
		return strconv.Quote(text)
	}
	return fmt.Sprint(value)
}

// api is the server, with any token that it takes.
type api struct {
	origin, token string
	http          http.Client
}

// call returns the status too, because some are about one entry and the others about all of them.
func (a *api) call(method, path string, body map[string]any, answer any) (int, error) {
	var sent []byte
	if body != nil {
		sent, _ = json.Marshal(body) // It holds only what readSyncFile made.
	}
	request, err := http.NewRequest(method, a.origin+"/api/v1/"+path, bytes.NewReader(sent))
	if err != nil {
		return 0, err
	}
	request.Header.Set("Authorization", "Bearer "+a.token)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("User-Agent", "hoofbeat-cli")
	response, err := a.http.Do(request)
	if err != nil {
		return 0, fmt.Errorf("the server can't be reached: %w", err)
	}
	defer response.Body.Close()
	var problem struct{ Error string }
	text, err := io.ReadAll(response.Body)
	isRight := json.Unmarshal(text, &problem) == nil && json.Unmarshal(text, answer) == nil
	switch status := response.StatusCode; {
	case err != nil:
		return 0, fmt.Errorf("the server's answer broke off: %w", err)
	case status == 401:
		return status, fmt.Errorf("the server refused the token in HOOFBEAT_TOKEN. %s", problem.Error)
	case status >= 400 && problem.Error != "":
		return status, errors.New(problem.Error)
	case status >= 400:
		return status, fmt.Errorf("the server answered %d", status)
	case status >= 300:
		return status, fmt.Errorf("the server answered %d, a redirect. Put its final address in HOOFBEAT_DSN", status)
	case !isRight:
		return 0, errors.New("what answered isn't Hoofbeat. Is the address in HOOFBEAT_DSN right?")
	}
	return 200, nil
}

// A change is one line of what sync does or, with --check, would do.
type change struct {
	verb, rest string
	do         func() error
}

func runSync(args []string) int {
	flags := flag.NewFlagSet("sync", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	path := flags.String("file", ".hoofbeat.yaml", "")
	check := flags.Bool("check", false, "")
	pauseAll := flags.Bool("pause-all", false, "")
	words, code, ok := parse(flags, args)
	if !ok {
		return code
	}
	if len(words) > 0 {
		return misuse("Use: hoofbeat sync [--check] [--file <path>].")
	}
	file := readSyncFile(*path)
	fail := func(problems ...string) int {
		for _, problem := range problems {
			fmt.Fprintln(os.Stderr, "hoofbeat: "+file.clean(problem))
		}
		return 2
	}
	changes, err := plan(file, *pauseAll)
	if err != nil {
		file.problems = append(file.problems, err.Error())
	}
	if len(file.problems) > 0 {
		return fail(append(file.problems, "Nothing was changed.")...)
	}
	for i, one := range changes {
		if *check {
			fmt.Println(file.clean("would " + one.verb + " " + one.rest))
		} else if err := one.do(); err == nil {
			fmt.Println(file.clean(strings.TrimSuffix(one.verb, "e") + "ed " + one.rest))
		} else {
			problems := []string{err.Error()}
			for _, left := range changes[i:] {
				problems = append(problems, "Not done: "+left.verb+" "+left.rest)
			}
			return fail(append(problems, fmt.Sprintf("%d of %d changes were made, and the next one maybe in part. Run it again.", i, len(changes)))...)
		}
	}
	if *check && len(changes) > 0 {
		fmt.Printf("%d to change. Without --check, sync does it.\n", len(changes))
		return 1
	}
	fmt.Printf("%d changed. The server is as in %s.\n", len(changes), *path)
	return 0
}

// plan asks the server about each entry without changing anything. What it refuses is a problem of
// the file, and an error is one of the server.
func plan(file *syncFile, pauseAll bool) (changes []change, err error) {
	if file.source == "" { // Then nothing says what is this file's.
		return nil, nil
	}
	dsn := strings.TrimSpace(os.Getenv("HOOFBEAT_DSN"))
	server := api{token: strings.TrimSpace(os.Getenv("HOOFBEAT_TOKEN"))}
	server.http.Timeout = 30 * time.Second
	server.http.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	if server.origin, _, err = parseDSN(dsn); err != nil {
		return nil, err
	}
	if server.token == "" {
		return nil, errors.New("HOOFBEAT_TOKEN is not set. It is the token for the API, not the key in HOOFBEAT_DSN")
	}
	file.secrets[server.token] = "<token>"
	var list struct{ Jobs []*saved }
	if _, err := server.call("GET", "jobs", nil, &list); err != nil {
		return nil, err
	}
	send := func(method, path string, body map[string]any) error {
		_, err := server.call(method, path, body, &saved{})
		return err
	}
	known := map[int]*saved{}
	for _, job := range list.Jobs {
		known[job.ID] = job
	}

	// Without a project, an entry belongs to the same one as what is sent with this DSN.
	project := regexp.MustCompile(`/(\d+)$`).FindStringSubmatch(dsn)
	lines := map[string]int{}
	kept := map[int]bool{}
	for _, one := range file.entries {
		one.fields["source"] = file.source
		if one.fields["project"] == nil && project != nil {
			one.fields["project"] = json.Number(project[1])
		}
		one.fields["dryRun"] = true
		var next saved
		if status, err := server.call("PUT", one.kind+"s", one.fields, &next); status == 400 || status == 409 || status == 413 {
			name := one.fields["name"]
			if name == nil {
				name = "without a name"
			}
			field, _, _ := strings.Cut(err.Error(), " ")
			if _, isNumber := one.fields[field].(json.Number); isNumber && strings.Contains(err.Error(), "must be a text") {
				err = fmt.Errorf("%w Put quotes around the number", err)
			}
			file.problem(one.line, "%s %v: %v", one.kind, name, err)
			continue
		} else if err != nil {
			return nil, err
		}
		place := fmt.Sprintf("%d %q %q", next.Project, next.Env, next.Name)
		if lines[place] > 0 {
			file.problem(one.line, "%s is also on line %d. Give one of them another name.", &next, lines[place])
		}
		lines[place] = one.line
		kept[next.ID] = true
		was, verb := known[next.ID], ""
		switch {
		case was == nil:
			verb = "add"
		case was.State.Status == "paused" && strings.HasSuffix(was.State.Reason, syncer+"."):
			verb = "resume"
		case len(next.Changed) > 0:
			verb = "change"
		default:
			continue
		}
		changes = append(changes, change{verb, next.String() + differences(was, &next), func() error {
			one.fields["dryRun"] = false
			err := send("PUT", one.kind+"s", one.fields)
			if err == nil && verb == "resume" {
				err = send("POST", fmt.Sprintf("jobs/%d/resume", was.ID), nil)
			}
			return err
		}})
	}

	owned, gone := 0, 0
	for _, job := range list.Jobs {
		if job.Source == nil || job.Source.Name != file.source {
			continue
		}
		owned++
		if kept[job.ID] {
			continue
		}
		gone++
		verb, rest := "pause", job.String()+", which isn't in the file any more"
		if job.State.Status == "paused" && job.State.Until == 0 {
			verb, rest = "release", rest+" and is already paused"
		}
		changes = append(changes, change{verb, rest, func() (err error) {
			if verb == "pause" {
				err = send("POST", fmt.Sprintf("jobs/%d/pause", job.ID), map[string]any{"by": syncer})
			}
			// Then another file can have it, and whoever resumes it isn't overruled.
			if err == nil {
				err = send("PUT", job.kind()+"s", map[string]any{"name": job.Name, "env": job.Env, "project": job.Project, "source": nil})
			}
			return err
		}})
	}
	if gone > 1 && gone == owned && !pauseAll && len(file.problems) == 0 {
		return nil, fmt.Errorf("none of the %d jobs and checks of the source %q is in this file. Does another file have that name? If all of them should be paused, use --pause-all", gone, file.source)
	}
	return changes, nil
}

func differences(was, next *saved) string {
	if was == nil {
		return ""
	}
	var parts []string
	for _, name := range next.Changed {
		from, to := was.setting(name), next.setting(name)
		switch {
		case name == "source" && was.Source == nil:
			parts = append(parts, "this file keeps it from now on")
		case name == "source" && len(next.Changed) == 1:
			parts = append(parts, "the file names other settings, with the same values")
		case name != "source" && from == to:
			parts = append(parts, name+" (its value isn't shown)")
		case name != "source":
			parts = append(parts, name+" "+from+" → "+to)
		}
	}
	return strings.TrimSuffix(": "+strings.Join(parts, ", "), ": ")
}
